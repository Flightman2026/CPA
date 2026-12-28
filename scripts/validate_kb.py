#!/usr/bin/env python3
"""
CPA Knowledge Forest - 知识库 6 项硬门禁自动化校验脚本
校验内容：
1. Schema 必填字段校验（ID 规范、effective_year/policy_tag、stars 1~3、例题步骤 >= 2）
2. 可视化合规校验（smil XML 解析零报错、禁 <script>/on* 事件、含 SMIL 动画标签；table/decision_tree 结构校验）
3. 会计分录借贷平衡强校验（structured_entries 与 entry_fill 答案 sum(Dr) == sum(Cr)，误差 <= 0.001）
4. 蓝图三档断链校验（已生成 -> active；仅在 blueprint -> planned；两边均无 -> 报错）
5. 前置链 DAG 无环检测（所有 prereq 边 DFS/拓扑检测）
6. 三类题型合法性校验（单/多选答案、多选 >= 2 项、step_calc 数值可解析、综合题 rubric 分值之和 == total_score）
"""

import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from collections import defaultdict

ROOT = Path(__file__).resolve().parent.parent
KB_DIR = ROOT / "kb"
BLUEPRINT_PATH = KB_DIR / "blueprint.json"
BUCKETS_DIR = KB_DIR / "buckets"

ID_PATTERN = re.compile(r"^[a-z]+_ch\d{2}_\d{2}$")
VALID_LINK_TYPES = {"prereq", "contrast", "combo", "cross_subject"}
VALID_VISUAL_TYPES = {"smil", "decision_tree", "table"}
SMIL_ANIM_TAGS = {"animate", "animateTransform", "animateMotion", "set"}
EVENT_ATTR_PATTERN = re.compile(r"^on[a-z]+$", re.IGNORECASE)


