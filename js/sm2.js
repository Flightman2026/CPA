/**
 * 纯前端 SM-2 间隔重复算法
 * 评分映射：
 *  - 1 (遗忘 / Again): q = 1 -> repetitions 重置为 0，interval = 1 天
 *  - 2 (模糊 / Hard):  q = 3 -> interval 适度增长
 *  - 3 (吃力 / Good):  q = 4 -> 标准间隔增长
 *  - 4 (秒杀 / Easy):  q = 5 -> EF 提高、间隔拉长
 */

export const SM2_RATINGS = [
  { key: "again", label: "遗忘", quality: 1, hint: "明天重练", color: "#dc2626" },
  { key: "hard",  label: "模糊", quality: 3, hint: "短期巩固", color: "#d97706" },
  { key: "good",  label: "吃力", quality: 4, hint: "标准间隔", color: "#2563eb" },
  { key: "easy",  label: "秒杀", quality: 5, hint: "拉长周期", color: "#059669" },
];

export function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDaysISO(baseISO, days) {
  const d = new Date(baseISO + "T00:00:00");
  d.setDate(d.getDate() + Math.max(1, Math.round(days)));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function createInitialSM2State() {
  return {
    easiness_factor: 2.5,
    interval: 0,
    repetitions: 0,
    next_review: todayISO(),
    last_reviewed: null,
  };
}

export function reviewSM2(state, quality) {
  let ef = typeof state.easiness_factor === "number" ? state.easiness_factor : 2.5;
  let reps = typeof state.repetitions === "number" ? state.repetitions : 0;
  let interval = typeof state.interval === "number" ? state.interval : 0;

  if (quality < 3) {
    reps = 0;
    interval = 1;
  } else {
    if (reps === 0) {
      interval = 1;
    } else if (reps === 1) {
      interval = 6;
    } else {
      interval = Math.round(interval * ef);
    }
    reps += 1;
  }

  ef = ef + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
  if (ef < 1.3) ef = 1.3;
  ef = Math.round(ef * 100) / 100;

  const today = todayISO();
  return {
    easiness_factor: ef,
    interval,
    repetitions: reps,
    last_reviewed: today,
    next_review: addDaysISO(today, interval),
  };
}

export function isDueToday(sm2State) {
  if (!sm2State || !sm2State.next_review) return true;
  return sm2State.next_review <= todayISO();
}
