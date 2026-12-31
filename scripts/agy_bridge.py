#!/usr/bin/env python3
"""
Local Antigravity CLI (agy) HTTP Bridge for cpa-knowledge-forest.
- Pure Python 3 stdlib (zero third-party dependencies).
- Serves POST /api/explain, /api/save-explanation, /api/generate-question & GET /api/health
  with CORS + Private Network Access headers.
- Automatically persists AI explanations and newly generated variant questions back into
  kb/buckets/<subject>_<chapter>.json atomically.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional

PROJECT_ROOT = Path(__file__).resolve().parent.parent
BUCKETS_DIR = PROJECT_ROOT / "kb" / "buckets"
KB_WRITE_LOCK = threading.Lock()
ANSI_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")


def save_explanation_to_bucket(subject: str, chapter: str, question_id: str, answer: str, meta: str) -> bool:
    """Persist AI explanation into kb/buckets/<subject>_<chapter>.json atomically."""
    if not question_id or not answer or not BUCKETS_DIR.is_dir():
        return False

    candidates = []
    if subject and chapter:
        p = BUCKETS_DIR / f"{subject}_{chapter}.json"
        if p.is_file():
            candidates.append(p)
    if not candidates:
        candidates = sorted(BUCKETS_DIR.glob("*.json"))

    with KB_WRITE_LOCK:
        for path in candidates:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            found = False
            for node in data.get("nodes", []):
                for q in node.get("questions", []):
                    if q.get("id") == question_id:
                        q["ai_explanation"] = answer
                        if meta:
                            q["ai_explanation_meta"] = meta
                        found = True
                        break
                if found:
                    break
            if found:
                tmp = path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                os.replace(tmp, path)
                return True
    return False


def append_question_to_bucket(subject: str, chapter: str, node_id: str, question: dict) -> bool:
    """Atomically append a newly generated variant question into kb/buckets/<subject>_<chapter>.json."""
    if not node_id or not question or not BUCKETS_DIR.is_dir():
        return False

    candidates = []
    if subject and chapter:
        p = BUCKETS_DIR / f"{subject}_{chapter}.json"
        if p.is_file():
            candidates.append(p)
    if not candidates:
        candidates = sorted(BUCKETS_DIR.glob("*.json"))

    with KB_WRITE_LOCK:
        for path in candidates:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            for node in data.get("nodes", []):
                if node.get("id") == node_id:
                    qs = node.setdefault("questions", [])
                    if not any(existing.get("id") == question.get("id") for existing in qs):
                        qs.append(question)
                    tmp = path.with_suffix(".json.tmp")
                    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                    os.replace(tmp, path)
                    return True
    return False


def extract_json_object(raw_text: str) -> Optional[dict]:
    """Extract the first valid JSON object from CLI output (handling markdown code fences)."""
    text = (raw_text or "").strip()
    fence = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text)
    if fence:
        try:
            return json.loads(fence.group(1))
        except Exception:
            pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(text[start : end + 1])
        except Exception:
            pass
    return None


def validate_and_normalize_question(obj: Optional[dict], node_id: str) -> tuple[Optional[dict], str]:
    if not isinstance(obj, dict):
        return None, "AI 返回的不是合法 JSON 对象"
    qtype = str(obj.get("type", "")).strip()
    if qtype not in ("single_choice", "multi_choice"):
        return None, f"不支持的题型：{qtype}"
    stem = str(obj.get("stem", "")).strip()
    if len(stem) < 12:
        return None, "题干过短或缺失"
    options = obj.get("options")
    if not isinstance(options, list) or len(options) != 4:
        return None, "选项数量必须为 4 个（A/B/C/D）"

    norm_opts = []
    keys = []
    for idx, o in enumerate(options):
        if not isinstance(o, dict):
            return None, "选项格式错误"
        k = str(o.get("key", chr(65 + idx))).strip().upper()
        t = str(o.get("text", "")).strip()
        if not t:
            return None, f"选项 {k} 内容为空"
        keys.append(k)
        item = {"key": k, "text": t}
        err_r = str(o.get("error_reason", "")).strip()
        if err_r:
            item["error_reason"] = err_r
        norm_opts.append(item)

    ans = obj.get("answer")
    if qtype == "single_choice":
        ans_str = str(ans or "").strip().upper()
        if ans_str not in keys:
            return None, f"单选答案 {ans_str} 不在选项中"
        norm_ans = ans_str
    else:
        if isinstance(ans, str):
            ans = [c.strip().upper() for c in re.split(r"[,，、\s]+", ans) if c.strip()]
        if not isinstance(ans, list) or len(ans) < 2:
            return None, "多选题标准答案至少应包含 2 个选项"
        norm_ans = sorted({str(c).strip().upper() for c in ans if str(c).strip().upper() in keys})
        if len(norm_ans) < 2:
            return None, "多选题标准答案校验失败"

    explanation = str(obj.get("explanation", "")).strip()
    if not explanation:
        return None, "缺少名师解析"

    qid = f"q_{node_id}_ai_{int(time.time()) % 1000000}"
    return (
        {
            "id": qid,
            "type": qtype,
            "stem": stem,
            "options": norm_opts,
            "answer": norm_ans,
            "explanation": explanation,
            "ai_generated": True,
        },
        "",
    )


def find_cli(preferred: Optional[str] = None) -> tuple[Optional[str], str]:
    """Locate Antigravity CLI (agy) or fallback CLI."""
    home = Path.home()
    if preferred:
        p = Path(preferred).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            return str(p), p.name
        found = shutil.which(preferred)
        if found:
            return found, Path(found).name

    candidates = [
        shutil.which("agy"),
        str(home / ".local" / "bin" / "agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        str(home / ".antigravity" / "bin" / "agy"),
        "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    ]
    for c in candidates:
        if c and Path(c).is_file() and os.access(c, os.X_OK):
            return c, "agy"

    for fb in [shutil.which("gemini"), str(home / ".local" / "bin" / "gemini"), "/opt/homebrew/bin/gemini"]:
        if fb and Path(fb).is_file() and os.access(fb, os.X_OK):
            return fb, "gemini"

    return None, "none"


def invoke_cli(cli_path: str, cli_name: str, prompt: str, model: Optional[str], timeout_sec: int) -> tuple[bool, str, str]:
    """Run agy/gemini in headless print mode (-p) and return (ok, output_text, error_msg)."""
    cmd = [cli_path, "-p", prompt]
    if cli_name == "agy":
        cmd.extend(["--output-format", "text", "--disable-slash-commands"])
    if model:
        cmd.extend(["--model", model])

    env = os.environ.copy()
    extra_paths = [
        str(Path.home() / ".local" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    env["PATH"] = ":".join(extra_paths + [env.get("PATH", "")])
    env.setdefault("NO_COLOR", "1")
    env.setdefault("TERM", "dumb")

    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=tempfile.gettempdir(),
            env=env,
            timeout=timeout_sec,
        )
    except subprocess.TimeoutExpired:
        return False, "", f"{cli_name} 执行超时（>{timeout_sec}秒）。可在终端运行 `agy -p \"测试\"` 检查登录或网络状态。"
    except FileNotFoundError:
        return False, "", f"找不到可执行文件：{cli_path}"
    except Exception as exc:
        return False, "", f"调用 {cli_name} 异常：{exc}"

    stdout_clean = ANSI_RE.sub("", proc.stdout or "").strip()
    stderr_clean = ANSI_RE.sub("", proc.stderr or "").strip()

    if proc.returncode != 0:
        err_detail = stderr_clean or stdout_clean or f"exit code {proc.returncode}"
        return False, "", f"{cli_name} 返回错误：{err_detail[:400]}"

    if not stdout_clean:
        return False, "", f"{cli_name} 未返回内容（stderr: {stderr_clean[:200] or '无'}）"

    return True, stdout_clean, ""


def make_handler(cli_path: Optional[str], cli_name: str, model: Optional[str], timeout_sec: int):
    class AgyBridgeHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(PROJECT_ROOT), **kwargs)

        def _send_cors_headers(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def _send_json(self, code: int, payload: dict):
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors_headers()
            self.end_headers()

        def do_GET(self):
            if self.path.split("?")[0] == "/api/health":
                self._send_json(
                    200,
                    {
                        "ok": bool(cli_path),
                        "cli": cli_name,
                        "cli_ready": bool(cli_path),
                        "model": model or "default",
                    },
                )
                return
            super().do_GET()

        def do_POST(self):
            route = self.path.split("?")[0]
            if route not in ("/api/explain", "/api/save-explanation", "/api/generate-question"):
                self._send_json(404, {"ok": False, "error": "Not found"})
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 400_000:
                    self._send_json(400, {"ok": False, "error": "请求体大小不合法"})
                    return
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": f"JSON 解析失败：{exc}"})
                return

            if route == "/api/save-explanation":
                qid = str(body.get("question_id", "")).strip()
                subj = str(body.get("subject", "")).strip()
                chap = str(body.get("chapter", "")).strip()
                ans_text = str(body.get("answer", "")).strip()
                meta_text = str(body.get("meta", "")).strip()
                saved = save_explanation_to_bucket(subj, chap, qid, ans_text, meta_text)
                self._send_json(200, {"ok": saved, "saved_to_kb": saved})
                return

            if not cli_path:
                self._send_json(
                    503,
                    {
                        "ok": False,
                        "error": "未在本机找到 agy（Antigravity CLI）。请先安装并登录 agy，或启动时通过 --cli 指定路径。",
                    },
                )
                return

            if route == "/api/generate-question":
                subj = str(body.get("subject", "")).strip()
                chap = str(body.get("chapter", "")).strip()
                node_id = str(body.get("node_id", "")).strip()
                node_title = str(body.get("node_title", "")).strip()
                one_liner = str(body.get("one_liner", "")).strip()
                policy_tag = str(body.get("policy_tag", "")).strip()
                existing_stems = str(body.get("existing_stems", "")).strip()
                pref_type = str(body.get("preferred_type", "auto")).strip()
                target_type = (
                    pref_type
                    if pref_type in ("single_choice", "multi_choice")
                    else ("multi_choice" if "single_choice" in existing_stems and "multi_choice" not in existing_stems else "single_choice")
                )

                ans_example = '  "answer": "A",\n' if target_type == "single_choice" else '  "answer": ["A", "B", "C"],\n'
                gen_prompt = (
                    "你是中国注册会计师（CPA）专业阶段金牌命题专家。请严格依据现行最新会计准则/税法（2026考纲），"
                    "针对下面这个知识点原创 1 道全新的高质量【变形考题】（换业务场景、换数字或换考查角度，绝不与已有题目雷同）。\n\n"
                    f"【考点】{subj} / {chap} / {node_title}\n"
                    f"【核心提炼】{one_liner}\n"
                    f"【考纲口径】{policy_tag}\n"
                    f"【已有题目（请避免重复）】\n{existing_stems or '无'}\n\n"
                    f"请生成 1 道 `{target_type}` 题，并**只输出一个合法 JSON 对象**（不要输出任何额外说明文字），结构必须严格如下：\n"
                    "{\n"
                    f'  "type": "{target_type}",\n'
                    '  "stem": "完整题干（包含具体业务背景、金额或条件，单位万元）",\n'
                    '  "options": [\n'
                    '    {"key": "A", "text": "选项A内容", "error_reason": "若A为错误选项请简述错因，若为正确选项留空字符串"},\n'
                    '    {"key": "B", "text": "选项B内容", "error_reason": "..."},\n'
                    '    {"key": "C", "text": "选项C内容", "error_reason": "..."},\n'
                    '    {"key": "D", "text": "选项D内容", "error_reason": "..."}\n'
                    "  ],\n"
                    + ans_example
                    + '  "explanation": "详尽的名师解析（先点明准则依据，再给出关键计算/分录推导，并说明错误选项错在哪，120-260字）"\n'
                    "}"
                )

                t0 = time.monotonic()
                ok, raw_out, err = invoke_cli(cli_path, cli_name, gen_prompt, model, timeout_sec)
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                if not ok:
                    self._send_json(500, {"ok": False, "error": err, "elapsed_ms": elapsed_ms})
                    return

                parsed_obj = extract_json_object(raw_out)
                q_obj, v_err = validate_and_normalize_question(parsed_obj, node_id)
                if not q_obj:
                    self._send_json(
                        500,
                        {"ok": False, "error": f"AI 出题格式校验未通过（{v_err}），请再点一次重试。", "elapsed_ms": elapsed_ms},
                    )
                    return

                saved = append_question_to_bucket(subj, chap, node_id, q_obj)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "question": q_obj,
                        "saved_to_kb": saved,
                        "elapsed_ms": elapsed_ms,
                        "cli": cli_name,
                    },
                )
                return

            prompt = str(body.get("prompt", "")).strip()
            req_model = str(body.get("model", "")).strip() or model
            qid = str(body.get("question_id", "")).strip()
            subj = str(body.get("subject", "")).strip()
            chap = str(body.get("chapter", "")).strip()
            follow_up = str(body.get("follow_up", "")).strip()
            if not prompt:
                self._send_json(400, {"ok": False, "error": "缺少 prompt 参数"})
                return

            t0 = time.monotonic()
            ok, answer, err = invoke_cli(cli_path, cli_name, prompt, req_model, timeout_sec)
            elapsed_ms = int((time.monotonic() - t0) * 1000)

            if not ok:
                self._send_json(500, {"ok": False, "error": err, "elapsed_ms": elapsed_ms, "cli": cli_name})
                return

            meta_text = f"{cli_name}{f' ({req_model})' if req_model else ''} · {elapsed_ms / 1000:.1f}s"
            saved_to_kb = False
            if qid and not follow_up:
                saved_to_kb = save_explanation_to_bucket(subj, chap, qid, answer, meta_text)

            self._send_json(
                200,
                {
                    "ok": True,
                    "answer": answer,
                    "elapsed_ms": elapsed_ms,
                    "cli": cli_name,
                    "model": req_model or "default",
                    "saved_to_kb": saved_to_kb,
                },
            )

        def log_message(self, fmt, *args):
            if args and str(args[0]).startswith(("POST /api/", "GET /api/")):
                print(f"[agy-bridge] {self.address_string()} - {fmt % args}", flush=True)

    return AgyBridgeHandler


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description="CPA Knowledge Forest - Antigravity CLI (agy) Local Bridge")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=18788, help="Bind port (default: 18788)")
    parser.add_argument("--cli", default=os.environ.get("CPA_AI_CMD", ""), help="Path or command name for agy")
    parser.add_argument("--model", default=os.environ.get("CPA_AI_MODEL", ""), help="Optional agy --model value")
    parser.add_argument("--timeout", type=int, default=120, help="CLI timeout in seconds (default: 120)")
    args = parser.parse_args()

    cli_path, cli_name = find_cli(args.cli or None)
    base_addr = f"{args.host}:{args.port}"

    print("=" * 62)
    print("  🌲 CPA 知识森林 · Antigravity CLI (agy) AI 解析 & 出题桥接")
    print("=" * 62)
    print(f"  监听地址 : {base_addr} (支持线上 GitHub Pages 直连 & 本地打开)")
    if cli_path:
        print(f"  已检测CLI: {cli_name} ({cli_path})")
    else:
        print("  ⚠️  未检测到 agy 命令！请确认已安装 agy 或传参 --cli /path/to/agy")
    if args.model:
        print(f"  指定模型 : {args.model}")
    print("  按 Ctrl + C 停止服务")
    print("=" * 62, flush=True)

    try:
        server = ReusableThreadingHTTPServer((args.host, args.port), make_handler(cli_path, cli_name, args.model or None, args.timeout))
    except OSError as exc:
        print(f"\n❌ 端口 {args.port} 已被占用（{exc}）。")
        print(f"   可运行 `lsof -i :{args.port}` 查看占用进程，或换端口 `--port 18789`。")
        raise SystemExit(1)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[agy-bridge] 服务已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
