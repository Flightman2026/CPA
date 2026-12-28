import { loadIndex, loadNodeById, getNodeMeta } from "./kb_loader.js";
import { getState, setTheme, subscribe, getDueWrongList } from "./store.js";
import { initCalculator } from "./components/calculator.js";
import { renderForestView, renderDecisionTree, renderTableVisual, renderEntriesHtml } from "./views/forest_view.js";
import { renderExamView } from "./views/exam_view.js";
import { renderReviewView } from "./views/review_view.js";
import { renderPrintView } from "./views/print_view.js";
import { renderDashboardView } from "./views/dashboard_view.js";

const appRoot = document.getElementById("appRoot");
const dueBadge = document.getElementById("dueBadge");
const themeBtn = document.getElementById("btnToggleTheme");

// 抽屉元素与溯源面包屑栈
const drawerBackdrop = document.getElementById("drawerBackdrop");
const drawerPanel = document.getElementById("drawerPanel");
const drawerBreadcrumbs = document.getElementById("drawerBreadcrumbs");
const drawerBody = document.getElementById("drawerBody");
const drawerCloseBtn = document.getElementById("drawerCloseBtn");
const drawerJumpBtn = document.getElementById("drawerJumpBtn");

let currentView = "forest";
let cleanupCurrentView = null;
const drawerStack = []; // [{ id, title }]

const ctx = {
  selectedNodeId: null,
  examFilterNodeId: null,
  openDrawer,
  startExamForNode(nodeId) {
    ctx.examFilterNodeId = nodeId;
    switchView("exam");
  },
};

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  themeBtn.textContent = theme === "dark" ? "☀️ 浅色" : "🌙 深色";
}

function updateDueBadge() {
  const n = getDueWrongList().length;
  if (n > 0) {
    dueBadge.textContent = String(n);
    dueBadge.style.display = "inline-block";
  } else {
    dueBadge.style.display = "none";
  }
}

function closeDrawer() {
  drawerBackdrop.classList.remove("open");
  drawerPanel.classList.remove("open");
  drawerStack.length = 0;
}

