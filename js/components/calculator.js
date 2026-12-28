/**
 * 浮窗网页科学计算器（CPA 机考常用：四则、括号、幂、开方、百分比）
 */

const BUTTONS = [
  "C", "⌫", "(", ")",
  "7", "8", "9", "/",
  "4", "5", "6", "*",
  "1", "2", "3", "-",
  "0", ".", "%", "+",
  "√", "^", "1/x", "=",
];

export function initCalculator() {
  const modal = document.getElementById("calcModal");
  const screen = document.getElementById("calcScreen");
  const grid = document.getElementById("calcGrid");
  const toggleBtn = document.getElementById("btnToggleCalc");
  const closeBtn = document.getElementById("calcCloseBtn");

  let expr = "";

  function updateScreen(val) {
    screen.textContent = val || "0";
  }

  function safeEval(input) {
    const cleaned = input
      .replace(/%/g, "/100")
      .replace(/\^/g, "**");
    if (!/^[0-9+\-*/().\s]+$/.test(cleaned.replace(/\*\*/g, ""))) {
      throw new Error("非法表达式");
    }
    // eslint-disable-next-line no-new-func
    const res = Function(`"use strict"; return (${cleaned});`)();
    if (!Number.isFinite(res)) throw new Error("计算溢出");
    return Number(res.toFixed(6)).toString();
  }

  grid.innerHTML = "";
  for (const label of BUTTONS) {
    const btn = document.createElement("button");
    btn.className = "calc-btn" + (label === "=" ? " eq" : "");
    btn.textContent = label;
    btn.addEventListener("click", () => {
      if (label === "C") {
        expr = "";
        updateScreen("0");
      } else if (label === "⌫") {
        expr = expr.slice(0, -1);
        updateScreen(expr);
      } else if (label === "√") {
        try {
          const val = parseFloat(safeEval(expr || "0"));
          expr = val >= 0 ? Number(Math.sqrt(val).toFixed(6)).toString() : "Err";
          updateScreen(expr);
        } catch {
          updateScreen("Err");
        }
      } else if (label === "1/x") {
        try {
          const val = parseFloat(safeEval(expr || "0"));
          expr = val !== 0 ? Number((1 / val).toFixed(6)).toString() : "Err";
          updateScreen(expr);
        } catch {
          updateScreen("Err");
        }
      } else if (label === "=") {
        try {
          expr = safeEval(expr || "0");
          updateScreen(expr);
        } catch {
          updateScreen("Err");
        }
      } else {
        if (expr === "Err") expr = "";
        expr += label;
        updateScreen(expr);
      }
    });
    grid.appendChild(btn);
  }

  toggleBtn?.addEventListener("click", () => modal.classList.toggle("open"));
  closeBtn?.addEventListener("click", () => modal.classList.remove("open"));
}
