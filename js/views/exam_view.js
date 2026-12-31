import { getIndexSync, loadAllActiveBuckets, getNodeMeta } from "../kb_loader.js";
import { recordAttempt, upsertWrongQuestion, getMastery, setMastery, getState, getCustomQuestions } from "../store.js";
import { mountAiExplainer, hasSavedAiExplanation } from "../components/ai_explainer.js";

const QTYPE_LABELS = {
  single_choice: "单选题",
  multi_choice: "严苛多选题（全对得分）",
  entry_fill: "会计分录填空（借贷平衡校验）",
  step_calc: "分步计算填空",
  slot_fill: "法条/税率槽位填空",
  subjective: "综合/主观题（Rubric采分点自检）",
};

function normalizeStr(s) {
  return String(s ?? "")
    .trim()
    .replace(/\s+/g, "")
    .toLowerCase();
}

export async function renderExamView(root, ctx) {
  const index = getIndexSync();
  const buckets = await loadAllActiveBuckets();

  // 汇总所有题目（含 AI 生成并保存的同源变形题，按 q.id 去重）
  const allQuestions = [];
  for (const b of buckets) {
    for (const n of b.nodes) {
      const seen = new Set();
      const merged = [...(n.questions || []), ...getCustomQuestions(n.id)];
      for (const q of merged) {
        if (seen.has(q.id)) continue;
        seen.add(q.id);
        allQuestions.push({
          ...q,
          nodeId: n.id,
          nodeTitle: n.title,
          subject: n.subject,
          chapter: n.chapter,
          policy_tag: n.policy_tag,
        });
      }
    }
  }

  // 构建章节下拉选项列表
  const activeChapters = [];
  for (const subj of index.subjects) {
    for (const ch of subj.chapters) {
      if (ch.status === "active") {
        activeChapters.push({
          key: `chapter:${subj.id}:${ch.id}`,
          subjectName: subj.name,
          subjectId: subj.id,
          chapterId: ch.id,
          title: ch.title,
        });
      }
    }
  }

  let filterScope = ctx.examFilterNodeId ? `node:${ctx.examFilterNodeId}` : "unmastered";
  let currentList = getFilteredQuestions(filterScope);
  if (!currentList.length && filterScope === "unmastered") {
    filterScope = "all";
    currentList = getFilteredQuestions("all");
  }
  let curIdx = 0;
  let submitted = false;
  let secondsLeft = 30 * 60;
  let timerHandle = null;

  const userAnswers = {}; // qid -> value
  const flaggedSet = new Set();
  const gradeResults = {}; // qid -> { correct, score, maxScore, detail, missedRubrics }

  function getFilteredQuestions(scope) {
    if (scope === "all") return allQuestions;
    if (scope === "unmastered") {
      return allQuestions.filter((q) => getMastery(q.nodeId) !== "mastered");
    }
    if (scope === "weak") {
      return allQuestions.filter((q) => getMastery(q.nodeId) === "weak");
    }
    if (scope.startsWith("node:")) {
      const nid = scope.slice(5);
      return allQuestions.filter((q) => q.nodeId === nid);
    }
    if (scope.startsWith("subj_unmastered:")) {
      const sid = scope.slice(16);
      return allQuestions.filter((q) => q.subject === sid && getMastery(q.nodeId) !== "mastered");
    }
    if (scope.startsWith("subj:")) {
      const sid = scope.slice(5);
      return allQuestions.filter((q) => q.subject === sid);
    }
    if (scope.startsWith("chapter:")) {
      const [, sid, cid] = scope.split(":");
      return allQuestions.filter((q) => q.subject === sid && q.chapter === cid);
    }
    return allQuestions;
  }

  function startTimer() {
    if (timerHandle) clearInterval(timerHandle);
    timerHandle = setInterval(() => {
      if (submitted) return;
      secondsLeft = Math.max(0, secondsLeft - 1);
      const el = root.querySelector("#examTimer");
      if (el) {
        const m = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
        const s = String(secondsLeft % 60).padStart(2, "0");
        el.textContent = `⏱ ${m}:${s}`;
      }
    }, 1000);
  }

  function initAnswerFor(q) {
    if (userAnswers[q.id] !== undefined) return;
    if (q.type === "multi_choice") userAnswers[q.id] = [];
    else if (q.type === "entry_fill") {
      userAnswers[q.id] = [
        { dir: "Dr", account: q.account_pool[0] || "", amount: "" },
        { dir: "Cr", account: q.account_pool[1] || "", amount: "" },
      ];
    } else if (q.type === "step_calc") {
      userAnswers[q.id] = q.steps.map(() => "");
    } else if (q.type === "slot_fill") {
      userAnswers[q.id] = q.slots.map(() => "");
    } else if (q.type === "subjective") {
      userAnswers[q.id] = { text: "", checked: [], revealed: false };
    } else {
      userAnswers[q.id] = "";
    }
  }

  function gradeQuestion(q) {
    initAnswerFor(q);
    const ans = userAnswers[q.id];

    if (q.type === "single_choice") {
      const ok = ans === q.answer;
      recordAttempt("choice", ok);
      if (ok) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: "准则/法条记混",
        });
      }
      return { correct: ok, score: ok ? 2 : 0, maxScore: 2, detail: ok ? "回答正确 (+2分 · 已自动标为【已掌握】)" : `回答错误，标准答案为 ${q.answer}` };
    }

    if (q.type === "multi_choice") {
      const uSet = [...new Set(ans)].sort().join(",");
      const cSet = [...new Set(q.answer)].sort().join(",");
      const ok = uSet === cSet;
      recordAttempt("choice", ok);
      if (ok) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: "审题漏条件",
        });
      }
      return {
        correct: ok,
        score: ok ? 2 : 0,
        maxScore: 2,
        detail: ok ? "全对得分 (+2分 · 已自动标为【已掌握】)" : `CPA多选严苛判分：少选/错选均0分（标准答案：${q.answer.join("、")}）`,
      };
    }

    if (q.type === "entry_fill") {
      const dr = ans.filter((l) => l.dir === "Dr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
      const cr = ans.filter((l) => l.dir === "Cr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
      const balanced = dr > 0 && Math.abs(dr - cr) <= 0.01;
      const normUser = ans
        .filter((l) => l.account && l.amount !== "")
        .map((l) => `${l.dir}|${l.account}|${Number(parseFloat(l.amount).toFixed(2))}`)
        .sort();
      const normStd = q.answer_lines
        .map((l) => `${l.dir}|${l.account}|${Number(parseFloat(l.amount).toFixed(2))}`)
        .sort();
      const ok = balanced && normUser.length === normStd.length && normUser.every((v, i) => v === normStd[i]);
      recordAttempt("fill", ok);
      if (ok) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: balanced ? "准则/法条记混" : "计算失误",
        });
      }
      return {
        correct: ok,
        score: ok ? 4 : 0,
        maxScore: 4,
        detail: ok ? "借贷平衡且科目金额完全准确 (+4分 · 已自动标为【已掌握】)" : balanced ? "借贷平衡，但科目或金额与标准分录不一致" : `借贷不平衡（借=${dr}，贷=${cr}）`,
      };
    }

    if (q.type === "step_calc") {
      let hit = 0;
      const perStep = q.steps.map((st, idx) => {
        const val = parseFloat(ans[idx]);
        const tol = st.tolerance ?? 0.05;
        const ok = Number.isFinite(val) && Math.abs(val - Number(st.answer)) <= tol;
        if (ok) hit += 1;
        return ok;
      });
      const allOk = hit === q.steps.length;
      recordAttempt("fill", allOk);
      if (allOk) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: "计算失误",
        });
      }
      return {
        correct: allOk,
        score: hit,
        maxScore: q.steps.length,
        perStep,
        detail: `逐空判分：命中 ${hit} / ${q.steps.length} 空${allOk ? "（已自动标为【已掌握】）" : ""}`,
      };
    }

    if (q.type === "slot_fill") {
      let hit = 0;
      const perSlot = q.slots.map((sl, idx) => {
        const u = normalizeStr(ans[idx]);
        const accepts = (sl.accept || [sl.answer]).map(normalizeStr);
        const ok = accepts.includes(u);
        if (ok) hit += 1;
        return ok;
      });
      const allOk = hit === q.slots.length;
      recordAttempt("fill", allOk);
      if (allOk) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: "税率/公式记错",
        });
      }
      return {
        correct: allOk,
        score: hit,
        maxScore: q.slots.length,
        perSlot,
        detail: `法条/税率槽位命中 ${hit} / ${q.slots.length} 空${allOk ? "（已自动标为【已掌握】）" : ""}`,
      };
    }

    if (q.type === "subjective") {
      const checkedSet = new Set(ans.checked || []);
      let score = 0;
      const missedRubrics = [];
      for (const r of q.rubric) {
        if (checkedSet.has(r.id)) score += Number(r.points);
        else missedRubrics.push(`${r.text} (${r.points}分)`);
      }
      const full = missedRubrics.length === 0;
      recordAttempt("subjective", full, score, q.total_score);
      if (full) {
        setMastery(q.nodeId, "mastered");
      } else {
        upsertWrongQuestion({
          qid: q.id, nodeId: q.nodeId, subject: q.subject, chapter: q.chapter,
          qtype: q.type, stem: q.stem, errorTag: "准则/法条记混", missedRubrics,
        });
      }
      return {
        correct: full,
        score,
        maxScore: q.total_score,
        missedRubrics,
        detail: `Rubric 自检得分：${score} / ${q.total_score} 分${missedRubrics.length ? `（${missedRubrics.length} 条未命中采分点已自动记入错题本）` : "（全中 · 已自动标为【已掌握】！）"}`,
      };
    }
    return { correct: false, score: 0, maxScore: 1, detail: "" };
  }

  function renderPrereqDiagnosis(nodeId) {
    const meta = index.nodes[nodeId];
    if (!meta) return "";
    const prereqs = (meta.links || []).filter((l) => l.type === "prereq" && l.target_status === "active");
    const wrongBook = getState().wrongBook || {};
    const weakUpstream = prereqs.filter((l) => {
      const notMastered = getMastery(l.to) !== "mastered";
      const hasWrong = Object.values(wrongBook).some((w) => w.nodeId === l.to);
      return notMastered || hasWrong;
    });
    if (!weakUpstream.length) return "";
    return `
      <div class="prereq-bar" style="margin-top:12px;">
        <div>
          <strong>🔎 前置溯源诊断：</strong>检测到本考点上游前置基础尚未稳固，建议先回溯前置考点并重做基础题：
          <div class="link-chips">
            ${weakUpstream
              .map((l) => {
                const m = getNodeMeta(l.to);
                return `<button class="link-chip" data-diag-drawer="${l.to}">
                  <span class="link-type-badge lt-prereq">回溯前置</span>
                  <span>${m ? m.title : l.to}</span>
                </button>`;
              })
              .join("")}
          </div>
        </div>
      </div>
    `;
  }

  function renderScopeOptions() {
    const unmCnt = allQuestions.filter((q) => getMastery(q.nodeId) !== "mastered").length;
    const weakCnt = allQuestions.filter((q) => getMastery(q.nodeId) === "weak").length;
    const accCnt = allQuestions.filter((q) => q.subject === "accounting").length;
    const accUnmCnt = allQuestions.filter((q) => q.subject === "accounting" && getMastery(q.nodeId) !== "mastered").length;
    const taxCnt = allQuestions.filter((q) => q.subject === "tax").length;

    const chapOpts = activeChapters
      .map((c) => {
        const qs = allQuestions.filter((q) => q.subject === c.subjectId && q.chapter === c.chapterId);
        const rem = qs.filter((q) => getMastery(q.nodeId) !== "mastered").length;
        return `<option value="${c.key}" ${filterScope === c.key ? "selected" : ""}>[${c.subjectName}] ${c.title} (${qs.length}题 · 未过${rem})</option>`;
      })
      .join("");

    return `
      <option value="unmastered" ${filterScope === "unmastered" ? "selected" : ""}>🎯 仅刷未掌握（盲点摸底 · ${unmCnt}题）</option>
      <option value="weak" ${filterScope === "weak" ? "selected" : ""}>🔴 仅刷薄弱考点 (${weakCnt}题)</option>
      <option value="all" ${filterScope === "all" ? "selected" : ""}>全部已建题库 (${allQuestions.length}题)</option>
      <option value="subj_unmastered:accounting" ${filterScope === "subj_unmastered:accounting" ? "selected" : ""}>《会计》仅未掌握 (${accUnmCnt}题)</option>
      <option value="subj:accounting" ${filterScope === "subj:accounting" ? "selected" : ""}>《会计》全部 (${accCnt}题)</option>
      <option value="subj:tax" ${filterScope === "subj:tax" ? "selected" : ""}>《税法》已建章节 (${taxCnt}题)</option>
      ${ctx.examFilterNodeId ? `<option value="node:${ctx.examFilterNodeId}" ${filterScope === `node:${ctx.examFilterNodeId}` ? "selected" : ""}>当前考点专项 (${ctx.examFilterNodeId})</option>` : ""}
      <optgroup label="📂 按章节摸底（先考后学，考过自动翻篇）">
        ${chapOpts}
      </optgroup>
    `;
  }

  function render() {
    if (!currentList.length) {
      root.innerHTML = `
        <div class="page-wrap">
          <div class="exam-toolbar">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <strong>🖥️ CPA 三合一机考仿真引擎</strong>
              <select id="examScopeSelect" class="calc-input" style="font-size:12.5px;">${renderScopeOptions()}</select>
            </div>
          </div>
          <div class="card" style="text-align:center;padding:32px;">
            <div style="font-size:16px;font-weight:700;margin-bottom:8px;">🎉 当前筛选范围内暂无待攻克题目！</div>
            <div style="font-size:13px;color:var(--text-muted);">你可以切换上方下拉框选择「全部已建题库」或任意章节进行巩固复测。</div>
          </div>
        </div>`;
      root.querySelector("#examScopeSelect")?.addEventListener("change", (e) => {
        filterScope = e.target.value;
        currentList = getFilteredQuestions(filterScope);
        curIdx = 0;
        submitted = false;
        Object.keys(gradeResults).forEach((k) => delete gradeResults[k]);
        render();
      });
      return;
    }

    const q = currentList[curIdx];
    initAnswerFor(q);
    const ans = userAnswers[q.id];
    const gr = gradeResults[q.id];
    const isGraded = submitted || Boolean(gr);

    const m = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
    const s = String(secondsLeft % 60).padStart(2, "0");

    let bodyHtml = "";

    // 1. 单选 / 多选
    if (q.type === "single_choice" || q.type === "multi_choice") {
      const isMulti = q.type === "multi_choice";
      const ansSet = new Set(isMulti ? q.answer : [q.answer]);
      bodyHtml = q.options
        .map((opt) => {
          const picked = isMulti ? ans.includes(opt.key) : ans === opt.key;
          let cls = picked ? "selected" : "";
          if (isGraded) {
            if (ansSet.has(opt.key)) cls = "correct";
            else if (picked) cls = "wrong";
          }
          return `
            <div class="option-row ${cls}" data-opt="${opt.key}">
              <input type="${isMulti ? "checkbox" : "radio"}" ${picked ? "checked" : ""} ${isGraded ? "disabled" : ""} style="margin-top:3px;" />
              <div style="flex:1;">
                <div><strong>${opt.key}.</strong> ${opt.text}</div>
                ${isGraded && opt.error_reason ? `<div style="font-size:12px;color:var(--accent-red);margin-top:4px;">❌ 干扰项错因：${opt.error_reason}</div>` : ""}
              </div>
            </div>
          `;
        })
        .join("");
    }

    // 2. 会计分录填空
    if (q.type === "entry_fill") {
      const dr = ans.filter((l) => l.dir === "Dr").reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
      const cr = ans.filter((l) => l.dir === "Cr").reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
      const bal = dr > 0 && Math.abs(dr - cr) <= 0.01;
      bodyHtml = `
        <div id="entryRows">
          ${ans
            .map(
              (row, i) => `
            <div class="entry-editor-row">
              <select data-ef-dir="${i}" ${isGraded ? "disabled" : ""}>
                <option value="Dr" ${row.dir === "Dr" ? "selected" : ""}>借 (Dr)</option>
                <option value="Cr" ${row.dir === "Cr" ? "selected" : ""}>贷 (Cr)</option>
              </select>
              <select data-ef-acc="${i}" ${isGraded ? "disabled" : ""}>
                ${q.account_pool.map((acc) => `<option value="${acc}" ${row.account === acc ? "selected" : ""}>${acc}</option>`).join("")}
              </select>
              <input type="number" step="0.01" placeholder="金额" value="${row.amount}" data-ef-amt="${i}" ${isGraded ? "disabled" : ""} />
              <button class="btn btn-sm" data-ef-del="${i}" ${isGraded ? "disabled" : ""}>✕</button>
            </div>`
            )
            .join("")}
        </div>
        ${!isGraded ? `<button class="btn btn-sm" id="btnAddEntryRow">+ 添加分录行</button>` : ""}
        <div class="balance-bar ${bal ? "ok" : "err"}">
          <span>借方合计：${dr.toFixed(2)} | 贷方合计：${cr.toFixed(2)}</span>
          <span>${bal ? "✅ 借贷平衡" : `⚠️ 差额 ${Math.abs(dr - cr).toFixed(2)}`}</span>
        </div>
        ${isGraded ? `
          <div style="margin-top:12px;padding:10px;background:var(--bg-elevated);border-radius:8px;">
            <strong>标准分录答案：</strong>
            ${q.answer_lines.map((l) => `<div style="font-family:var(--font-mono);font-size:12.5px;">${l.dir === "Dr" ? "借：" : "　贷："}${l.account}　${l.amount}</div>`).join("")}
          </div>` : ""}
      `;
    }

    // 3. 分步计算填空
    if (q.type === "step_calc") {
      bodyHtml = q.steps
        .map((st, idx) => {
          const ok = gr?.perStep?.[idx];
          return `
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
              <label style="flex:1;min-width:240px;font-weight:500;">${st.label}</label>
              <input type="number" step="0.01" class="calc-input" style="width:140px;" data-sc-idx="${idx}" value="${ans[idx]}" placeholder="输入数值" ${isGraded ? "disabled" : ""} />
              <span style="min-width:36px;color:var(--text-muted);">${st.unit || ""}</span>
              ${isGraded ? `<span class="tag ${ok ? "tag-mastered" : "tag-weak"}">${ok ? "✓ 正确" : `✗ 答案：${st.answer}`}</span>` : ""}
            </div>
          `;
        })
        .join("");
    }

    // 4. 法条/税率槽位填空
    if (q.type === "slot_fill") {
      bodyHtml = q.slots
        .map((sl, idx) => {
          const ok = gr?.perSlot?.[idx];
          return `
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
              <label style="flex:1;min-width:240px;font-weight:500;">${sl.prompt}</label>
              <input type="text" class="calc-input" style="width:150px;" data-sf-idx="${idx}" value="${ans[idx]}" placeholder="填写税率/期限" ${isGraded ? "disabled" : ""} />
              ${isGraded ? `<span class="tag ${ok ? "tag-mastered" : "tag-weak"}">${ok ? "✓ 正确" : `✗ 答案：${sl.answer}`}</span>` : ""}
            </div>
          `;
        })
        .join("");
    }

    // 5. 综合/主观题 Rubric 自检
    if (q.type === "subjective") {
      const checkedSet = new Set(ans.checked || []);
      const showRubric = ans.revealed || isGraded;
      bodyHtml = `
        <textarea id="subjTextarea" rows="5" style="width:100%;padding:10px;border:1px solid var(--border-strong);border-radius:8px;background:var(--bg-elevated);" placeholder="在此输入你的分问解答要点（完成后点击下方展开解析与采分点自检）..." ${isGraded ? "disabled" : ""}>${ans.text || ""}</textarea>
        <div style="margin-top:10px;">
          ${!showRubric ? `<button class="btn btn-primary btn-sm" id="btnRevealRubric">📖 展开参考解析 & 采分点自检 (满分${q.total_score}分)</button>` : ""}
        </div>
        ${showRubric ? `
          <div style="margin-top:12px;padding:12px;background:var(--bg-elevated);border-radius:8px;border:1px solid var(--border-subtle);">
            <div style="font-weight:700;margin-bottom:6px;">参考答案：</div>
            <div style="white-space:pre-line;font-size:13px;color:var(--text-secondary);margin-bottom:12px;">${q.reference_answer}</div>
            <div style="font-weight:700;margin-bottom:6px;">请勾选你已命中的采分点（交卷时未勾选项将自动写入错题本）：</div>
            ${q.rubric
              .map(
                (r) => `
              <label style="display:flex;align-items:flex-start;gap:8px;margin-bottom:6px;cursor:pointer;">
                <input type="checkbox" data-rubric-id="${r.id}" ${checkedSet.has(r.id) ? "checked" : ""} ${isGraded ? "disabled" : ""} />
                <span><strong>[${r.points}分]</strong> ${r.text}</span>
              </label>`
              )
              .join("")}
          </div>` : ""}
      `;
    }

    const totalGot = Object.values(gradeResults).reduce((a, b) => a + b.score, 0);
    const totalMax = Object.values(gradeResults).reduce((a, b) => a + b.maxScore, 0);

    root.innerHTML = `
      <div class="page-wrap">
        <div class="exam-toolbar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <strong>🖥️ CPA 三合一机考仿真引擎</strong>
            <select id="examScopeSelect" class="calc-input" style="font-size:12.5px;max-width:340px;">
              ${renderScopeOptions()}
            </select>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="exam-timer" id="examTimer">⏱ ${m}:${s}</span>
            ${!submitted
              ? `<button class="btn btn-primary" id="btnSubmitExam">📤 整卷交卷判分</button>`
              : `<button class="btn" id="btnResetExam">↺ 重新组卷</button>`}
          </div>
        </div>

        ${submitted ? `
          <div class="card" style="border-left:4px solid var(--brand);">
            <div style="font-size:16px;font-weight:800;">📊 机考交卷成绩单：${totalGot.toFixed(1)} / ${totalMax.toFixed(1)} 分（得分率 ${totalMax ? ((totalGot / totalMax) * 100).toFixed(1) : 0}%）</div>
            <div style="font-size:12.5px;color:var(--text-muted);margin-top:4px;">✅ 答对的考点已自动标为「已掌握」翻篇；❌ 答错题目及未命中采分点已自动写入「SM-2 错题本」并标为「薄弱」。</div>
          </div>` : ""}

        <div class="q-nav-grid">
          ${currentList
            .map((item, idx) => {
              const isCur = idx === curIdx;
              const isFlag = flaggedSet.has(item.id);
              const g = gradeResults[item.id];
              const u = userAnswers[item.id];
              const hasAns =
                (typeof u === "string" && u.length > 0) ||
                (Array.isArray(u) && u.length > 0 && (typeof u[0] === "string" ? u.some(Boolean) : true));
              let cls = isCur ? "current" : "";
              if (!isCur && g) cls = g.correct ? "graded-ok" : "graded-err";
              else if (!isCur && hasAns) cls = "answered";
              return `<button class="q-nav-btn ${cls} ${isFlag ? "flagged" : ""}" data-qidx="${idx}">${idx + 1}</button>`;
            })
            .join("")}
        </div>

        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              <span class="tag tag-policy">第 ${curIdx + 1} / ${currentList.length} 题</span>
              <span class="tag tag-freq">${QTYPE_LABELS[q.type] || q.type}</span>
              <span class="tag tag-stars">${q.policy_tag}</span>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm" id="btnFlagQ">${flaggedSet.has(q.id) ? "🚩 已标疑" : "⚑ 标疑"}</button>
              <button class="btn btn-sm" id="btnPeekNode">🔍 速览对应考点</button>
            </div>
          </div>

          <div style="font-size:15px;font-weight:600;margin-bottom:14px;line-height:1.65;">${q.stem}</div>

          ${bodyHtml}

          ${isGraded && gr ? `
            <div style="margin-top:16px;padding:12px 14px;border-radius:8px;background:${gr.correct ? "var(--accent-green-bg)" : "var(--accent-red-bg)"};">
              <div style="font-weight:700;margin-bottom:4px;">${gr.correct ? "✅" : "❌"} ${gr.detail}</div>
              <div style="font-size:13px;color:var(--text-primary);"><strong>名师解析：</strong>${q.explanation}</div>
            </div>
            ${!gr.correct ? renderPrereqDiagnosis(q.nodeId) : ""}
          ` : ""}
          ${(isGraded && gr) || hasSavedAiExplanation(q) ? `<div id="examAiExplainMount"></div>` : ""}

          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:18px;padding-top:12px;border-top:1px solid var(--border-subtle);">
            <button class="btn" id="btnPrevQ" ${curIdx === 0 ? "disabled" : ""}>← 上一题</button>
            <div style="display:flex;gap:8px;">
              ${!isGraded ? `<button class="btn btn-primary" id="btnGradeCurrent" style="background:#059669;border-color:#059669;">✓ 本题即时判分</button>` : ""}
              <button class="btn btn-primary" id="btnNextQ" ${curIdx === currentList.length - 1 ? "disabled" : ""}>下一题 →</button>
            </div>
          </div>
        </div>
      </div>
    `;

    // 绑定事件
    root.querySelector("#examScopeSelect")?.addEventListener("change", (e) => {
      filterScope = e.target.value;
      currentList = getFilteredQuestions(filterScope);
      curIdx = 0;
      submitted = false;
      Object.keys(gradeResults).forEach((k) => delete gradeResults[k]);
      render();
    });

    root.querySelectorAll("[data-qidx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        curIdx = Number(btn.dataset.qidx);
        render();
      });
    });

    root.querySelector("#btnFlagQ")?.addEventListener("click", () => {
      if (flaggedSet.has(q.id)) flaggedSet.delete(q.id);
      else flaggedSet.add(q.id);
      render();
    });

    root.querySelector("#btnPeekNode")?.addEventListener("click", () => ctx.openDrawer(q.nodeId));
    root.querySelector("#btnPrevQ")?.addEventListener("click", () => { if (curIdx > 0) { curIdx--; render(); } });
    root.querySelector("#btnNextQ")?.addEventListener("click", () => { if (curIdx < currentList.length - 1) { curIdx++; render(); } });

    root.querySelector("#btnGradeCurrent")?.addEventListener("click", () => {
      gradeResults[q.id] = gradeQuestion(q);
      render();
    });

    root.querySelector("#btnSubmitExam")?.addEventListener("click", () => {
      submitted = true;
      for (const item of currentList) {
        if (!gradeResults[item.id]) {
          gradeResults[item.id] = gradeQuestion(item);
        }
      }
      render();
    });

    root.querySelector("#btnResetExam")?.addEventListener("click", () => {
      submitted = false;
      secondsLeft = 30 * 60;
      Object.keys(userAnswers).forEach((k) => delete userAnswers[k]);
      Object.keys(gradeResults).forEach((k) => delete gradeResults[k]);
      currentList = getFilteredQuestions(filterScope);
      curIdx = 0;
      render();
    });

    // 选项点击
    if (!isGraded && (q.type === "single_choice" || q.type === "multi_choice")) {
      root.querySelectorAll(".option-row").forEach((row) => {
        row.addEventListener("click", () => {
          const key = row.dataset.opt;
          if (q.type === "single_choice") {
            userAnswers[q.id] = key;
          } else {
            const arr = userAnswers[q.id];
            const i = arr.indexOf(key);
            if (i >= 0) arr.splice(i, 1);
            else arr.push(key);
          }
          render();
        });
      });
    }

    // 分录编辑
    if (!isGraded && q.type === "entry_fill") {
      root.querySelectorAll("[data-ef-dir]").forEach((el) => {
        el.addEventListener("change", () => { userAnswers[q.id][Number(el.dataset.efDir)].dir = el.value; render(); });
      });
      root.querySelectorAll("[data-ef-acc]").forEach((el) => {
        el.addEventListener("change", () => { userAnswers[q.id][Number(el.dataset.efAcc)].account = el.value; });
      });
      root.querySelectorAll("[data-ef-amt]").forEach((el) => {
        el.addEventListener("input", () => {
          userAnswers[q.id][Number(el.dataset.efAmt)].amount = el.value;
          const dr = userAnswers[q.id].filter((l) => l.dir === "Dr").reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
          const cr = userAnswers[q.id].filter((l) => l.dir === "Cr").reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
          const bal = dr > 0 && Math.abs(dr - cr) <= 0.01;
          const bar = root.querySelector(".balance-bar");
          if (bar) {
            bar.className = `balance-bar ${bal ? "ok" : "err"}`;
            bar.innerHTML = `<span>借方合计：${dr.toFixed(2)} | 贷方合计：${cr.toFixed(2)}</span><span>${bal ? "✅ 借贷平衡" : `⚠️ 差额 ${Math.abs(dr - cr).toFixed(2)}`}</span>`;
          }
        });
      });
      root.querySelectorAll("[data-ef-del]").forEach((el) => {
        el.addEventListener("click", () => {
          if (userAnswers[q.id].length > 2) {
            userAnswers[q.id].splice(Number(el.dataset.efDel), 1);
            render();
          }
        });
      });
      root.querySelector("#btnAddEntryRow")?.addEventListener("click", () => {
        userAnswers[q.id].push({ dir: "Cr", account: q.account_pool[0] || "", amount: "" });
        render();
      });
    }

    // 分步计算与槽位输入
    root.querySelectorAll("[data-sc-idx]").forEach((el) => {
      el.addEventListener("input", () => { userAnswers[q.id][Number(el.dataset.scIdx)] = el.value; });
    });
    root.querySelectorAll("[data-sf-idx]").forEach((el) => {
      el.addEventListener("input", () => { userAnswers[q.id][Number(el.dataset.sfIdx)] = el.value; });
    });

    // 主观题
    root.querySelector("#subjTextarea")?.addEventListener("input", (e) => {
      userAnswers[q.id].text = e.target.value;
    });
    root.querySelector("#btnRevealRubric")?.addEventListener("click", () => {
      userAnswers[q.id].revealed = true;
      render();
    });
    root.querySelectorAll("[data-rubric-id]").forEach((el) => {
      el.addEventListener("change", () => {
        const rid = el.dataset.rubricId;
        const arr = userAnswers[q.id].checked;
        if (el.checked && !arr.includes(rid)) arr.push(rid);
        if (!el.checked) {
          const i = arr.indexOf(rid);
          if (i >= 0) arr.splice(i, 1);
        }
      });
    });

    // 前置诊断抽屉按钮
    root.querySelectorAll("[data-diag-drawer]").forEach((btn) => {
      btn.addEventListener("click", () => ctx.openDrawer(btn.dataset.diagDrawer));
    });

    // 挂载 Antigravity AI 深度解析组件（判分后或已有历史保存解析时常驻显示）
    if ((isGraded && gr) || hasSavedAiExplanation(q)) {
      mountAiExplainer(root.querySelector("#examAiExplainMount"), {
        q,
        nodeTitle: q.nodeTitle,
        subject: q.subject,
        chapter: q.chapter,
        userAnswer: ans,
        gradeResult: gr,
        preGraded: !(isGraded && gr),
      });
    }
  }

  startTimer();
  render();

  return () => {
    if (timerHandle) clearInterval(timerHandle);
  };
}
