import { getIndexSync, loadAllActiveBuckets } from "../kb_loader.js";
import { getAllWrongList } from "../store.js";

function blankFormula(str) {
  // 自动将关键数字、百分比、年限、括号关键词挖空生成下划线
  return str.replace(/(\d+(?:\.\d+)?%|\d+\s*(?:个月|年|日|万|万元)|【[^】]+】)/g, (m) => `<span class="blank-slot">${m}</span>`);
}

export async function renderPrintView(root) {
  const index = getIndexSync();
  const buckets = await loadAllActiveBuckets();

  let selectedSource = Object.keys(index.buckets)[0] || "wrong";
  let printMode = "recite"; // 'recite' | 'blank'

  function getNodesForSource() {
    if (selectedSource === "wrong") {
      const wrongIds = new Set(getAllWrongList().map((w) => w.nodeId));
      const matched = [];
      for (const b of buckets) {
        for (const n of b.nodes) {
          if (wrongIds.has(n.id)) matched.push(n);
        }
      }
      return { title: "CPA 错题集关联核心考点讲义", nodes: matched };
    }
    const targetBucket = buckets.find((b) => `kb/buckets/${b.subject}_${b.chapter}.json` === selectedSource);
    return {
      title: targetBucket ? `${targetBucket.chapter_title} · 极简精讲讲义` : "CPA 讲义",
      nodes: targetBucket ? targetBucket.nodes : [],
    };
  }

  function render() {
    const { title, nodes } = getNodesForSource();
    const isBlank = printMode === "blank";

    root.innerHTML = `
      <div class="page-wrap">
        <div class="exam-toolbar no-print">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <strong>🖨️ A4 极简讲义 / 挖空默写打印</strong>
            <select id="printSourceSel" class="calc-input" style="font-size:12.5px;">
              ${Object.entries(index.buckets)
                .map(([path, b]) => `<option value="${path}" ${selectedSource === path ? "selected" : ""}>${b.chapter_title} (${b.node_count}点)</option>`)
                .join("")}
              <option value="wrong" ${selectedSource === "wrong" ? "selected" : ""}>仅打印错题本关联考点</option>
            </select>
            <button class="btn btn-sm ${!isBlank ? "btn-primary" : ""}" id="btnRecite">📖 背诵版</button>
            <button class="btn btn-sm ${isBlank ? "btn-primary" : ""}" id="btnBlank">✏️ 挖空默写版</button>
          </div>
          <button class="btn btn-primary" id="btnDoPrint">🖨️ 调用系统打印 / 导出 A4 PDF</button>
        </div>

        <div class="print-sheet">
          <div style="border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:flex-end;">
            <div>
              <h2 style="margin:0;font-size:18px;">${title}</h2>
              <div style="font-size:11.5px;color:#475569;margin-top:3px;">模式：${isBlank ? "挖空默写版（自动挖空分录/关键税率/期限/口诀）" : "完整背诵版"} · CPA 知识森林 2026</div>
            </div>
            <div style="font-size:11px;color:#475569;">共 ${nodes.length} 个核心考点</div>
          </div>

          ${nodes.length === 0 ? `<div style="padding:30px;text-align:center;color:#64748b;">当前选择范围内暂无考点（若选错题集请先在机考模块产生错题）。</div>` : ""}

          ${nodes
            .map(
              (n, i) => `
            <article class="print-node">
              <h3>${i + 1}. ${n.title} <span style="font-size:11px;font-weight:500;color:#475569;">[${"★".repeat(n.stars)} · ${n.policy_tag} · ${n.exam_freq}]</span></h3>
              <div style="font-size:12.5px;margin-bottom:6px;"><strong>破题：</strong>${isBlank ? blankFormula(n.one_liner) : n.one_liner}</div>

              ${n.key_formulas?.length ? `
                <div style="font-size:12px;margin-bottom:6px;">
                  <strong>核心口径/公式：</strong>
                  <ul style="margin:3px 0 0;padding-left:18px;">
                    ${n.key_formulas.map((f) => `<li>${isBlank ? blankFormula(f) : f}</li>`).join("")}
                  </ul>
                </div>` : ""}

              ${(n.structured_entries || [])
                .map(
                  (en) => `
                <div class="print-entry-box" style="border:1px solid #cbd5e1;border-radius:4px;padding:6px 10px;font-size:12px;">
                  <div style="font-weight:700;margin-bottom:4px;">分录：${en.label}</div>
                  ${en.lines
                    .map((l) => {
                      const acc = isBlank && l.blankable ? `<span class="blank-slot">${l.account}</span>` : l.account;
                      const amt = isBlank && l.blankable ? `<span class="blank-slot">${l.amount}</span>` : l.amount;
                      return `<div style="font-family:var(--font-mono);padding-left:${l.dir === "Cr" ? "24px" : "0"};">${l.dir === "Dr" ? "借：" : "贷："}${acc}　${amt}</div>`;
                    })
                    .join("")}
                </div>`
                )
                .join("")}

              ${n.visual_type === "table" && n.visual_payload?.headers ? `
                <div class="print-table-wrap">
                  <table class="data-table" style="font-size:11.5px;">
                    <thead><tr>${n.visual_payload.headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
                    <tbody>
                      ${n.visual_payload.rows
                        .map(
                          (row) => `<tr>${row.map((cell, ci) => `<td>${isBlank && ci > 0 ? blankFormula(cell) : cell}</td>`).join("")}</tr>`
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>` : ""}

              ${n.pitfalls?.length ? `
                <div style="font-size:11.5px;color:#334155;margin-top:6px;">
                  <strong>避坑：</strong>${n.pitfalls.join("；")}
                </div>` : ""}
            </article>`
            )
            .join("")}
        </div>
      </div>
    `;

    root.querySelector("#printSourceSel")?.addEventListener("change", (e) => { selectedSource = e.target.value; render(); });
    root.querySelector("#btnRecite")?.addEventListener("click", () => { printMode = "recite"; render(); });
    root.querySelector("#btnBlank")?.addEventListener("click", () => { printMode = "blank"; render(); });
    root.querySelector("#btnDoPrint")?.addEventListener("click", () => window.print());
  }

  render();
}
