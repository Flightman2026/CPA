import { getNodeMeta } from "../kb_loader.js";
import { getMastery } from "../store.js";

const LINK_STYLES = {
  prereq: { label: "前置", color: "#d97706" },
  unlocks: { label: "解锁", color: "#059669" },
  contrast: { label: "防混", color: "#dc2626" },
  combo: { label: "连招", color: "#7c3aed" },
  cross_subject: { label: "跨科", color: "#0d9488" },
};

/**
 * 渲染局部 1 跳关系小图（严格控制在当前节点 + 最多 7 个邻居，总计 ≤ 8 个节点）
 */
export function renderLocalGraph(container, nodeMeta, onOpenDrawer) {
  const neighbors = [];
  const seen = new Set([nodeMeta.id]);

  // 优先收集 prereq, unlocks, contrast, combo, cross_subject
  for (const lk of nodeMeta.links || []) {
    if (seen.has(lk.to)) continue;
    seen.add(lk.to);
    neighbors.push({ id: lk.to, type: lk.type, dir: "out", why: lk.why });
  }
  for (const ul of nodeMeta.unlocks || []) {
    if (seen.has(ul.from)) continue;
    seen.add(ul.from);
    neighbors.push({ id: ul.from, type: "unlocks", dir: "in", why: ul.why });
  }

  const capped = neighbors.slice(0, 7);
  if (capped.length === 0) {
    container.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;">暂无关联节点</div>`;
    return;
  }

  const W = 720;
  const H = 260;
  const cx = W / 2;
  const cy = H / 2;
  const rx = 245;
  const ry = 88;

  let linesSvg = "";
  let nodesSvg = "";

  capped.forEach((nb, i) => {
    const angle = (Math.PI * 2 * i) / capped.length - Math.PI / 2;
    const nx = cx + rx * Math.cos(angle);
    const ny = cy + ry * Math.sin(angle);
    const meta = getNodeMeta(nb.id);
    const isPlanned = !meta || meta.status === "planned";
    const style = LINK_STYLES[nb.type] || { label: nb.type, color: "#64748b" };
    const title = meta ? meta.title : nb.id;
    const shortTitle = title.length > 13 ? title.slice(0, 12) + "…" : title;
    const mastery = isPlanned ? "planned" : getMastery(nb.id);
    const strokeDash = isPlanned ? `stroke-dasharray="4,3"` : "";

    const mx = (cx + nx) / 2;
    const my = (cy + ny) / 2;

    linesSvg += `
      <line x1="${cx}" y1="${cy}" x2="${nx}" y2="${ny}" stroke="${style.color}" stroke-width="1.8" ${strokeDash} opacity="0.8"/>
      <rect x="${mx - 18}" y="${my - 9}" width="36" height="17" rx="4" fill="#ffffff" stroke="${style.color}" stroke-width="1"/>
      <text x="${mx}" y="${my + 3}" text-anchor="middle" font-size="10" font-weight="700" fill="${style.color}">${style.label}</text>
    `;

    const fill = isPlanned
      ? "#f1f5f9"
      : mastery === "mastered"
      ? "#dcfce7"
      : mastery === "weak"
      ? "#fee2e2"
      : "#ffffff";
    const border = isPlanned ? "#94a3b8" : style.color;
    const cursor = isPlanned ? "not-allowed" : "pointer";

    nodesSvg += `
      <g class="lg-node" data-nid="${nb.id}" data-planned="${isPlanned ? "1" : "0"}" style="cursor:${cursor};">
        <rect x="${nx - 78}" y="${ny - 20}" width="156" height="40" rx="8" fill="${fill}" stroke="${border}" stroke-width="1.5" ${strokeDash}/>
        <text x="${nx}" y="${ny - 2}" text-anchor="middle" font-size="11" font-weight="600" fill="#0f172a">${shortTitle}</text>
        <text x="${nx}" y="${ny + 13}" text-anchor="middle" font-size="9.5" fill="#64748b">${isPlanned ? "待扩充(blueprint)" : nb.id}</text>
      </g>
    `;
  });

  const centerTitle = nodeMeta.title.length > 14 ? nodeMeta.title.slice(0, 13) + "…" : nodeMeta.title;

  container.innerHTML = `
    <div style="overflow-x:auto;background:#ffffff;border:1px solid var(--border-subtle);border-radius:10px;padding:6px;">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}">
        ${linesSvg}
        <g>
          <rect x="${cx - 90}" y="${cy - 24}" width="180" height="48" rx="10" fill="#1e40af" stroke="#1e3a8a" stroke-width="2"/>
          <text x="${cx}" y="${cy - 3}" text-anchor="middle" font-size="12" font-weight="700" fill="#ffffff">${centerTitle}</text>
          <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="10" fill="#bfdbfe">当前考点 · ${nodeMeta.id}</text>
        </g>
        ${nodesSvg}
      </svg>
    </div>
    <div style="font-size:11.5px;color:var(--text-muted);margin-top:6px;">
      仅展示当前节点的局部 1 跳直接关联（共 ${capped.length + 1} 个节点）；点击实线节点在右侧抽屉速览，虚线节点为 blueprint.json 待扩充考点。
    </div>
  `;

  container.querySelectorAll(".lg-node").forEach((el) => {
    el.addEventListener("click", () => {
      if (el.dataset.planned === "1") return;
      onOpenDrawer(el.dataset.nid);
    });
  });
}
