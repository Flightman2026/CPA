import { getIndexSync, getNodeMeta, loadNodeById } from "../kb_loader.js";
import { getMastery, setMastery, setRecentNode, getState } from "../store.js";
import { renderLocalGraph } from "../components/local_graph.js";
import { renderCheckpointQuiz } from "../components/checkpoint_quiz.js";

const LINK_LABELS = {
  prereq: "上游前置",
  contrast: "横向防混",
  combo: "考场连招",
  cross_subject: "跨科穿透",
  unlocks: "下游解锁",
};

const MASTERY_LABELS = {
  unlearned: "未学",
  weak: "薄弱",
  mastered: "已掌握",
};

function renderStars(n) {
  return "★".repeat(n) + "☆".repeat(Math.max(0, 3 - n));
}

export function renderDecisionTree(container, payload) {
  const path = [payload.root];

  function draw() {
    let html = `<div class="dt-box">`;
    if (payload.title) {
      html += `<div style="font-weight:700;font-size:13.5px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">
        <span>🧭 ${payload.title}</span>
        <button class="btn btn-sm dt-reset">↺ 重置判定</button>
      </div>`;
    }

    path.forEach((key, idx) => {
      const node = payload.nodes[key];
      if (!node) return;
      if (node.question) {
        const nextKey = path[idx + 1];
        html += `<div class="dt-step">
          <div style="font-weight:600;font-size:13px;">${node.question}</div>
          <div class="dt-options">
            ${node.options
              .map(
                (opt) =>
                  `<button class="dt-opt-btn ${nextKey === opt.next ? "selected" : ""}" data-step="${idx}" data-next="${opt.next}">${opt.label}</button>`
              )
              .join("")}
          </div>
        </div>`;
      } else if (node.result) {
        html += `<div class="dt-result">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
            <span class="tag tag-mastered">${node.badge || "判定结论"}</span>
            <strong>${node.result}</strong>
          </div>
          <div style="font-size:12.5px;color:var(--text-secondary);">${node.detail || ""}</div>
        </div>`;
      }
    });

    html += `</div>`;
    container.innerHTML = html;

    container.querySelector(".dt-reset")?.addEventListener("click", () => {
      path.length = 1;
      draw();
    });

    container.querySelectorAll(".dt-opt-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const stepIdx = Number(btn.dataset.step);
        const nextKey = btn.dataset.next;
        path.splice(stepIdx + 1);
        path.push(nextKey);
        draw();
      });
    });
  }

  draw();
}

export function renderTableVisual(container, payload) {
  const headers = payload.headers || [];
  const rows = payload.rows || [];
  container.innerHTML = `
    ${payload.title ? `<div style="font-weight:700;font-size:13.5px;margin-bottom:8px;">📋 ${payload.title}</div>` : ""}
    <div style="overflow-x:auto;">
      <table class="data-table">
        <thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
        <tbody>
          ${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}
        </tbody>
      </table>
    </div>
  `;
}

export function renderEntriesHtml(entries = []) {
  if (!entries.length) return "";
  return entries
    .map((entry) => {
      const dr = entry.lines.filter((l) => l.dir === "Dr").reduce((s, l) => s + Number(l.amount), 0);
      const cr = entry.lines.filter((l) => l.dir === "Cr").reduce((s, l) => s + Number(l.amount), 0);
      return `
        <div class="entry-block">
          <div class="entry-label">
            <span>${entry.label}</span>
            <span style="font-size:11px;color:var(--accent-green);">借贷平衡 ✓ (${dr} = ${cr})</span>
          </div>
          ${entry.lines
            .map(
              (l) => `
            <div class="entry-line ${l.dir === "Cr" ? "cr" : ""}">
              <span style="font-weight:700;color:${l.dir === "Dr" ? "var(--brand)" : "var(--accent-teal)"};">${l.dir === "Dr" ? "借：" : "贷："}</span>
              <span>${l.account}</span>
              <span class="entry-amt">${Number(l.amount).toLocaleString()}</span>
            </div>`
            )
            .join("")}
        </div>
      `;
    })
    .join("");
}

