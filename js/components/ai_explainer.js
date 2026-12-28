/**
 * Antigravity CLI (agy) AI 深度解析与追问组件
 * - 网站保持 100% 纯静态：仅在用户主动点击按钮时请求本机回环桥接端口 8788
 * - 自动缓存解析结果到 localStorage，同题秒开
 * - 未启动本机桥接或在手机/离线访问时，优雅降级为「一键复制完整提问词」
 */

const BRIDGE_HOST = "127.0.0.1";
const BRIDGE_PORT = 18788;
const BRIDGE_BASE = ["http", "://", BRIDGE_HOST, ":", BRIDGE_PORT].join("");
const CACHE_KEY = "cpa_ai_explain_cache_v1";

function loadCache() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveCache(map) {
  try {
    const keys = Object.keys(map);
    if (keys.length > 200) {
      keys.slice(0, keys.length - 200).forEach((k) => delete map[k]);
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota error
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 轻量安全 Markdown 转 HTML（支持标题、加粗、行内代码、列表、换行） */
function renderMarkdownLite(md) {
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inList = false;

  function inlineFmt(s) {
    return escapeHtml(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  for (const raw of lines) {
    const line = raw.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(`<div class="ai-md-h">${inlineFmt(hMatch[2])}</div>`);
      continue;
    }

    const liMatch = trimmed.match(/^[-*•]\s+(.+)$/) || trimmed.match(/^\d+\.\s+(.+)$/);
    if (liMatch) {
      if (!inList) {
        out.push('<ul class="ai-md-list">');
        inList = true;
      }
      out.push(`<li>${inlineFmt(liMatch[1])}</li>`);
      continue;
    }

    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    out.push(`<p class="ai-md-p">${inlineFmt(trimmed)}</p>`);
  }

  if (inList) out.push("</ul>");
  return out.join("");
}

function formatUserAnswer(q, userAnswer) {
  if (userAnswer == null || userAnswer === "") return "（未作答）";
  if (q.type === "single_choice") return String(userAnswer);
  if (q.type === "multi_choice") return Array.isArray(userAnswer) && userAnswer.length ? userAnswer.join("、") : "（未选）";
  if (q.type === "entry_fill" && Array.isArray(userAnswer)) {
    return userAnswer
      .filter((l) => l.account || l.amount)
      .map((l) => `${l.dir === "Dr" ? "借" : "贷"}：${l.account} ${l.amount}`)
      .join("；") || "（未填）";
  }
  if ((q.type === "step_calc" || q.type === "slot_fill") && Array.isArray(userAnswer)) {
    return userAnswer.map((v, i) => `第${i + 1}空=${v || "空"}`).join("；");
  }
  if (q.type === "subjective") {
    return userAnswer.text ? String(userAnswer.text) : "（自检模式）";
  }
  return String(userAnswer);
}

function formatStandardAnswer(q) {
  if (q.type === "single_choice") return String(q.answer);
  if (q.type === "multi_choice") return (q.answer || []).join("、");
  if (q.type === "entry_fill") {
    return (q.answer_lines || [])
      .map((l) => `${l.dir === "Dr" ? "借" : "贷"}：${l.account} ${l.amount}`)
      .join("\n");
  }
  if (q.type === "step_calc") {
    return (q.steps || []).map((s, i) => `${i + 1}. ${s.label}：${s.answer}${s.unit || ""}`).join("\n");
  }
  if (q.type === "slot_fill") {
    return (q.slots || []).map((s, i) => `${i + 1}. ${s.prompt}：${s.answer}`).join("\n");
  }
  if (q.type === "subjective") {
    return q.reference_answer || "";
  }
  return "";
}

export function buildExplainPrompt({ q, nodeTitle, subject, chapter, userAnswer, gradeResult, followUp }) {
  const parts = [
    "你是一位精通中国注册会计师（CPA）专业阶段命题规律的金牌讲师。请用清晰、直击要害的中文深度解析下面这道题。",
    "",
    `【考点归属】${subject || ""} / ${chapter || ""} / ${nodeTitle || ""}`,
    `【题型】${q.type}`,
    `【题干】${q.stem}`,
  ];

  if (Array.isArray(q.options) && q.options.length) {
    parts.push("【选项】");
    for (const o of q.options) {
      parts.push(`${o.key}. ${o.text}`);
    }
  }

  parts.push(`【考生作答】${formatUserAnswer(q, userAnswer)}`);
  if (gradeResult) {
    parts.push(`【判分结果】${gradeResult.correct ? "答对" : "答错"}（${gradeResult.detail || ""}）`);
  }
  parts.push(`【标准答案】\n${formatStandardAnswer(q)}`);
  if (q.explanation) {
    parts.push(`【原简版解析】${q.explanation}`);
  }

  if (followUp && followUp.trim()) {
    parts.push("", `【考生具体追问】${followUp.trim()}`, "请优先、透彻地回答考生的追问，再补充必要的准则依据或分录/计算推演。");
  } else {
    parts.push(
      "",
      "请按以下 3 个模块输出（总字数控制在 350–650 字，拒绝废话，直接给干货）：",
      "### 1. 🎯 题眼定位",
      "一句话点破本题考的是哪条具体准则/税法条款，以及出题人埋的坑在哪。",
      "### 2. 🔍 逐项排错与完整推演",
      "如果是选择题，逐个拆解每个选项为什么对/为什么错；如果是分录题或计算题，给出完整数字推导过程和借贷逻辑。",
      "### 3. ⚠️ 避坑口诀与易混对比",
      "用 1–2 句高频避坑口诀，对比最容易混淆的相邻知识点，确保下次不再踩坑。"
    );
  }

  return parts.join("\n");
}

export function mountAiExplainer(container, { q, nodeTitle, subject, chapter, userAnswer, gradeResult }) {
  if (!container || !q) return;

  const cache = loadCache();
  let state = {
    loading: false,
    answer: cache[q.id]?.answer || "",
    meta: cache[q.id]?.meta || "",
    error: "",
    offlineHint: false,
    copied: false,
    followUpText: "",
  };

  async function requestExplain(followUp = "") {
    state.loading = true;
    state.error = "";
    state.offlineHint = false;
    draw();

    const prompt = buildExplainPrompt({ q, nodeTitle, subject, chapter, userAnswer, gradeResult, followUp });

    try {
      const resp = await fetch(`${BRIDGE_BASE}/api/explain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, question_id: q.id, follow_up: followUp }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        state.loading = false;
        state.error = data.error || `桥接服务返回 HTTP ${resp.status}`;
        draw();
        return;
      }

      const sec = data.elapsed_ms ? `${(data.elapsed_ms / 1000).toFixed(1)}s` : "";
      const metaText = `${data.cli || "agy"}${data.model && data.model !== "default" ? ` (${data.model})` : ""}${sec ? ` · ${sec}` : ""}`;

      if (followUp.trim() && state.answer) {
        state.answer = `${state.answer}\n\n### 💬 追问：${followUp.trim()}\n${data.answer}`;
      } else {
        state.answer = data.answer;
      }
      state.meta = metaText;
      state.loading = false;
      state.followUpText = "";

      const latest = loadCache();
      latest[q.id] = { answer: state.answer, meta: state.meta, ts: Date.now() };
      saveCache(latest);
      draw();
    } catch {
      state.loading = false;
      state.offlineHint = true;
      draw();
    }
  }

  function copyPrompt() {
    const prompt = buildExplainPrompt({
      q,
      nodeTitle,
      subject,
      chapter,
      userAnswer,
      gradeResult,
      followUp: state.followUpText,
    });
    navigator.clipboard?.writeText(prompt).then(() => {
      state.copied = true;
      draw();
      setTimeout(() => {
        state.copied = false;
        draw();
      }, 2000);
    });
  }

  function draw() {
    container.innerHTML = `
      <div class="ai-explain-box">
        <div class="ai-explain-toolbar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-ai" id="btnAiExplain" ${state.loading ? "disabled" : ""}>
              ${state.loading ? "⏳ Antigravity 解析中..." : state.answer ? "🔄 重新生成 AI 深度解析" : "🤖 Antigravity AI 深度解析"}
            </button>
            <button class="btn btn-sm" id="btnCopyAiPrompt">
              ${state.copied ? "✓ 已复制提问词" : "📋 复制提问词"}
            </button>
            ${state.meta ? `<span class="ai-meta-badge">⚡ ${escapeHtml(state.meta)}</span>` : ""}
          </div>
          ${state.answer ? `<button class="btn btn-sm" id="btnClearAiCache" title="清除本题缓存">清空</button>` : ""}
        </div>

        <div class="ai-followup-row">
          <input type="text" id="aiFollowUpInput" class="calc-input" style="flex:1;font-size:12.5px;" placeholder="有卡壳点？直接追问 agy（如：为什么B选项不对？这笔分录金额怎么算的？）" value="${escapeHtml(state.followUpText)}" ${state.loading ? "disabled" : ""} />
          <button class="btn btn-sm btn-primary" id="btnAiFollowUp" ${state.loading ? "disabled" : ""}>追问</button>
        </div>

        ${state.offlineHint ? `
          <div class="ai-hint-box">
            <strong>🔌 未检测到本机 Antigravity 桥接服务（端口 ${BRIDGE_PORT}）</strong>
            <div style="margin-top:4px;">
              • 在 Mac 上双击项目里的 <code>scripts/启动AI解析桥接.command</code>（或终端运行 <code>python3 scripts/agy_bridge.py</code>）即可让线上网页直连本机 <code>agy</code>。<br/>
              • 若当前在手机或离线环境，可直接点上方 <strong>📋 复制提问词</strong> 粘贴到任意 AI 对话框。
            </div>
          </div>` : ""}

        ${state.error ? `
          <div class="ai-error-box">⚠️ ${escapeHtml(state.error)}</div>` : ""}

        ${state.answer ? `
          <div class="ai-explain-output">
            ${renderMarkdownLite(state.answer)}
          </div>` : ""}
      </div>
    `;

    container.querySelector("#btnAiExplain")?.addEventListener("click", () => {
      requestExplain("");
    });

    container.querySelector("#btnCopyAiPrompt")?.addEventListener("click", () => {
      copyPrompt();
    });

    container.querySelector("#btnClearAiCache")?.addEventListener("click", () => {
      const latest = loadCache();
      delete latest[q.id];
      saveCache(latest);
      state.answer = "";
      state.meta = "";
      draw();
    });

    const inputEl = container.querySelector("#aiFollowUpInput");
    inputEl?.addEventListener("input", (e) => {
      state.followUpText = e.target.value;
    });
    inputEl?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && state.followUpText.trim() && !state.loading) {
        requestExplain(state.followUpText);
      }
    });

    container.querySelector("#btnAiFollowUp")?.addEventListener("click", () => {
      if (state.followUpText.trim()) {
        requestExplain(state.followUpText);
      } else {
        requestExplain("");
      }
    });
  }

  draw();
}
