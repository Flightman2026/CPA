# CPA 知识森林 (`cpa-knowledge-forest`)

纯静态、离线可运行、支持按章分桶增量扩充的中国注册会计师（CPA）专业阶段深度学习工作台。

## 核心特性
- **CPA 知识森林**：覆盖专业阶段 6 科目录树、能力星级（★~★★★）、政策标签（如 `2026_VAT`、`2026_CAS02`）、前置预警条、右侧浮层溯源抽屉（含面包屑栈）与局部 1 跳关系图。
- **按需可视化精讲**：收敛 SMIL 动态图解（20%~30%）、交互式判定树（`decision_tree`）与高信息密度对比表（`table`）。
- **三合一机考仿真引擎**：内置倒计时、标疑、科学计算器，支持场景单/严苛多选、会计分录借贷平衡填空、分步计算填空、法条/税率槽位填空及主观题 Rubric 采分点自检。
- **纯前端 SM-2 智能错题本**：`localStorage` 持久化 + JSON 导入/导出备份 + 自动前置溯源诊断。
- **A4 极简讲义 / 挖空默写打印**：`@media print` 专项排版，支持背诵版与挖空默写版一键切换。
- **备考进度看板**：6 科掌握率、3 类题型正确率、今日待复习数、薄弱章节热力图与每日打卡。

## 本地运行
```bash
python3 -m http.server 8765
# 浏览器打开 http://localhost:8765
```

## 知识库校验与索引重建
每次新增或修改 `kb/buckets/*.json` 后必须执行：
```bash
python3 scripts/validate_kb.py && python3 scripts/build_kb_index.py
```

## 部署到 GitHub Pages
在仓库 **Settings → Pages → Build and deployment** 中选择 **Deploy from a branch**，分支选 `main`，目录选 `/ (root)`，保存后等待约 1 分钟即可通过 `https://<你的用户名>.github.io/CPA/` 在电脑、手机与 iPad 上直接访问。
