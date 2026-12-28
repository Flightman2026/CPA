#!/usr/bin/env python3
"""
CPA Knowledge Forest - 轻量级运行时索引构建脚本
1. 先调用 validate_kb.validate_all() 执行 6 项硬门禁校验；未通过则中止写入。
2. 扫描全部已生成分桶与 kb/blueprint.json，自动反推 unlocks 反向链接与邻接表。
3. 生成 kb/index.json（严禁手改）。
"""

import json
import sys
from datetime import datetime
from pathlib import Path
from collections import defaultdict

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import validate_kb  # noqa: E402

KB_DIR = ROOT / "kb"
BLUEPRINT_PATH = KB_DIR / "blueprint.json"
BUCKETS_DIR = KB_DIR / "buckets"
INDEX_PATH = KB_DIR / "index.json"


def build_index() -> int:
    errors, stats = validate_kb.validate_all()
    if errors:
        print(f"❌ 校验未通过（{len(errors)} 处错误），已中止生成 kb/index.json：")
        for i, err in enumerate(errors, 1):
            print(f"  {i}. {err}")
        return 1

    with open(BLUEPRINT_PATH, "r", encoding="utf-8") as f:
        blueprint = json.load(f)

    planned_nodes = blueprint.get("planned_nodes", {})
    bucket_files = sorted(BUCKETS_DIR.glob("*.json"))

    nodes_meta = {}
    unlocks_map = defaultdict(list)
    chapter_node_ids = defaultdict(list)
    bucket_stats = {}

    # 收集所有已生成节点元数据
    for bpath in bucket_files:
        rel_bucket = str(bpath.relative_to(ROOT)).replace("\\", "/")
        with open(bpath, "r", encoding="utf-8") as f:
            bucket = json.load(f)

        q_count = 0
        for node in bucket.get("nodes", []):
            nid = node["id"]
            qs = node.get("questions", [])
            q_count += len(qs)
            chap_key = f"{node['subject']}:{node['chapter']}"
            chapter_node_ids[chap_key].append(nid)

            nodes_meta[nid] = {
                "id": nid,
                "status": "active",
                "subject": node["subject"],
                "chapter": node["chapter"],
                "section": node["section"],
                "title": node["title"],
                "stars": node["stars"],
                "exam_freq": node["exam_freq"],
                "effective_year": node["effective_year"],
                "policy_tag": node["policy_tag"],
                "visual_type": node["visual_type"],
                "bucket": rel_bucket,
                "question_count": len(qs),
                "question_types": sorted({q["type"] for q in qs}),
                "links": [],
                "unlocks": [],
            }

            for lk in node.get("links", []):
                to_id = lk["to"]
                ltype = lk["type"]
                nodes_meta[nid]["links"].append({
                    "to": to_id,
                    "type": ltype,
                    "why": lk.get("why", ""),
                })
                if ltype == "prereq":
                    unlocks_map[to_id].append({
                        "from": nid,
                        "why": lk.get("why", ""),
                    })

        bucket_stats[rel_bucket] = {
            "subject": bucket.get("subject"),
            "chapter": bucket.get("chapter"),
            "chapter_title": bucket.get("chapter_title"),
            "node_count": len(bucket.get("nodes", [])),
            "question_count": q_count,
        }

    # 合并 blueprint 中的 planned 节点（仅尚未生成的）
    planned_meta = {}
    for pid, pinfo in planned_nodes.items():
        if pid not in nodes_meta:
            planned_meta[pid] = {
                "id": pid,
                "status": "planned",
                "subject": pinfo["subject"],
                "chapter": pinfo["chapter"],
                "section": pinfo.get("section", "待扩充"),
                "title": pinfo["title"],
                "stars": pinfo.get("stars", 2),
                "bucket": pinfo["bucket"],
                "unlocks": [],
            }

    # 回填 unlocks 反向链接（包含 active 与 planned 目标）
    for target_id, unlocked_list in unlocks_map.items():
        if target_id in nodes_meta:
            nodes_meta[target_id]["unlocks"] = unlocked_list
        elif target_id in planned_meta:
            planned_meta[target_id]["unlocks"] = unlocked_list

    # 给每个 links 标注目标当前状态（active / planned）
    for nid, nmeta in nodes_meta.items():
        for lk in nmeta["links"]:
            lk["target_status"] = "active" if lk["to"] in nodes_meta else "planned"

    # 组装科目章节目录树
    subjects_tree = []
    for subj in blueprint.get("subjects", []):
        sid = subj["id"]
        chapters_out = []
        active_nodes_in_subj = 0
        for ch in subj.get("chapters", []):
            ckey = f"{sid}:{ch['id']}"
            nids = chapter_node_ids.get(ckey, [])
            active_nodes_in_subj += len(nids)
            chapters_out.append({
                "id": ch["id"],
                "title": ch["title"],
                "bucket": ch["bucket"],
                "status": "active" if nids else "planned",
                "node_ids": nids,
            })
        subjects_tree.append({
            "id": sid,
            "name": subj["name"],
            "short": subj["short"],
            "color": subj["color"],
            "active_node_count": active_nodes_in_subj,
            "chapters": chapters_out,
        })

    index_obj = {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "version": blueprint.get("version", "2026.1"),
        "stats": {
            "active_buckets": len(bucket_files),
            "active_nodes": len(nodes_meta),
            "planned_nodes": len(planned_meta),
            "total_questions": stats["questions"],
            "unlocks_edges": sum(len(v) for v in unlocks_map.values()),
        },
        "subjects": subjects_tree,
        "nodes": nodes_meta,
        "planned": planned_meta,
        "buckets": bucket_stats,
    }

    with open(INDEX_PATH, "w", encoding="utf-8") as f:
        json.dump(index_obj, f, ensure_ascii=False, indent=2)

    print(f"✅ 已成功生成运行时索引：{INDEX_PATH.relative_to(ROOT)}")
    print(f"   - 激活知识点：{len(nodes_meta)} | 蓝图待扩充节点：{len(planned_meta)} | 总题数：{stats['questions']} | 自动反推 unlocks 边：{index_obj['stats']['unlocks_edges']}")
    return 0


if __name__ == "__main__":
    sys.exit(build_index())