async function openDrawer(nodeId, fromBreadcrumbIdx = null) {
  const meta = getNodeMeta(nodeId);
  if (!meta || meta.status === "planned") return;

  if (fromBreadcrumbIdx !== null) {
    drawerStack.splice(fromBreadcrumbIdx + 1);
  } else {
    const existingIdx = drawerStack.findIndex((x) => x.id === nodeId);
    if (existingIdx >= 0) drawerStack.splice(existingIdx + 1);
    else drawerStack.push({ id: nodeId, title: meta.title });
  }

  drawerBackdrop.classList.add("open");
  drawerPanel.classList.add("open");
  drawerJumpBtn.style.display = "inline-flex";
  drawerJumpBtn.onclick = () => {
    ctx.selectedNodeId = nodeId;
    closeDrawer();
    switchView("forest");
  };

  // 渲染溯源面包屑栈（支持一键返回原位）
  drawerBreadcrumbs.innerHTML =
    `<span style="color:var(--text-muted);">溯源栈：</span>` +
    drawerStack
      .map(
        (item, idx) =>
          `<button class="btn btn-sm" style="padding:2px 7px;font-size:11.5px;${idx === drawerStack.length - 1 ? "border-color:var(--brand);color:var(--brand);" : ""}" data-bc-idx="${idx}">${item.title}</button>`
      )
      .join(`<span style="color:var(--text-muted);">›</span>`) +
    `<button class="btn btn-sm" style="margin-left:auto;padding:2px 7px;font-size:11.5px;" id="bcReturnBtn">↩ 返回原位</button>`;

  drawerBreadcrumbs.querySelectorAll("[data-bc-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.bcIdx);
      openDrawer(drawerStack[idx].id, idx);
    });
  });
  drawerBreadcrumbs.querySelector("#bcReturnBtn")?.addEventListener("click", closeDrawer);

  drawerBody.innerHTML = `<div style="padding:20px;color:var(--text-muted);">按需拉取目标分桶节点...</div>`;
  const node = await loadNodeById(nodeId);
  if (!node) {
    drawerBody.innerHTML = `<div style="padding:20px;">加载失败：${nodeId}</div>`;
    return;
  }

  const upstreamChips = (meta.links || [])
    .map((l) => {
      const tm = getNodeMeta(l.to);
      const isPlanned = !tm || tm.status === "planned";
      return `<button class="link-chip ${isPlanned ? "planned" : ""}" data-sub-drawer="${l.to}" data-planned="${isPlanned ? "1" : "0"}">
        <span class="link-type-badge lt-${l.type}">${l.type}</span>
        <span>${tm ? tm.title : l.to}</span>
        ${isPlanned ? `<span style="font-size:10px;">[待扩充]</span>` : ""}
      </button>`;
    })
    .join("");

  drawerBody.innerHTML = `
    <div style="font-size:11.5px;color:var(--text-muted);">${node.section} · <code>${node.id}</code> · ${node.policy_tag}</div>
    <h2 style="margin:4px 0 10px;font-size:17px;">${node.title}</h2>
    <div class="one-liner">💡 ${node.one_liner}</div>
    ${node.key_formulas?.length ? `<div style="margin:10px 0;"><div style="font-weight:700;font-size:13px;margin-bottom:4px;">核心口径 / 公式</div><ul style="margin:0;padding-left:18px;font-size:12.5px;">${node.key_formulas.map((f) => `<li>${f}</li>`).join("")}</ul></div>` : ""}
    ${renderEntriesHtml(node.structured_entries)}
    <div style="margin:12px 0;" id="drawerVisualMount"></div>
    ${upstreamChips ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border-subtle);"><div style="font-size:12px;font-weight:700;margin-bottom:6px;">继续向上游/关联节点溯源：</div><div class="link-chips">${upstreamChips}</div></div>` : ""}
  `;

  const vm = drawerBody.querySelector("#drawerVisualMount");
  if (node.visual_type === "smil") vm.innerHTML = `<div class="smil-stage">${node.visual_payload}</div>`;
  else if (node.visual_type === "decision_tree") renderDecisionTree(vm, node.visual_payload);
  else if (node.visual_type === "table") renderTableVisual(vm, node.visual_payload);

  drawerBody.querySelectorAll("[data-sub-drawer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.planned === "1") return;
      openDrawer(btn.dataset.subDrawer);
    });
  });
}

async function switchView(view) {
  if (cleanupCurrentView) {
    cleanupCurrentView();
    cleanupCurrentView = null;
  }
  currentView = view;
  document.querySelectorAll("#mainNav .nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  if (view === "forest") {
    await renderForestView(appRoot, ctx);
  } else if (view === "exam") {
    cleanupCurrentView = await renderExamView(appRoot, ctx);
  } else if (view === "review") {
    renderReviewView(appRoot, ctx);
  } else if (view === "print") {
    await renderPrintView(appRoot);
  } else if (view === "dashboard") {
    renderDashboardView(appRoot);
  }
}

async function bootstrap() {
  applyTheme(getState().theme || "light");
  initCalculator();
  updateDueBadge();
  subscribe(updateDueBadge);

  themeBtn.addEventListener("click", () => {
    const next = getState().theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  });

  drawerCloseBtn.addEventListener("click", closeDrawer);
  drawerBackdrop.addEventListener("click", closeDrawer);

  document.querySelectorAll("#mainNav .nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.view === "exam") ctx.examFilterNodeId = null;
      switchView(btn.dataset.view);
    });
  });

  try {
    await loadIndex();
    await switchView("forest");
  } catch (err) {
    appRoot.innerHTML = `
      <div class="page-wrap">
        <div class="card" style="border-color:var(--accent-red);">
          <h3>⚠️ 启动提示</h3>
          <p>${err.message}</p>
          <p>纯静态 ES Modules 与 <code>fetch</code> 需要通过本地 HTTP 服务运行，请在项目根目录执行：</p>
          <pre style="background:var(--bg-elevated);padding:10px;border-radius:6px;">python3 -m http.server 8765</pre>
          <p>然后用浏览器打开 <code>http://localhost:8765</code>。</p>
        </div>
      </div>
    `;
  }
}

bootstrap();
