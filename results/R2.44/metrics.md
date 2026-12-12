# R2.44 — 度量首份快照（SDD-Plus §10 裁剪后三项 + A 类拦截数）

**日期**：2026-12-12
**Task-Id**：R2.44
**Spec-Ref**：`docs/agents/sdd-plus-adoption.md` §度量基线（AC-S05a）

## 指标

| 指标 | 数值 | 测量锚点（日期＋来源命令） |
|---|---|---|
| gate 一次通过率 | 首份快照建立中：52 个 R2.x 提交（`git log --oneline --all \| grep -cE 'R2\.[0-9]+ [a-z]+'`，2026-12-12）对 22 份 evidence.md（`ls results/R2.*/evidence.md \| wc -l`，2026-12-12）；逐提交首跑结果待 R2.45 起按 evidence.md 模板回填计算 | 命令＋日期如上；比率自 R2.45 起有分子 |
| 回归收敛轮次 | R2.43 收官轮次 = 1（`npm test` 连续全绿一轮：3463 tests / 3443 pass / 0 fail，2026-12-12，results/R2.43/evidence.md） | evidence.md 记录 |
| 归因分布 | A=1，B=0，C=0（2026-12-12 对 22 份 evidence.md 解析归因行；21 份存量文件无归因字段——R2.41 前模板，存量豁免不回填） | `node` 解析 results/R2.*/evidence.md 归因行 |
| A 类拦截数（check-ac） | 存量基线 0 条（R2.45 全部补齐）（`node scripts/check-ac-coverage.mjs --json` 的 uncovered 存量集，2026-12-12；只减不增，每条被测试引用后即移除） | 命令＋日期如上 |

## 口径说明

- gate 一次通过率的分子（首跑即绿的任务数）从 R2.45 起随新 evidence.md 自动可得；本快照只登记分母与方法
- 归因分布的 C 类当前为 0：尚无"规格缺失"归因记录；B/C 占比非零时驱动规格质量改进（§10）

## 归档

快照归档于 `results/R2.44/metrics.md`；连续两个里程碑劣化的指标触发专项复盘（§10）。
