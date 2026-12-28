import { getIndexSync, getNodeMeta } from "../kb_loader.js";
import { SM2_RATINGS, isDueToday } from "../sm2.js";
import {
  ERROR_TAGS,
  getAllWrongList,
  getDueWrongList,
  gradeWrongReview,
  updateWrongErrorTag,
  removeWrongQuestion,
  exportBackupJSON,
  importBackupJSON,
  getMastery,
} from "../store.js";

export function renderReviewView(root, ctx) {
  const index = getIndexSync();
  let mode = "due"; // 'due' | 'all'
  let tagFilter = "all";

  function render() {
    const allList = getAllWrongList();
    const dueList = getDueWrongList();
    const base = mode === "due" ? dueList : allList;
    const list = tagFilter === "all" ? base : base.filter((item) => item.errorTag === tagFilter);

    root.innerHTML = `
      <div class="page-wrap">
        <div class="exam-toolbar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>🧠 纯前端 SM-2 智能错题本 & 前置溯源诊断</strong>
            <button class="btn btn-sm ${mode === "due" ? "btn-primary" : ""}" id="tabDue">今日待复习 (${dueList.length})</button>
            <button class="btn btn-sm ${mode === "all" ? "btn-primary" : ""}" id="tabAll">全部错题 (${allList.length})</button>
            <select id="errTagFilter" class="calc-input" style="font-size:12px;">
              <option value="all" ${tagFilter === "all" ? "selected" : ""}>全部错因标签</option>
              ${ERROR_TAGS.map((t) => `<option value="${t}" ${tagFilter === t ? "selected" : ""}>${t}</option>`).join("")}
            </select>
          </div>

          <div style="display:flex;gap:8px;">
            <button class="btn btn-sm" id="btnExportJson">⬇ 导出 JSON 备份</button>
            <label class="btn btn-sm" style="cursor:pointer;">
              ⬆ 导入 JSON 恢复
              <input type="file" id="inputImportJson" accept=".json" style="display:none;" />
            </label>
          </div>
        </div>

        ${list.length === 0 ? `
          <div class="card" style="text-align:center;padding:36px 20px;color:var(--text-muted);">
            <div style="font-size:28px;margin-bottom:8px;">🎉</div>
            <div style="font-weight:600;color:var(--text-primary);">${mode === "due" ? "今日 SM-2 待复习队列已清空！" : "错题本暂无记录"}</div>
            <div style="font-size:12.5px;margin-top:6px;">前往「机考刷题」交卷后，答错的题目及未命中的主观题采分点会自动入库并排期复习。</div>
          </div>` : ""}

        ${list
          .map((item) => {
            const meta = getNodeMeta(item.nodeId);
            const sm2 = item.sm2 || {};
            const due = isDueToday(sm2);
            const prereqs = (meta?.links || []).filter((l) => l.type === "prereq" && l.target_status === "active");
            const weakPrereqs = prereqs.filter((l) => getMastery(l.to) !== "mastered");

            return `
              <div class="card">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                  <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                    <span class="tag ${due ? "tag-weak" : "tag-mastered"}">${due ? "⏰ 今日到期" : `📅 下次复习：${sm2.next_review}`}</span>
                    <span class="tag tag-policy">${meta ? meta.title : item.nodeId}</span>
                    <span class="tag tag-stars">EF=${sm2.easiness_factor ?? 2.5} · 间隔=${sm2.interval ?? 0}天 · 连对=${sm2.repetitions ?? 0}</span>
                    <span class="tag tag-unlearned">累计错 ${item.wrongCount || 1} 次</span>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center;">
                    <select class="calc-input" style="font-size:12px;padding:3px 6px;" data-tag-qid="${item.qid}">
                      ${ERROR_TAGS.map((t) => `<option value="${t}" ${item.errorTag === t ? "selected" : ""}>${t}</option>`).join("")}
                    </select>
                    <button class="btn btn-sm" data-open-node="${item.nodeId}">🔍 抽屉速览</button>
                    <button class="btn btn-sm btn-danger" data-del-qid="${item.qid}">移出</button>
                  </div>
                </div>

                <div style="font-weight:600;margin-bottom:8px;">${item.stem}</div>

                ${item.missedRubrics?.length ? `
                  <div style="background:var(--accent-red-bg);padding:8px 12px;border-radius:6px;font-size:12.5px;margin-bottom:8px;">
                    <strong>未命中主观题采分点：</strong>
                    <ul style="margin:4px 0 0;padding-left:18px;">
                      ${item.missedRubrics.map((r) => `<li>${r}</li>`).join("")}
                    </ul>
                  </div>` : ""}

                ${weakPrereqs.length ? `
                  <div style="background:var(--accent-amber-bg);padding:7px 10px;border-radius:6px;font-size:12px;margin-bottom:10px;">
                    ⚠️ <strong>自动前置溯源：</strong>上游前置考点尚未掌握 →
                    ${weakPrereqs
                      .map((l) => {
                        const pm = getNodeMeta(l.to);
                        return `<button class="btn btn-sm" style="margin-left:6px;padding:2px 7px;" data-open-node="${l.to}">${pm ? pm.title : l.to}</button>`;
                      })
                      .join("")}
                  </div>` : ""}

                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border-subtle);">
                  <span style="font-size:12px;color:var(--text-muted);font-weight:600;">SM-2 复盘评分：</span>
                  ${SM2_RATINGS.map(
                    (r) => `<button class="btn btn-sm" style="border-color:${r.color};color:${r.color};" data-rate-qid="${item.qid}" data-quality="${r.quality}">${r.label} <span style="opacity:0.75;font-size:11px;">(${r.hint})</span></button>`
                  ).join("")}
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    root.querySelector("#tabDue")?.addEventListener("click", () => { mode = "due"; render(); });
    root.querySelector("#tabAll")?.addEventListener("click", () => { mode = "all"; render(); });
    root.querySelector("#errTagFilter")?.addEventListener("change", (e) => { tagFilter = e.target.value; render(); });

    root.querySelectorAll("[data-tag-qid]").forEach((sel) => {
      sel.addEventListener("change", () => updateWrongErrorTag(sel.dataset.tagQid, sel.value));
    });

    root.querySelectorAll("[data-rate-qid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        gradeWrongReview(btn.dataset.rateQid, Number(btn.dataset.quality));
        render();
      });
    });

    root.querySelectorAll("[data-del-qid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        removeWrongQuestion(btn.dataset.delQid);
        render();
      });
    });

    root.querySelectorAll("[data-open-node]").forEach((btn) => {
      btn.addEventListener("click", () => ctx.openDrawer(btn.dataset.openNode));
    });

    root.querySelector("#btnExportJson")?.addEventListener("click", () => {
      const blob = new Blob([exportBackupJSON()], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `cpa-forest-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    root.querySelector("#inputImportJson")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        importBackupJSON(text);
        alert("学习进度与 SM-2 错题本已成功恢复！");
        render();
      } catch (err) {
        alert("导入失败：" + err.message);
      }
    });
  }

  render();
}