def strip_ns(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def check_smil_svg(svg_str: str, node_id: str, errors: list[str]) -> None:
    if not isinstance(svg_str, str) or not svg_str.strip().startswith("<svg"):
        errors.append(f"[{node_id}] visual_type=smil 但 visual_payload 不是合法 <svg> 字符串")
        return
    try:
        root = ET.fromstring(svg_str)
    except ET.ParseError as exc:
        errors.append(f"[{node_id}] SMIL SVG XML 解析失败: {exc}")
        return

    if strip_ns(root.tag) != "svg":
        errors.append(f"[{node_id}] SMIL SVG 根节点必须是 <svg>，实际为 <{root.tag}>")

    has_anim = False
    for elem in root.iter():
        tag = strip_ns(elem.tag)
        if tag.lower() == "script":
            errors.append(f"[{node_id}] SMIL SVG 严禁包含 <script> 标签")
        if tag in SMIL_ANIM_TAGS:
            has_anim = True
        for attr_name in elem.attrib:
            local_attr = strip_ns(attr_name)
            if EVENT_ATTR_PATTERN.match(local_attr):
                errors.append(f"[{node_id}] SMIL SVG 严禁包含内联事件属性: {local_attr}")

    if not has_anim:
        errors.append(f"[{node_id}] visual_type=smil 必须包含至少一个 SMIL 动画标签 (<animate>/<animateTransform>/<animateMotion>)")


def check_decision_tree(payload, node_id: str, errors: list[str]) -> None:
    if not isinstance(payload, dict):
        errors.append(f"[{node_id}] visual_type=decision_tree 的 visual_payload 必须是 JSON 对象")
        return
    if "root" not in payload or "nodes" not in payload or not isinstance(payload["nodes"], dict):
        errors.append(f"[{node_id}] decision_tree 必须包含 root 与 nodes 字典")
        return
    root_key = payload["root"]
    nodes = payload["nodes"]
    if root_key not in nodes:
        errors.append(f"[{node_id}] decision_tree root '{root_key}' 不在 nodes 中")
        return
    for k, v in nodes.items():
        if not isinstance(v, dict):
            errors.append(f"[{node_id}] decision_tree 节点 '{k}' 必须是对象")
            continue
        if "question" in v:
            opts = v.get("options")
            if not isinstance(opts, list) or len(opts) < 2:
                errors.append(f"[{node_id}] decision_tree 分支节点 '{k}' 至少需要 2 个 options")
            else:
                for opt in opts:
                    nxt = opt.get("next")
                    if nxt not in nodes:
                        errors.append(f"[{node_id}] decision_tree 节点 '{k}' 指向不存在的 next='{nxt}'")
        elif "result" not in v:
            errors.append(f"[{node_id}] decision_tree 节点 '{k}' 必须包含 question 或 result")


def check_table_payload(payload, node_id: str, errors: list[str]) -> None:
    if not isinstance(payload, dict):
        errors.append(f"[{node_id}] visual_type=table 的 visual_payload 必须是 JSON 对象")
        return
    headers = payload.get("headers")
    rows = payload.get("rows")
    if not isinstance(headers, list) or len(headers) < 2:
        errors.append(f"[{node_id}] table 必须包含至少 2 列的 headers 数组")
        return
    if not isinstance(rows, list) or len(rows) < 2:
        errors.append(f"[{node_id}] table 必须包含至少 2 行 rows 数据")
        return
    col_cnt = len(headers)
    for idx, row in enumerate(rows):
        if not isinstance(row, list) or len(row) != col_cnt:
            errors.append(f"[{node_id}] table 第 {idx + 1} 行列数({len(row) if isinstance(row, list) else '非数组'})与表头({col_cnt})不一致")


def check_entry_balance(lines: list[dict], context_label: str, errors: list[str]) -> None:
    if not isinstance(lines, list) or len(lines) < 2:
        errors.append(f"{context_label} 分录至少需要 2 行")
        return
    dr_sum = 0.0
    cr_sum = 0.0
    for idx, line in enumerate(lines):
        d = line.get("dir")
        amt = line.get("amount")
        acc = line.get("account")
        if d not in ("Dr", "Cr"):
            errors.append(f"{context_label} 第 {idx + 1} 行 dir 必须为 'Dr' 或 'Cr'，实际为 {d!r}")
            continue
        if not isinstance(acc, str) or not acc.strip():
            errors.append(f"{context_label} 第 {idx + 1} 行 account 不能为空")
        try:
            val = float(amt)
        except (TypeError, ValueError):
            errors.append(f"{context_label} 第 {idx + 1} 行 amount 无法解析为数字: {amt!r}")
            continue
        if d == "Dr":
            dr_sum += val
        else:
            cr_sum += val
    if abs(dr_sum - cr_sum) > 0.001:
        errors.append(f"{context_label} 借贷不平衡！Dr={dr_sum:.4f}, Cr={cr_sum:.4f}, 差额={abs(dr_sum - cr_sum):.4f}")


def check_questions(questions: list[dict], node_id: str, errors: list[str]) -> None:
    if not isinstance(questions, list) or len(questions) == 0:
        errors.append(f"[{node_id}] questions 不能为空，每个知识点至少配置 1 道题")
        return
    seen_qids = set()
    for q in questions:
        qid = q.get("id", "<missing_id>")
        if qid in seen_qids:
            errors.append(f"[{node_id}] 题目 ID 重复: {qid}")
        seen_qids.add(qid)
        qtype = q.get("type")
        if not q.get("stem"):
            errors.append(f"[{node_id}/{qid}] 缺少题干 stem")
        if not q.get("explanation"):
            errors.append(f"[{node_id}/{qid}] 缺少解析 explanation")

        if qtype in ("single_choice", "multi_choice"):
            options = q.get("options")
            if not isinstance(options, list) or len(options) < 4:
                errors.append(f"[{node_id}/{qid}] 选择题至少需要 4 个选项")
                continue
            opt_keys = {o.get("key") for o in options}
            ans = q.get("answer")
            if qtype == "single_choice":
                if not isinstance(ans, str) or ans not in opt_keys:
                    errors.append(f"[{node_id}/{qid}] 单选题 answer='{ans}' 不在选项键 {sorted(opt_keys)} 中")
            else:
                if not isinstance(ans, list) or len(ans) < 2 or not set(ans).issubset(opt_keys):
                    errors.append(f"[{node_id}/{qid}] 多选题 answer={ans} 必须包含至少 2 个合法选项")
            # 检查每个干扰项是否绑定错因
            ans_set = {ans} if isinstance(ans, str) else set(ans or [])
            for o in options:
                if o.get("key") not in ans_set and not o.get("error_reason"):
                    errors.append(f"[{node_id}/{qid}] 干扰项 {o.get('key')} 缺少具体错因说明 error_reason")

        elif qtype == "entry_fill":
            ans_lines = q.get("answer_lines")
            check_entry_balance(ans_lines, f"[{node_id}/{qid} entry_fill]", errors)
            if not isinstance(q.get("account_pool"), list) or len(q.get("account_pool")) < 4:
                errors.append(f"[{node_id}/{qid}] entry_fill 需要提供 account_pool（至少 4 个备选标准科目）")

        elif qtype == "step_calc":
            steps = q.get("steps")
            if not isinstance(steps, list) or len(steps) < 3:
                errors.append(f"[{node_id}/{qid}] step_calc 至少拆解为 3 个顺序计算槽位")
                continue
            for idx, st in enumerate(steps):
                if not st.get("label"):
                    errors.append(f"[{node_id}/{qid}] step_calc 第 {idx + 1} 步缺少 label")
                try:
                    float(st.get("answer"))
                except (TypeError, ValueError):
                    errors.append(f"[{node_id}/{qid}] step_calc 第 {idx + 1} 步 answer 不可解析为数值: {st.get('answer')!r}")

        elif qtype == "slot_fill":
            slots = q.get("slots")
            if not isinstance(slots, list) or len(slots) < 2:
                errors.append(f"[{node_id}/{qid}] slot_fill 至少需要 2 个填空槽位")
                continue
            for idx, sl in enumerate(slots):
                if not sl.get("prompt") or sl.get("answer") is None or str(sl.get("answer")).strip() == "":
                    errors.append(f"[{node_id}/{qid}] slot_fill 第 {idx + 1} 个槽位缺少 prompt 或 answer")

        elif qtype == "subjective":
            total_score = q.get("total_score")
            rubric = q.get("rubric")
            if not isinstance(total_score, (int, float)) or total_score <= 0:
                errors.append(f"[{node_id}/{qid}] 综合/主观题 total_score 必须为正数")
            if not isinstance(rubric, list) or len(rubric) < 3:
                errors.append(f"[{node_id}/{qid}] 综合/主观题 rubric 至少需要 3 条采分点")
            else:
                r_sum = 0.0
                for idx, item in enumerate(rubric):
                    pts = item.get("points")
                    if not isinstance(pts, (int, float)) or pts <= 0:
                        errors.append(f"[{node_id}/{qid}] rubric 第 {idx + 1} 条 points 必须为正数")
                    else:
                        r_sum += float(pts)
                    if not item.get("text"):
                        errors.append(f"[{node_id}/{qid}] rubric 第 {idx + 1} 条缺少 text")
                if isinstance(total_score, (int, float)) and abs(r_sum - float(total_score)) > 0.001:
                    errors.append(f"[{node_id}/{qid}] rubric 分值之和({r_sum}) != total_score({total_score})")
        else:
            errors.append(f"[{node_id}/{qid}] 未知题型 type='{qtype}'")


def detect_prereq_cycles(prereq_graph: dict[str, list[str]], errors: list[str]) -> None:
    """使用三色 DFS 检测 prereq 有向图是否存在环路"""
    color = {}  # 0=unvisited, 1=visiting, 2=visited
    parent = {}

    all_nodes = set(prereq_graph.keys())
    for targets in prereq_graph.values():
        all_nodes.update(targets)

    def dfs(u: str):
        color[u] = 1
        for v in prereq_graph.get(u, []):
            st = color.get(v, 0)
            if st == 1:
                # Reconstruct cycle
                cycle = [v, u]
                cur = u
                while cur != v and cur in parent:
                    cur = parent[cur]
                    cycle.append(cur)
                cycle.reverse()
                errors.append(f"[DAG 环路错误] prereq 前置链存在循环依赖: {' -> '.join(cycle)}")
            elif st == 0:
                parent[v] = u
                dfs(v)
        color[u] = 2

    for n in sorted(all_nodes):
        if color.get(n, 0) == 0:
            dfs(n)


def validate_all() -> tuple[list[str], dict]:
    errors: list[str] = []
    if not BLUEPRINT_PATH.exists():
        return [f"找不到蓝图文件: {BLUEPRINT_PATH}"], {}

    with open(BLUEPRINT_PATH, "r", encoding="utf-8") as f:
        blueprint = json.load(f)

    planned_nodes = blueprint.get("planned_nodes", {})
    bucket_files = sorted(BUCKETS_DIR.glob("*.json")) if BUCKETS_DIR.exists() else []
    if not bucket_files:
        errors.append("kb/buckets/ 下未找到任何分桶 JSON 文件")
        return errors, {}

    loaded_nodes: dict[str, dict] = {}
    node_bucket_map: dict[str, str] = {}
    prereq_graph: dict[str, list[str]] = defaultdict(list)

    stats = {
        "buckets": len(bucket_files),
        "nodes": 0,
        "questions": 0,
        "smil_count": 0,
        "decision_tree_count": 0,
        "table_count": 0,
        "entries_checked": 0,
        "active_links": 0,
        "planned_links": 0,
    }

    # 第一遍：加载所有节点并做单节点校验
    for bpath in bucket_files:
        rel_bucket = str(bpath.relative_to(ROOT)).replace("\\", "/")
        try:
            with open(bpath, "r", encoding="utf-8") as f:
                bucket = json.load(f)
        except json.JSONDecodeError as exc:
            errors.append(f"[{rel_bucket}] JSON 解析失败: {exc}")
            continue

        nodes = bucket.get("nodes")
        if not isinstance(nodes, list) or len(nodes) == 0:
            errors.append(f"[{rel_bucket}] nodes 必须是非空数组")
            continue

        for node in nodes:
            nid = node.get("id", "")
            if not ID_PATTERN.match(nid):
                errors.append(f"[{rel_bucket}] 知识点 ID '{nid}' 不符合命名规范 (<subj>_ch<XX>_<NN>)")
                continue
            if nid in loaded_nodes:
                errors.append(f"[{rel_bucket}] 知识点 ID 重复: {nid}")
                continue

            loaded_nodes[nid] = node
            node_bucket_map[nid] = rel_bucket
            stats["nodes"] += 1

            # 1. Schema 必填字段校验
            for req in ("subject", "chapter", "section", "title", "stars", "exam_freq", "effective_year", "policy_tag", "one_liner", "visual_type", "visual_payload", "links", "examples", "pitfalls", "questions"):
                if req not in node or node[req] in (None, ""):
                    errors.append(f"[{nid}] 缺少必填字段: {req}")

            stars = node.get("stars")
            if not isinstance(stars, int) or stars not in (1, 2, 3):
                errors.append(f"[{nid}] stars 必须为 1、2 或 3 的整数，实际为 {stars!r}")

            ey = node.get("effective_year")
            if not isinstance(ey, int) or ey < 2024 or ey > 2030:
                errors.append(f"[{nid}] effective_year 必须为有效年份整数，实际为 {ey!r}")

            examples = node.get("examples", [])
            if not isinstance(examples, list) or len(examples) == 0:
                errors.append(f"[{nid}] examples 至少需要 1 道经典真题级例题")
            else:
                for ex_i, ex in enumerate(examples):
                    steps = ex.get("steps", [])
                    if not isinstance(steps, list) or len(steps) < 2:
                        errors.append(f"[{nid}] 例题 {ex_i + 1} 推导步骤 steps 必须 >= 2 步")

            # 2. 可视化合规校验
            vtype = node.get("visual_type")
            vpayload = node.get("visual_payload")
            if vtype not in VALID_VISUAL_TYPES:
                errors.append(f"[{nid}] visual_type '{vtype}' 非法，仅允许 {sorted(VALID_VISUAL_TYPES)}")
            elif vtype == "smil":
                stats["smil_count"] += 1
                check_smil_svg(vpayload, nid, errors)
            elif vtype == "decision_tree":
                stats["decision_tree_count"] += 1
                check_decision_tree(vpayload, nid, errors)
            elif vtype == "table":
                stats["table_count"] += 1
                check_table_payload(vpayload, nid, errors)

            # 3. 会计分录借贷平衡强校验
            for e_idx, entry in enumerate(node.get("structured_entries", [])):
                stats["entries_checked"] += 1
                check_entry_balance(entry.get("lines", []), f"[{nid} structured_entries#{e_idx + 1}:{entry.get('label', '')}]", errors)

            # 6. 题型校验
            qs = node.get("questions", [])
            stats["questions"] += len(qs) if isinstance(qs, list) else 0
            check_questions(qs, nid, errors)

    # 第二遍：蓝图三档断链校验 + 构建 prereq 图
    for nid, node in loaded_nodes.items():
        links = node.get("links", [])
        if not isinstance(links, list):
            errors.append(f"[{nid}] links 必须是数组")
            continue
        for lk in links:
            to_id = lk.get("to")
            ltype = lk.get("type")
            if ltype not in VALID_LINK_TYPES:
                errors.append(f"[{nid}] 非法链接类型 type='{ltype}'")
                continue
            if to_id == nid:
                errors.append(f"[{nid}] 禁止自环链接 to='{to_id}'")
                continue

            if to_id in loaded_nodes:
                stats["active_links"] += 1
            elif to_id in planned_nodes:
                stats["planned_links"] += 1
            else:
                errors.append(f"[{nid}] 断链拦截！目标节点 '{to_id}' 既不在已生成分桶，也不在 blueprint.json 中")

            if ltype == "prereq" and to_id:
                prereq_graph[nid].append(to_id)

    # 5. DAG 无环检测
    detect_prereq_cycles(prereq_graph, errors)

    return errors, stats


def main() -> int:
    errors, stats = validate_all()
    if errors:
        print(f"❌ 校验失败，共发现 {len(errors)} 处错误：")
        for i, err in enumerate(errors, 1):
            print(f"  {i}. {err}")
        return 1

    smil_ratio = (stats["smil_count"] / stats["nodes"] * 100) if stats["nodes"] else 0
    print("✅ 知识库 6 项硬门禁全部校验通过（0 报错）！")
    print(f"   - 已校验分桶：{stats['buckets']} 个 | 知识点：{stats['nodes']} 条 | 题目：{stats['questions']} 道")
    print(f"   - 可视化分布：smil={stats['smil_count']} ({smil_ratio:.1f}%) | decision_tree={stats['decision_tree_count']} | table={stats['table_count']}")
    print(f"   - 借贷平衡分录校验：{stats['entries_checked']} 组（全部 Dr == Cr）")
    print(f"   - 知识链接：已激活 {stats['active_links']} 条 | 蓝图待扩充(planned) {stats['planned_links']} 条 | 断链 0 条")
    print("   - prereq 前置链 DAG 无环检测：PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
