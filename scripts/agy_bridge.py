#!/usr/bin/env python3
"""
Local Antigravity CLI (agy) HTTP Bridge for cpa-knowledge-forest.
- Pure Python 3 stdlib (zero third-party dependencies).
- Serves POST /api/explain & GET /api/health with CORS + Private Network Access headers
  so the static web app can call the local loopback bridge directly on your Mac.
- Also serves the static site locally as a mirror.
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
            if route not in ("/api/explain", "/api/save-explanation"):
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
    print("  🌲 CPA 知识森林 · Antigravity CLI (agy) AI 解析桥接服务")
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
