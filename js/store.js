import { createInitialSM2State, reviewSM2, isDueToday, todayISO } from "./sm2.js";

const STORAGE_KEY = "cpa_knowledge_forest_v1";

export const ERROR_TAGS = [
  "准则/法条记混",
  "税率/公式记错",
  "计算失误",
  "审题漏条件",
];

function defaultState() {
  return {
    theme: "light",
    mastery: {},       // { [nodeId]: 'unlearned' | 'weak' | 'mastered' }
    wrongBook: {},     // { [questionId]: { qid, nodeId, subject, chapter, qtype, stem, errorTag, missedRubrics, sm2, wrongCount, updatedAt } }
    aiExplanations: {}, // { [questionId]: { answer, meta, syncedToKb, updatedAt } }
    customQuestions: {}, // { [nodeId]: [questionObj, ...] }
    attempts: {
      choice: { total: 0, correct: 0 },
      fill: { total: 0, correct: 0 },
      subjective: { total: 0, scoreSum: 0, maxSum: 0 },
    },
    checkins: [],      // ['2026-12-28', ...]
    recentNodeId: "acc_ch07_01",
  };
}

let state = loadState();
const listeners = new Set();

function loadState() {
  let base = defaultState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      base = {
        ...base,
        ...parsed,
        aiExplanations: { ...(parsed.aiExplanations || {}) },
        customQuestions: { ...(parsed.customQuestions || {}) },
        attempts: {
          ...base.attempts,
          ...(parsed.attempts || {}),
        },
      };
    }
    // 兼容迁移旧版 cpa_ai_explain_cache_v1，确保之前生成的解析不丢失
    const legacyRaw = localStorage.getItem("cpa_ai_explain_cache_v1");
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      if (legacy && typeof legacy === "object") {
        for (const [qid, item] of Object.entries(legacy)) {
          if (item && item.answer && !base.aiExplanations[qid]) {
            base.aiExplanations[qid] = {
              answer: item.answer,
              meta: item.meta || "",
              syncedToKb: false,
              updatedAt: item.ts ? new Date(item.ts).toISOString() : new Date().toISOString(),
            };
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return base;
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn("localStorage 保存失败:", e);
  }
  listeners.forEach((fn) => fn(state));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getState() {
  return state;
}

export function setTheme(theme) {
  state.theme = theme;
  saveState();
}

export function getMastery(nodeId) {
  return state.mastery[nodeId] || "unlearned";
}

export function setMastery(nodeId, status) {
  state.mastery[nodeId] = status;
  recordCheckin();
  saveState();
}

export function setRecentNode(nodeId) {
  state.recentNodeId = nodeId;
  saveState();
}

export function recordCheckin() {
  const t = todayISO();
  if (!state.checkins.includes(t)) {
    state.checkins.push(t);
  }
}

export function recordAttempt(category, isCorrect, score = 0, maxScore = 0) {
  recordCheckin();
  if (category === "subjective") {
    state.attempts.subjective.total += 1;
    state.attempts.subjective.scoreSum += score;
    state.attempts.subjective.maxSum += maxScore;
  } else if (state.attempts[category]) {
    state.attempts[category].total += 1;
    if (isCorrect) state.attempts[category].correct += 1;
  }
  saveState();
}

export function upsertWrongQuestion({ qid, nodeId, subject, chapter, qtype, stem, errorTag = "准则/法条记混", missedRubrics = [] }) {
  const existing = state.wrongBook[qid];
  state.wrongBook[qid] = {
    qid,
    nodeId,
    subject,
    chapter,
    qtype,
    stem,
    errorTag: existing ? existing.errorTag : errorTag,
    missedRubrics,
    wrongCount: (existing?.wrongCount || 0) + 1,
    sm2: createInitialSM2State(),
    updatedAt: new Date().toISOString(),
  };
  if (getMastery(nodeId) !== "weak") {
    state.mastery[nodeId] = "weak";
  }
  recordCheckin();
  saveState();
}

export function updateWrongErrorTag(qid, errorTag) {
  if (!state.wrongBook[qid]) return;
  state.wrongBook[qid].errorTag = errorTag;
  saveState();
}

export function gradeWrongReview(qid, quality) {
  const item = state.wrongBook[qid];
  if (!item) return;
  item.sm2 = reviewSM2(item.sm2, quality);
  item.updatedAt = new Date().toISOString();
  recordCheckin();
  saveState();
}

export function removeWrongQuestion(qid) {
  delete state.wrongBook[qid];
  saveState();
}

export function getDueWrongList() {
  return Object.values(state.wrongBook).filter((item) => isDueToday(item.sm2));
}

export function getAllWrongList() {
  return Object.values(state.wrongBook).sort((a, b) =>
    (a.sm2?.next_review || "").localeCompare(b.sm2?.next_review || "")
  );
}

export function getAiExplanation(qid) {
  return state.aiExplanations?.[qid] || null;
}

export function saveAiExplanation(qid, { answer, meta = "", syncedToKb = false }) {
  if (!state.aiExplanations) state.aiExplanations = {};
  state.aiExplanations[qid] = {
    answer,
    meta,
    syncedToKb,
    updatedAt: new Date().toISOString(),
  };
  saveState();
}

export function deleteAiExplanation(qid) {
  if (state.aiExplanations && state.aiExplanations[qid]) {
    delete state.aiExplanations[qid];
    saveState();
  }
}

export function getCustomQuestions(nodeId) {
  return state.customQuestions?.[nodeId] || [];
}

export function addCustomQuestion(nodeId, question) {
  if (!nodeId || !question || !question.id) return;
  if (!state.customQuestions) state.customQuestions = {};
  const list = state.customQuestions[nodeId] || [];
  if (!list.some((item) => item.id === question.id)) {
    list.push(question);
    state.customQuestions[nodeId] = list;
    saveState();
  }
}

export function exportBackupJSON() {
  return JSON.stringify(
    {
      exported_at: new Date().toISOString(),
      app: "cpa-knowledge-forest",
      version: "2026.1",
      data: state,
    },
    null,
    2
  );
}

export function importBackupJSON(jsonText) {
  const parsed = JSON.parse(jsonText);
  const payload = parsed.data || parsed;
  if (!payload || typeof payload !== "object") {
    throw new Error("无效的备份 JSON 结构");
  }
  state = {
    ...defaultState(),
    ...payload,
    attempts: {
      ...defaultState().attempts,
      ...(payload.attempts || {}),
    },
  };
  saveState();
}
