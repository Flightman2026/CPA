import { recordAttempt, upsertWrongQuestion, setMastery, getMastery, getCustomQuestions, addCustomQuestion } from "../store.js";
import { mountAiExplainer, hasSavedAiExplanation, generateVariantQuestion } from "./ai_explainer.js";

const QTYPE_LABELS = {
  single_choice: "单选题",
  multi_choice: "严苛多选题（全对过关）",
  entry_fill: "会计分录填空（借贷平衡）",
  step_calc: "分步计算填空",
  slot_fill: "法条/税率槽位填空",
  subjective: "主观/综合题（采分点自检）",
};

function normalizeStr(s) {
  return String(s ?? "")
    .trim()
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * 在知识点精讲页底部内嵌「通关考题」即时自测组件：
 * - 答对 -> 自动标记 mastered（已掌握）并给出「下一未掌握考点」快捷翻篇按钮；
 * - 答错 -> 自动标记 weak（薄弱）并记入 SM-2 错题本，展示解析与干扰项错因；
 * - 支持「🎲 AI 再出一道变形题」：通过本机 agy 桥接现场出同源变形题，自动判分并双写持久化。
 */
export function renderCheckpointQuiz(container, node, { onStatusChange, onNextUnmastered } = {}) {
  const questions = [];
  const seenIds = new Set();
  for (const item of [...(node.questions || []), ...getCustomQuestions(node.id)]) {
    if (!item || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    questions.push(item);
  }
  if (!questions.length) {
    container.innerHTML = `<div style="color:var(--text-muted);font-size:13px;">本考点暂未配置通关考题。</div>`;
    return;
  }

  let qIdx = 0;
  let generating = false;
  let genNotice = "";
  let genError = "";
  const userAnswers = {};
  const results = {};

  function initAnswer(q) {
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

  function gradeOne(q) {
    initAnswer(q);
    const ans = userAnswers[q.id];

    if (q.type === "single_choice") {
      const ok = ans === q.answer;
      recordAttempt("choice", ok);
      if (!ok) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: "准则/法条记混",
        });
      }
      return { correct: ok, detail: ok ? "回答正确！" : `回答错误，标准答案为 ${q.answer}` };
    }

    if (q.type === "multi_choice") {
      const uSet = [...new Set(ans)].sort().join(",");
      const cSet = [...new Set(q.answer)].sort().join(",");
      const ok = uSet === cSet;
      recordAttempt("choice", ok);
      if (!ok) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: "审题漏条件",
        });
      }
      return {
        correct: ok,
        detail: ok ? "多选全对过关！" : `CPA多选严苛判分：少选/错选均不过关（标准答案：${q.answer.join("、")}）`,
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
      if (!ok) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: balanced ? "准则/法条记混" : "计算失误",
        });
      }
      return {
        correct: ok,
        detail: ok ? "借贷平衡且科目金额完全准确！" : balanced ? "借贷平衡，但科目或金额与标准分录不一致" : `借贷不平衡（借=${dr}，贷=${cr}）`,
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
      if (!allOk) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: "计算失误",
        });
      }
      return { correct: allOk, perStep, detail: `逐空判分：命中 ${hit} / ${q.steps.length} 空` };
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
      if (!allOk) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: "税率/公式记错",
        });
      }
      return { correct: allOk, perSlot, detail: `法条/税率槽位命中 ${hit} / ${q.slots.length} 空` };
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
      if (!full) {
        upsertWrongQuestion({
          qid: q.id, nodeId: node.id, subject: node.subject, chapter: node.chapter,
          qtype: q.type, stem: q.stem, errorTag: "准则/法条记混", missedRubrics,
        });
      }
      return {
        correct: full,
        detail: `采分点自检：${score} / ${q.total_score} 分${full ? "（全部命中！）" : `（${missedRubrics.length} 条未命中已入错题本）`}`,
      };
    }

    return { correct: false, detail: "" };
  }

  function draw() {
    const q = questions[qIdx];
    initAnswer(q);
    const ans = userAnswers[q.id];
    const gr = results[q.id];
    const graded = Boolean(gr);

    const countBadge = container.closest("#checkpointCard")?.querySelector(".tag-mastered");
    if (countBadge) countBadge.textContent = `${questions.length} 道通关题`;

    let bodyHtml = "";

    if (q.type === "single_choice" || q.type === "multi_choice") {
      const isMulti = q.type === "multi_choice";
      const ansSet = new Set(isMulti ? q.answer : [q.answer]);
      bodyHtml = q.options
        .map((opt) => {
          const picked = isMulti ? ans.includes(opt.key) : ans === opt.key;
          let cls = picked ? "selected" : "";
          if (graded) {
            if (ansSet.has(opt.key)) cls = "correct";
            else if (picked) cls = "wrong";
          }
          return `
            <div class="option-row ${cls}" data-cp-opt="${opt.key}">
              <input type="${isMulti ? "checkbox" : "radio"}" ${picked ? "checked" : ""} ${graded ? "disabled" : ""} style="margin-top:3px;" />
              <div style="flex:1;">
                <div><strong>${opt.key}.</strong> ${opt.text}</div>
                ${graded && opt.error_reason ? `<div style="font-size:12px;color:var(--accent-red);margin-top:4px;">❌ 干扰项错因：${opt.error_reason}</div>` : ""}
              </div>
            </div>`;
        })
        .join("");
    }

    if (q.type === "entry_fill") {
      const dr = ans.filter((l) => l.dir === "Dr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
      const cr = ans.filter((l) => l.dir === "Cr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
      const bal = dr > 0 && Math.abs(dr - cr) <= 0.01;
      bodyHtml = `
        <div>
          ${ans
            .map(
              (row, i) => `
            <div class="entry-editor-row">
              <select data-cp-dir="${i}" ${graded ? "disabled" : ""}>
                <option value="Dr" ${row.dir === "Dr" ? "selected" : ""}>借 (Dr)</option>
                <option value="Cr" ${row.dir === "Cr" ? "selected" : ""}>贷 (Cr)</option>
              </select>
              <select data-cp-acc="${i}" ${graded ? "disabled" : ""}>
                ${q.account_pool.map((acc) => `<option value="${acc}" ${row.account === acc ? "selected" : ""}>${acc}</option>`).join("")}
              </select>
              <input type="number" step="0.01" placeholder="金额" value="${row.amount}" data-cp-amt="${i}" ${graded ? "disabled" : ""} />
              <button class="btn btn-sm" data-cp-del="${i}" ${graded ? "disabled" : ""}>✕</button>
            </div>`
            )
            .join("")}
        </div>
        ${!graded ? `<button class="btn btn-sm" id="cpAddEntryRow">+ 添加分录行</button>` : ""}
        <div class="balance-bar ${bal ? "ok" : "err"}" id="cpBalanceBar">
          <span>借方合计：${dr.toFixed(2)} | 贷方合计：${cr.toFixed(2)}</span>
          <span>${bal ? "✅ 借贷平衡" : `⚠️ 差额 ${Math.abs(dr - cr).toFixed(2)}`}</span>
        </div>
        ${graded ? `
          <div style="margin-top:10px;padding:10px;background:var(--bg-elevated);border-radius:8px;">
            <strong>标准分录答案：</strong>
            ${q.answer_lines.map((l) => `<div style="font-family:var(--font-mono);font-size:12.5px;">${l.dir === "Dr" ? "借：" : "　贷："}${l.account}　${l.amount}</div>`).join("")}
          </div>` : ""}
      `;
    }

    if (q.type === "step_calc") {
      bodyHtml = q.steps
        .map((st, idx) => {
          const ok = gr?.perStep?.[idx];
          return `
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap;">
              <label style="flex:1;min-width:220px;font-weight:500;">${st.label}</label>
              <input type="number" step="0.01" class="calc-input" style="width:130px;" data-cp-sc="${idx}" value="${ans[idx]}" placeholder="输入数值" ${graded ? "disabled" : ""} />
              <span style="min-width:34px;color:var(--text-muted);">${st.unit || ""}</span>
              ${graded ? `<span class="tag ${ok ? "tag-mastered" : "tag-weak"}">${ok ? "✓ 正确" : `✗ 答案：${st.answer}`}</span>` : ""}
            </div>`;
        })
        .join("");
    }

    if (q.type === "slot_fill") {
      bodyHtml = q.slots
        .map((sl, idx) => {
          const ok = gr?.perSlot?.[idx];
          return `
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap;">
              <label style="flex:1;min-width:220px;font-weight:500;">${sl.prompt}</label>
              <input type="text" class="calc-input" style="width:140px;" data-cp-sf="${idx}" value="${ans[idx]}" placeholder="填写税率/期限" ${graded ? "disabled" : ""} />
              ${graded ? `<span class="tag ${ok ? "tag-mastered" : "tag-weak"}">${ok ? "✓ 正确" : `✗ 答案：${sl.answer}`}</span>` : ""}
            </div>`;
        })
        .join("");
    }

    if (q.type === "subjective") {
      const checkedSet = new Set(ans.checked || []);
      const showRubric = ans.revealed || graded;
      bodyHtml = `
        <textarea id="cpSubjText" rows="4" style="width:100%;padding:10px;border:1px solid var(--border-strong);border-radius:8px;background:var(--bg-elevated);" placeholder="先在脑中或此处写下核心要点，再点击下方展开采分点自检..." ${graded ? "disabled" : ""}>${ans.text || ""}</textarea>
        ${!showRubric ? `<div style="margin-top:8px;"><button class="btn btn-sm" id="cpRevealRubric">📖 展开参考答案 & 采分点自检</button></div>` : ""}
        ${showRubric ? `
          <div style="margin-top:10px;padding:10px 12px;background:var(--bg-elevated);border-radius:8px;border:1px solid var(--border-subtle);">
            <div style="font-weight:700;margin-bottom:4px;">参考答案：</div>
            <div style="white-space:pre-line;font-size:13px;color:var(--text-secondary);margin-bottom:10px;">${q.reference_answer}</div>
            <div style="font-weight:700;margin-bottom:6px;">勾选已命中的采分点（全中即通关）：</div>
            ${q.rubric
              .map(
                (r) => `
              <label style="display:flex;align-items:flex-start;gap:8px;margin-bottom:5px;cursor:pointer;">
                <input type="checkbox" data-cp-rubric="${r.id}" ${checkedSet.has(r.id) ? "checked" : ""} ${graded ? "disabled" : ""} />
                <span><strong>[${r.points}分]</strong> ${r.text}</span>
              </label>`
              )
              .join("")}
          </div>` : ""}
      `;
    }

    const pagerHtml =
      questions.length > 1
        ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${questions
              .map((item, i) => {
                const st = results[item.id];
                const badge = st ? (st.correct ? " ✓" : " ✗") : "";
                const aiMark = item.ai_generated ? "✨" : "";
                return `<button class="btn btn-sm ${i === qIdx ? "btn-primary" : ""}" data-cp-qidx="${i}">${aiMark}考题 ${i + 1}${badge}</button>`;
              })
              .join("")}
          </div>`
        : "";

    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          <span class="tag tag-freq">${QTYPE_LABELS[q.type] || q.type}</span>
          ${q.ai_generated ? `<span class="tag tag-policy">✨ AI 同源变形题</span>` : ""}
          <span style="font-size:12px;color:var(--text-muted);">答对自动标为「已掌握」并可一键翻篇；答错自动标「薄弱」入错题本</span>
        </div>
        ${pagerHtml}
      </div>

      <div style="font-size:14.5px;font-weight:600;line-height:1.65;margin-bottom:12px;">${q.stem}</div>
      ${bodyHtml}

      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px;">
        ${!graded
          ? `<button class="btn btn-primary" id="cpSubmitBtn">✓ 提交判分（过关即翻篇）</button>`
          : `<button class="btn" id="cpRetryBtn">↺ 重新挑战本题</button>`}
        <button class="btn btn-ai" id="cpGenVariantBtn" ${generating ? "disabled" : ""}>
          ${generating ? "⏳ Antigravity 正在出变形题..." : "🎲 AI 再出一道变形题"}
        </button>
        ${getMastery(node.id) === "mastered" || gr?.correct
          ? `<button class="btn btn-primary" id="cpNextUnmasteredBtn" style="background:#059669;border-color:#059669;">🚀 下一未掌握考点 →</button>`
          : ""}
      </div>

      ${genNotice ? `<div style="margin-top:10px;padding:8px 12px;border-radius:8px;background:var(--accent-green-bg);color:var(--accent-green);font-size:12.5px;">${genNotice}</div>` : ""}
      ${genError ? `<div class="ai-error-box">⚠️ ${genError}</div>` : ""}

      ${graded ? `
        <div style="margin-top:14px;padding:12px 14px;border-radius:8px;background:${gr.correct ? "var(--accent-green-bg)" : "var(--accent-red-bg)"};">
          <div style="font-weight:700;margin-bottom:4px;">${gr.correct ? "🎉 通关成功 · 本考点已自动标为【已掌握】！" : "❌ 未通过 · 已自动标为【薄弱】并写入 SM-2 错题本"} — ${gr.detail}</div>
          <div style="font-size:13px;color:var(--text-primary);"><strong>名师解析：</strong>${q.explanation}</div>
        </div>` : ""}
      ${graded || hasSavedAiExplanation(q) ? `<div id="cpAiExplainMount"></div>` : ""}
    `;

    // 绑定事件
    container.querySelectorAll("[data-cp-qidx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        qIdx = Number(btn.dataset.cpQidx);
        genNotice = "";
        genError = "";
        draw();
      });
    });

    if (!graded && (q.type === "single_choice" || q.type === "multi_choice")) {
      container.querySelectorAll("[data-cp-opt]").forEach((row) => {
        row.addEventListener("click", () => {
          const key = row.dataset.cpOpt;
          if (q.type === "single_choice") {
            userAnswers[q.id] = key;
          } else {
            const arr = userAnswers[q.id];
            const idx = arr.indexOf(key);
            if (idx >= 0) arr.splice(idx, 1);
            else arr.push(key);
          }
          draw();
        });
      });
    }

    if (!graded && q.type === "entry_fill") {
      container.querySelectorAll("[data-cp-dir]").forEach((el) => {
        el.addEventListener("change", () => { userAnswers[q.id][Number(el.dataset.cpDir)].dir = el.value; draw(); });
      });
      container.querySelectorAll("[data-cp-acc]").forEach((el) => {
        el.addEventListener("change", () => { userAnswers[q.id][Number(el.dataset.cpAcc)].account = el.value; });
      });
      container.querySelectorAll("[data-cp-amt]").forEach((el) => {
        el.addEventListener("input", () => {
          userAnswers[q.id][Number(el.dataset.cpAmt)].amount = el.value;
          const dr = userAnswers[q.id].filter((l) => l.dir === "Dr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
          const cr = userAnswers[q.id].filter((l) => l.dir === "Cr").reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
          const bal = dr > 0 && Math.abs(dr - cr) <= 0.01;
          const bar = container.querySelector("#cpBalanceBar");
          if (bar) {
            bar.className = `balance-bar ${bal ? "ok" : "err"}`;
            bar.innerHTML = `<span>借方合计：${dr.toFixed(2)} | 贷方合计：${cr.toFixed(2)}</span><span>${bal ? "✅ 借贷平衡" : `⚠️ 差额 ${Math.abs(dr - cr).toFixed(2)}`}</span>`;
          }
        });
      });
      container.querySelectorAll("[data-cp-del]").forEach((el) => {
        el.addEventListener("click", () => {
          if (userAnswers[q.id].length > 2) {
            userAnswers[q.id].splice(Number(el.dataset.cpDel), 1);
            draw();
          }
        });
      });
      container.querySelector("#cpAddEntryRow")?.addEventListener("click", () => {
        userAnswers[q.id].push({ dir: "Cr", account: q.account_pool[0] || "", amount: "" });
        draw();
      });
    }

    container.querySelectorAll("[data-cp-sc]").forEach((el) => {
      el.addEventListener("input", () => { userAnswers[q.id][Number(el.dataset.cpSc)] = el.value; });
    });
    container.querySelectorAll("[data-cp-sf]").forEach((el) => {
      el.addEventListener("input", () => { userAnswers[q.id][Number(el.dataset.cpSf)] = el.value; });
    });

    container.querySelector("#cpSubjText")?.addEventListener("input", (e) => {
      userAnswers[q.id].text = e.target.value;
    });
    container.querySelector("#cpRevealRubric")?.addEventListener("click", () => {
      userAnswers[q.id].revealed = true;
      draw();
    });
    container.querySelectorAll("[data-cp-rubric]").forEach((el) => {
      el.addEventListener("change", () => {
        const rid = el.dataset.cpRubric;
        const arr = userAnswers[q.id].checked;
        if (el.checked && !arr.includes(rid)) arr.push(rid);
        if (!el.checked) {
          const i = arr.indexOf(rid);
          if (i >= 0) arr.splice(i, 1);
        }
      });
    });

    container.querySelector("#cpSubmitBtn")?.addEventListener("click", () => {
      const res = gradeOne(q);
      results[q.id] = res;
      if (res.correct) {
        setMastery(node.id, "mastered");
      }
      if (onStatusChange) onStatusChange(res.correct ? "mastered" : "weak");
      draw();
    });

    container.querySelector("#cpRetryBtn")?.addEventListener("click", () => {
      delete results[q.id];
      delete userAnswers[q.id];
      draw();
    });

    container.querySelector("#cpNextUnmasteredBtn")?.addEventListener("click", () => {
      if (onNextUnmastered) onNextUnmastered();
    });

    container.querySelector("#cpGenVariantBtn")?.addEventListener("click", async () => {
      if (generating) return;
      generating = true;
      genNotice = "";
      genError = "";
      draw();
      try {
        const data = await generateVariantQuestion({ node, existingQuestions: questions });
        const newQ = data.question;
        questions.push(newQ);
        if (!node.questions) node.questions = [];
        if (!node.questions.some((x) => x.id === newQ.id)) node.questions.push(newQ);
        addCustomQuestion(node.id, newQ);
        qIdx = questions.length - 1;
        const sec = data.elapsed_ms ? `（${(data.elapsed_ms / 1000).toFixed(1)}s）` : "";
        genNotice = data.saved_to_kb
          ? `✨ 已生成第 ${questions.length} 道同源变形题${sec}，并自动永久写入浏览器与本地题库 JSON！`
          : `✨ 已生成第 ${questions.length} 道同源变形题${sec}，并已保存到本地浏览器！`;
      } catch (err) {
        const msg = String(err?.message || err || "");
        genError = msg.includes("fetch") || msg.includes("Network")
          ? "未检测到本机 Antigravity 桥接服务（端口 18788）。请先启动 scripts/agy_bridge.py。"
          : msg;
      } finally {
        generating = false;
        draw();
      }
    });

    if (graded || hasSavedAiExplanation(q)) {
      mountAiExplainer(container.querySelector("#cpAiExplainMount"), {
        q,
        nodeTitle: node.title,
        subject: node.subject,
        chapter: node.chapter,
        userAnswer: ans,
        gradeResult: gr,
        preGraded: !graded,
      });
    }
  }

  draw();
}
