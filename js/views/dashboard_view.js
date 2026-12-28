import { getIndexSync } from "../kb_loader.js";
import { getState, getMastery, getDueWrongList, recordCheckin } from "../store.js";
import { todayISO } from "../sm2.js";

export function renderDashboardView(root) {
  const index = getIndexSync();
  const state = getState();
  const dueCount = getDueWrongList().length;
  const allNodes = Object.values(index.nodes);

  const masteredTotal = allNodes.filter((n) => getMastery(n.id) === "mastered").length;
  const weakTotal = allNodes.filter((n) => getMastery(n.id) === "weak").length;

  const att = state.attempts;
  const choiceRate = att.choice.total ? ((att.choice.correct / att.choice.total) * 100).toFixed(1) + "%" : "—";
  const fillRate = att.fill.total ? ((att.fill.correct / att.fill.total) * 100).toFixed(1) + "%" : "—";
  const subjRate = att.subjective.maxSum ? ((att.subjective.scoreSum / att.subjective.maxSum) * 100).toFixed(1) + "%" : "—";

  const today = todayISO();
  const checkedToday = state.checkins.includes(today);

  // 薄弱章节热力图
  const chapterHeat = [];
  for (const subj of index.subjects) {
    for (const ch of subj.chapters) {
      if (ch.status !== "active") continue;
      const total = ch.node_ids.length;
      const weak = ch.node_ids.filter((id) => getMastery(id) === "weak").length;
      const mastered = ch.node_ids.filter((id) => getMastery(id) === "mastered").length;
      chapterHeat.push({
        subjName: subj.name,
        title: ch.title,
        total,
        weak,
        mastered,
        unlearned: total - weak - mastered,
      });
    }
  }

  root.innerHTML = `
    <div class="page-wrap">
      <div class="exam-toolbar">
        <div>
          <strong>📊 CPA 专业阶段备考进度看板</strong>
          <div style="font-size:12px;color:var(--text-muted);">已激活 ${index.stats.active_buckets} 个分桶 · ${index.stats.active_nodes} 条知识点 · 蓝图待扩充 ${index.stats.planned_nodes} 条</div>
        </div>
        <button class="btn ${checkedToday ? "" : "btn-primary"}" id="btnCheckin">
          ${checkedToday ? `✅ 今日已打卡（累计 ${state.checkins.length} 天）` : "🔥 今日学习打卡"}
        </button>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div style="font-size:12px;color:var(--text-muted);">总体掌握率（已激活考点）</div>
          <div class="kpi-val" style="color:var(--accent-green);">${allNodes.length ? ((masteredTotal / allNodes.length) * 100).toFixed(0) : 0}%</div>
          <div style="font-size:12px;color:var(--text-secondary);">已掌握 ${masteredTotal} / 薄弱 ${weakTotal} / 共 ${allNodes.length}</div>
        </div>
        <div class="kpi-card">
          <div style="font-size:12px;color:var(--text-muted);">今日 SM-2 待复习</div>
          <div class="kpi-val" style="color:${dueCount > 0 ? "var(--accent-red)" : "var(--accent-green)"};">${dueCount}</div>
          <div style="font-size:12px;color:var(--text-secondary);">累计打卡 ${state.checkins.length} 天</div>
        </div>
        <div class="kpi-card">
          <div style="font-size:12px;color:var(--text-muted);">场景选择题正确率</div>
          <div class="kpi-val" style="color:var(--brand);">${choiceRate}</div>
          <div style="font-size:12px;color:var(--text-secondary);">已做 ${att.choice.total} 题（对 ${att.choice.correct}）</div>
        </div>
        <div class="kpi-card">
          <div style="font-size:12px;color:var(--text-muted);">结构化填空 / 主观题得分率</div>
          <div class="kpi-val" style="color:var(--accent-purple);">${fillRate} / ${subjRate}</div>
          <div style="font-size:12px;color:var(--text-secondary);">填空 ${att.fill.total} 题 · 主观 ${att.subjective.total} 题</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>📚 专业阶段 6 科知识点掌握进度</span></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px;">
          ${index.subjects
            .map((subj) => {
              const subjNodes = allNodes.filter((n) => n.subject === subj.id);
              const mCnt = subjNodes.filter((n) => getMastery(n.id) === "mastered").length;
              const pct = subjNodes.length ? Math.round((mCnt / subjNodes.length) * 100) : 0;
              return `
                <div style="padding:12px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-elevated);">
                  <div style="display:flex;justify-content:space-between;margin-bottom:6px;font-weight:700;">
                    <span><span class="subject-dot" style="background:${subj.color};"></span>${subj.name}</span>
                    <span style="font-size:12px;color:var(--text-muted);">${subjNodes.length ? `${mCnt}/${subjNodes.length} (${pct}%)` : "待扩充"}</span>
                  </div>
                  <div class="progress-track"><div class="progress-fill" style="width:${pct}%;background:${subj.color};"></div></div>
                </div>
              `;
            })
            .join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>🔥 薄弱章节热力图（已激活章节）</span></div>
        <table class="data-table">
          <thead>
            <tr><th>科目</th><th>章节</th><th>已掌握</th><th>薄弱预警</th><th>未学</th><th>热力状态</th></tr>
          </thead>
          <tbody>
            ${chapterHeat
              .map((h) => {
                const badge =
                  h.weak >= 2
                    ? `<span class="tag tag-weak">高风险 · 优先攻坚</span>`
                    : h.mastered === h.total
                    ? `<span class="tag tag-mastered">已通关</span>`
                    : `<span class="tag tag-stars">稳步推进中</span>`;
                return `<tr>
                  <td><strong>${h.subjName}</strong></td>
                  <td>${h.title}</td>
                  <td style="color:var(--accent-green);font-weight:700;">${h.mastered}</td>
                  <td style="color:var(--accent-red);font-weight:700;">${h.weak}</td>
                  <td>${h.unlearned}</td>
                  <td>${badge}</td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  root.querySelector("#btnCheckin")?.addEventListener("click", () => {
    recordCheckin();
    renderDashboardView(root);
  });
}