export async function renderForestView(root, ctx) {
  const index = getIndexSync();
  const state = getState();
  let currentNodeId = ctx.selectedNodeId || state.recentNodeId || Object.keys(index.nodes)[0];
  if (!index.nodes[currentNodeId]) {
    currentNodeId = Object.keys(index.nodes)[0];
  }

  let searchQuery = "";
  let masteryFilter = "all"; // 'all' | 'todo' | 'unlearned' | 'weak'
  const expandedSubjects = new Set(["accounting", "tax"]);

  // 按科目-章节顺序生成全部已激活节点 ID 列表，用于「下一未掌握考点」顺序翻篇
  const orderedNodeIds = [];
  for (const subj of index.subjects) {
    for (const ch of subj.chapters) {
      if (ch.status === "active") {
        for (const nid of ch.node_ids) orderedNodeIds.push(nid);
      }
    }
  }

  function findNextUnmasteredNodeId(fromId) {
    const startIdx = Math.max(0, orderedNodeIds.indexOf(fromId));
    for (let offset = 1; offset <= orderedNodeIds.length; offset++) {
      const candidate = orderedNodeIds[(startIdx + offset) % orderedNodeIds.length];
      if (getMastery(candidate) !== "mastered") return candidate;
    }
    return null;
  }

  function matchMasteryFilter(status) {
    if (masteryFilter === "all") return true;
    if (masteryFilter === "todo") return status !== "mastered";
    return status === masteryFilter;
  }

  root.innerHTML = `
    <div class="forest-layout">
      <aside class="forest-sidebar" id="forestSidebar"></aside>
      <section class="forest-content" id="forestContent"></section>
    </div>
  `;

  const sidebarEl = root.querySelector("#forestSidebar");
  const contentEl = root.querySelector("#forestContent");

  function renderSidebar() {
    const q = searchQuery.trim().toLowerCase();
    const totalActive = orderedNodeIds.length;
    const masteredTotal = orderedNodeIds.filter((id) => getMastery(id) === "mastered").length;
    const weakTotal = orderedNodeIds.filter((id) => getMastery(id) === "weak").length;
    const pct = totalActive ? Math.round((masteredTotal / totalActive) * 100) : 0;

    let html = `
      <input type="text" class="sidebar-search" id="forestSearchInput" placeholder="搜索知识点 / 政策标签 (如 2026_VAT)..." value="${searchQuery.replace(/"/g, "&quot;")}" />
      <div class="filter-pills" id="masteryFilterBar">
        <button class="filter-pill ${masteryFilter === "all" ? "active" : ""}" data-mfilter="all">全部</button>
        <button class="filter-pill ${masteryFilter === "todo" ? "active" : ""}" data-mfilter="todo" title="隐藏已掌握，只看待攻克考点">待攻克</button>
        <button class="filter-pill ${masteryFilter === "unlearned" ? "active" : ""}" data-mfilter="unlearned">未学</button>
        <button class="filter-pill ${masteryFilter === "weak" ? "active" : ""}" data-mfilter="weak">薄弱${weakTotal ? `(${weakTotal})` : ""}</button>
      </div>
      <div class="sidebar-progress-box">
        <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
          <span>已通关 <strong>${masteredTotal}</strong> / ${totalActive}</span>
          <strong style="color:var(--accent-green);">${pct}%</strong>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%;background:#059669;"></div></div>
      </div>
    `;

    for (const subj of index.subjects) {
      const isExpanded = expandedSubjects.has(subj.id) || q.length > 0;
      let chapHtml = "";
      let matchedInSubj = 0;

      for (const ch of subj.chapters) {
        if (ch.status === "planned") {
          if (masteryFilter !== "all") continue;
          if (q && !ch.title.toLowerCase().includes(q)) continue;
          chapHtml += `
            <div class="chapter-item">
              <div class="chapter-title planned" title="该章已在 blueprint.json 登记，待扩充">
                <span>${ch.title}</span>
                <span style="font-size:10.5px;">待扩充</span>
              </div>
            </div>
          `;
          continue;
        }

        const chapMastered = ch.node_ids.filter((id) => getMastery(id) === "mastered").length;
        const chapAllDone = chapMastered === ch.node_ids.length && ch.node_ids.length > 0;

        // 按 section 分组 + 应用搜索和掌握度筛选
        const secMap = new Map();
        for (const nid of ch.node_ids) {
          const meta = index.nodes[nid];
          const st = getMastery(nid);
          if (!matchMasteryFilter(st)) continue;
          if (
            q &&
            !meta.title.toLowerCase().includes(q) &&
            !meta.policy_tag.toLowerCase().includes(q) &&
            !meta.id.toLowerCase().includes(q)
          ) {
            continue;
          }
          matchedInSubj += 1;
          if (!secMap.has(meta.section)) secMap.set(meta.section, []);
          secMap.get(meta.section).push(meta);
        }

        if ((q || masteryFilter !== "all") && secMap.size === 0) continue;

        let nodesHtml = "";
        for (const [secName, list] of secMap.entries()) {
          nodesHtml += `<div style="font-size:11px;color:var(--text-muted);padding:4px 6px 2px;font-weight:600;">${secName}</div>`;
          for (const meta of list) {
            const mastery = getMastery(meta.id);
            const activeCls = meta.id === currentNodeId ? "active" : "";
            nodesHtml += `
              <div class="node-item ${activeCls}" data-nid="${meta.id}">
                <div><span class="status-dot ${mastery}"></span> ${meta.title}</div>
                <div class="node-item-meta">
                  <span style="color:var(--accent-amber);">${renderStars(meta.stars)}</span>
                  <span>${meta.policy_tag}</span>
                  <span>${meta.exam_freq}</span>
                </div>
              </div>
            `;
          }
        }

        chapHtml += `
          <div class="chapter-item">
            <div class="chapter-title">
              <span>📂 ${ch.title}</span>
              <span class="tag ${chapAllDone ? "tag-mastered" : "tag-policy"}">${chapAllDone ? "✓ " : ""}${chapMastered}/${ch.node_ids.length}</span>
            </div>
            <div class="node-list">${nodesHtml}</div>
          </div>
        `;
      }

      if ((q || masteryFilter !== "all") && matchedInSubj === 0 && !(q && subj.name.toLowerCase().includes(q))) {
        continue;
      }

      html += `
        <div class="subject-group">
          <div class="subject-header" data-subj="${subj.id}">
            <span><span class="subject-dot" style="background:${subj.color};"></span>${subj.name}</span>
            <span style="font-size:11px;color:var(--text-muted);">${subj.active_node_count > 0 ? `${subj.active_node_count} 已建` : "待扩充"} ${isExpanded ? "▾" : "▸"}</span>
          </div>
          ${isExpanded ? `<div class="chapter-list">${chapHtml}</div>` : ""}
        </div>
      `;
    }

    if (masteryFilter !== "all" && !html.includes("node-item")) {
      html += `<div style="padding:16px 8px;text-align:center;font-size:12.5px;color:var(--text-muted);">🎉 当前筛选条件下已全部清空！</div>`;
    }

    sidebarEl.innerHTML = html;

    const searchInput = sidebarEl.querySelector("#forestSearchInput");
    searchInput.addEventListener("input", (e) => {
      searchQuery = e.target.value;
      renderSidebar();
      const el = sidebarEl.querySelector("#forestSearchInput");
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });

    sidebarEl.querySelectorAll("[data-mfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        masteryFilter = btn.dataset.mfilter;
        renderSidebar();
      });
    });

    sidebarEl.querySelectorAll(".subject-header").forEach((el) => {
      el.addEventListener("click", () => {
        const sid = el.dataset.subj;
        if (expandedSubjects.has(sid)) expandedSubjects.delete(sid);
        else expandedSubjects.add(sid);
        renderSidebar();
      });
    });

    sidebarEl.querySelectorAll(".node-item").forEach((el) => {
      el.addEventListener("click", () => {
        selectNode(el.dataset.nid);
      });
    });
  }

  function refreshHeroMasteryUI(nodeId) {
    const m = getMastery(nodeId);
    const badge = contentEl.querySelector("#heroMasteryBadge");
    if (badge) {
      badge.className = `tag tag-${m}`;
      badge.textContent = `状态：${MASTERY_LABELS[m]}`;
    }
    contentEl.querySelectorAll("#masterySwitch button").forEach((btn) => {
      const st = btn.dataset.status;
      btn.className = st === m ? `active-${m}` : "";
    });
    renderSidebar();
  }

  async function selectNode(nodeId) {
    currentNodeId = nodeId;
    ctx.selectedNodeId = nodeId;
    setRecentNode(nodeId);
    renderSidebar();

    contentEl.innerHTML = `<div class="card">正在按需加载分桶节点 <code>${nodeId}</code>...</div>`;
    const node = await loadNodeById(nodeId);
    const meta = index.nodes[nodeId];
    if (!node || !meta) {
      contentEl.innerHTML = `<div class="card">未找到节点：${nodeId}</div>`;
      return;
    }

    const mastery = getMastery(nodeId);

    // 前置基础条检查
    const prereqLinks = (meta.links || []).filter((l) => l.type === "prereq");
    const unmasteredPrereqs = prereqLinks.filter((l) => {
      if (l.target_status === "planned") return false;
      return getMastery(l.to) !== "mastered";
    });

    let prereqBarHtml = "";
    if (prereqLinks.length > 0) {
      const chips = prereqLinks
        .map((l) => {
          const target = getNodeMeta(l.to);
          const isPlanned = !target || target.status === "planned";
          const st = isPlanned ? "待扩充" : MASTERY_LABELS[getMastery(l.to)];
          return `<button class="link-chip ${isPlanned ? "planned" : ""}" data-open-drawer="${l.to}" data-planned="${isPlanned ? "1" : "0"}" title="${l.why}">
            <span class="link-type-badge lt-prereq">前置</span>
            <span>${target ? target.title : l.to}</span>
            <span style="font-size:11px;color:var(--text-muted);">(${st})</span>
          </button>`;
        })
        .join("");

      if (unmasteredPrereqs.length > 0) {
        prereqBarHtml = `
          <div class="prereq-bar">
            <div>
              <strong>⚠️ 前置基础预警：</strong>本考点依赖 ${prereqLinks.length} 个上游前置节点，其中 <strong>${unmasteredPrereqs.length}</strong> 个尚未掌握，建议点击右侧抽屉速览补齐：
              <div class="link-chips">${chips}</div>
            </div>
          </div>
        `;
      } else {
        prereqBarHtml = `
          <div class="prereq-bar all-good">
            <div>
              <strong>✅ 前置基础已就绪：</strong>可顺畅学习本考点（点击标签仍可随时抽屉速览）：
              <div class="link-chips">${chips}</div>
            </div>
          </div>
        `;
      }
    }

    // 全部有向关联 + 自动反推 unlocks
    const allLinkChips = [
      ...(meta.links || []).map((l) => {
        const target = getNodeMeta(l.to);
        const isPlanned = !target || target.status === "planned";
        return `<button class="link-chip ${isPlanned ? "planned" : ""}" data-open-drawer="${l.to}" data-planned="${isPlanned ? "1" : "0"}" title="${l.why}">
          <span class="link-type-badge lt-${l.type}">${LINK_LABELS[l.type] || l.type}</span>
          <span>${target ? target.title : l.to}</span>
          ${isPlanned ? `<span style="font-size:10.5px;color:var(--text-muted);">[待扩充]</span>` : ""}
        </button>`;
      }),
      ...(meta.unlocks || []).map((ul) => {
        const target = getNodeMeta(ul.from);
        return `<button class="link-chip" data-open-drawer="${ul.from}" data-planned="0" title="本考点是「${target?.title || ul.from}」的前置基础：${ul.why}">
          <span class="link-type-badge lt-unlocks">下游解锁</span>
          <span>${target ? target.title : ul.from}</span>
        </button>`;
      }),
    ].join("");

    contentEl.innerHTML = `
      ${prereqBarHtml}

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;">
          <div>
            <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">${meta.section} · <code>${node.id}</code></div>
            <h1 class="node-hero-title">${node.title}</h1>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">
              <span class="tag tag-stars">${renderStars(node.stars)} 能力等级${node.stars}</span>
              <span class="tag tag-freq">📈 ${node.exam_freq}</span>
              <span class="tag tag-policy">📜 ${node.policy_tag} (${node.effective_year})</span>
              <span class="tag tag-${mastery}" id="heroMasteryBadge">状态：${MASTERY_LABELS[mastery]}</span>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;">
            <div class="mastery-switch" id="masterySwitch">
              <button data-status="unlearned" class="${mastery === "unlearned" ? "active-unlearned" : ""}">未学</button>
              <button data-status="weak" class="${mastery === "weak" ? "active-weak" : ""}">薄弱</button>
              <button data-status="mastered" class="${mastery === "mastered" ? "active-mastered" : ""}">已掌握</button>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-primary btn-sm" id="btnJumpCheckpoint" style="background:#059669;border-color:#059669;">🎯 直达通关考题 (${node.questions.length}题)</button>
              <button class="btn btn-sm" id="btnPracticeNode">🖥️ 机考模式</button>
            </div>
          </div>
        </div>

        <div class="one-liner">💡 <strong>一句话破题：</strong>${node.one_liner}</div>

        ${allLinkChips ? `<div style="margin-top:10px;"><div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:4px;">知识溯源与横向关联（点击不离开当前页，右侧抽屉速览）：</div><div class="link-chips">${allLinkChips}</div></div>` : ""}
      </div>

      <div class="card">
        <div class="card-title">
          <span>🎯 按需可视化精讲</span>
          <span class="tag tag-policy">${({ smil: "动态图解", decision_tree: "交互判定树", table: "对比矩阵" }[node.visual_type] || "图解")}</span>
        </div>
        <div id="visualMount"></div>
      </div>

      ${(node.key_formulas?.length || node.structured_entries?.length) ? `
        <div class="card">
          <div class="card-title"><span>📐 核心公式 / 法条 / 标准分录</span></div>
          ${node.key_formulas?.length ? `<ul style="margin:0 0 12px;padding-left:18px;">${node.key_formulas.map((f) => `<li style="margin-bottom:4px;">${f}</li>`).join("")}</ul>` : ""}
          ${renderEntriesHtml(node.structured_entries)}
        </div>
      ` : ""}

      <div class="card">
        <div class="card-title"><span>📘 经典真题级例题</span></div>
        ${(node.examples || [])
          .map(
            (ex, idx) => `
          <div style="margin-bottom:12px;padding:12px;background:var(--bg-elevated);border-radius:8px;border:1px solid var(--border-subtle);">
            <div style="font-weight:700;margin-bottom:6px;">例题 ${idx + 1}：${ex.title}</div>
            <div style="margin-bottom:8px;color:var(--text-secondary);">${ex.scenario}</div>
            <ol style="margin:0;padding-left:18px;">
              ${ex.steps.map((s) => `<li style="margin-bottom:4px;">${s}</li>`).join("")}
            </ol>
          </div>`
          )
          .join("")}
      </div>

      <div class="card">
        <div class="card-title"><span>🚧 高频避坑清单</span></div>
        <ul style="margin:0;padding-left:18px;color:var(--text-secondary);">
          ${(node.pitfalls || []).map((p) => `<li style="margin-bottom:6px;">${p}</li>`).join("")}
        </ul>
      </div>

      <div class="card checkpoint-card" id="checkpointCard">
        <div class="card-title">
          <span>✅ 本考点通关自测（考过即翻篇）</span>
          <span class="tag tag-mastered">${node.questions.length} 道通关题</span>
        </div>
        <div id="checkpointMount"></div>
      </div>

      <div class="card">
        <div class="card-title"><span>🕸️ 局部 1 跳知识关系图（防蜘蛛网）</span></div>
        <div id="localGraphMount"></div>
      </div>
    `;

    // 挂载按需可视化组件
    const visualMount = contentEl.querySelector("#visualMount");
    if (node.visual_type === "smil") {
      visualMount.innerHTML = `<div class="smil-stage">${node.visual_payload}</div>`;
    } else if (node.visual_type === "decision_tree") {
      renderDecisionTree(visualMount, node.visual_payload);
    } else if (node.visual_type === "table") {
      renderTableVisual(visualMount, node.visual_payload);
    }

    // 挂载内嵌通关考题组件
    renderCheckpointQuiz(contentEl.querySelector("#checkpointMount"), node, {
      onStatusChange: () => {
        refreshHeroMasteryUI(nodeId);
      },
      onNextUnmastered: () => {
        const nextId = findNextUnmasteredNodeId(nodeId);
        if (nextId) {
          selectNode(nextId);
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else {
          alert("🎉 恭喜！当前已建全部知识点均已标记为【已掌握】！");
        }
      },
    });

    // 挂载局部 1 跳图谱
    renderLocalGraph(contentEl.querySelector("#localGraphMount"), meta, (targetId) => {
      ctx.openDrawer(targetId);
    });

    // 掌握度手动切换
    contentEl.querySelectorAll("#masterySwitch button").forEach((btn) => {
      btn.addEventListener("click", () => {
        setMastery(nodeId, btn.dataset.status);
        selectNode(nodeId);
      });
    });

    // 平滑滚动至底部通关考题
    contentEl.querySelector("#btnJumpCheckpoint")?.addEventListener("click", () => {
      contentEl.querySelector("#checkpointCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    // 专项刷题跳转（整卷机考模式）
    contentEl.querySelector("#btnPracticeNode")?.addEventListener("click", () => {
      ctx.startExamForNode(nodeId);
    });

    // 关联标签打开右侧抽屉
    contentEl.querySelectorAll("[data-open-drawer]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.planned === "1") return;
        ctx.openDrawer(btn.dataset.openDrawer);
      });
    });
  }

  renderSidebar();
  await selectNode(currentNodeId);
}
