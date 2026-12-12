# SDD-Plus 融入：开发工作流对齐（R2.40–R2.44）

| 项 | 值 |
|---|---|
| 状态 | implemented（活文档，随实现更新） |
| 任务区间 | R2.40 – R2.44（当前最新 R2.39） |
| 上位规范 | `SDD-Plus开发规范.md` v1.5（仓库根） |
| 载体现状 | R2.x 任务号、`results/R2.x/evidence.md`、REQ 登记总表（`docs/architecture-remediation-plan.zh-CN.md` §2）、ADR 0001–0008 已在运行；缺 AC↔测试差集、归因留痕、度量采集、AGENTS.md 工作流协议 |

## 范围与非目标

**范围**：把仓库已在半自觉运行的 SDD 实践显式对齐到 SDD-Plus 条款，补齐四个低成本机器机制（AGENTS.md 协议、证据模板归因字段、AC 差集脚本、度量快照），并确立 R2.45 起的任务执行协议。

**非目标**（显式排除，防后补无据）：

- 不改造 AGENTS.md 为规范 §3.3 五章结构（仓库既有项目地图结构更有效，追加小节满足核心原则+命令表两章即可）
- 不引入冻结指纹门（docs/agents 为活文档，冻结制造变更噪音；计划文档可选冻结，延后）
- 不新增 hooks 挂载（仓库已有 `scripts/install-git-hooks.mjs` + `core.hooksPath` 机制，本 checkout 未挂载；CI 层已覆盖同等检查）
- 不迁移存量 evidence.md / 存量编号（§4.2 存量不迁移）
- 不为 17 个 docs/agents 笔记改写正文内容（只做结构行回填）

**裁剪留痕**（§1.5 要求，下一批 Go/No-Go 追认）：

| 条款 | 处置 | 理由 |
|---|---|---|
| §4.5 冻结指纹门 | 裁剪 | 活文档场景无不变性收益；architecture-remediation-plan 定稿后可选项，延后 |
| §4.6 诊断码满射 / 片段矩阵 / 固定点（§2.5.2） | 裁剪 | 语言/自举专属，Next.js 项目无对应物 |
| §8.1 trailer 强制（commit-msg hook） | 降级为建议 | hooks 机制存在但未挂载；提交分轨格式靠任务号惯例维持，CI 层兜底 |
| §2.3 RED 时序机器断言（G4-07） | 降级为建议 | 同上；以"逃逸缺陷必补回归"（§9.2）人工条款兜底 |
| §10 度量五项 | 裁剪为 3 项 | gate 一次通过率 / 回归收敛轮次 / 归因分布（指纹门拦截数无冻结门可监控，替换为 check-ac 拦截数） |

## AC 清单

每条 AC 的 oracle 均为可执行断言；`check:ac`（R2.43）对声明 ↔ 测试引用做机器差集，结构类 AC 由 `test/merge-guards/sdd-plus-structure.test.mjs` 断言并引用对应 AC 号。

| AC | 条款内容 | oracle |
|---|---|---|
| `AC-S01a` | AGENTS.md 含「Development workflow (SDD-Plus)」小节，含四必备句：①非平凡改动先落规格；②每会话认领 R2.x 任务号；③发现规格未覆盖场景停止并报告（§3.2 边界铁律）；④缺陷归因 A/B/C，B/C 先改规格 | 机器扫描小节标题存在 + 四句关键词各命中一次（L3） |
| `AC-S01b` | 协议小节含验收命令表（npm test / tsc / lint / check:docs / check:ownership / drift / drift:sdk / check:ac） | 机器扫描命令名存在（L3） |
| `AC-S02a` | 新建 `results/TEMPLATE.md`，含归因三字段：归因类别、关联 AC、发现阶段 | 机器扫描模板字段存在（L3） |
| `AC-S02b` | R2.41 之后新建的 evidence.md 均引用模板三字段 | 抽检 + 差集：evidence 文件缺字段数 = 0（L3） |
| `AC-S03a` | 新建 `scripts/check-ac-coverage.mjs` + npm script `check:ac`，扫描规格层 AC 声明与测试文件中的 AC 引用，差集非零即非零退出 | 基线跑通差集 = 0（L3） |
| `AC-S03b` | 解析器 fail-closed：遇到无法解析的 AC 声明格式必须报错退出，禁止静默通过 | 注入畸形 AC 声明 → 脚本非零退出（L3） |
| `AC-S03c` | 负例演示：临时注入一条无测试引用的 AC → 脚本拦截；移除后恢复绿 | 演示记录留痕于 evidence.md（L3 + 评审） |
| `AC-S04a` | 全部 docs/agents/*.md（18 个，含本规格）均含统一结构：状态表（或等价头部状态行）+ `Files:` 行 | 机器扫描 18/18 命中，缺失清单输出（L3） |
| `AC-S04b` | 回填仅增结构行，正文零改写 | diff 统计：删除行仅允许空行/被替换结构行（L2 diff 人工核验） |
| `AC-S05a` | 度量首份快照归档（`results/R2.44/metrics.md`）：gate 一次通过率、回归收敛轮次、归因分布、A 类拦截数 | 快照文件存在且数字带测量锚点（命令+日期）（L3 核验锚点存在） |

## 任务拆解

依赖 DAG：`R2.40 → R2.41 → R2.42 → R2.43 → R2.44`（R2.41 与 R2.40 弱依赖，可并行；R2.42→R2.43 为硬依赖：脚本解析的 AC 声明格式由 R2.42 统一）。

| 任务 | 轨道 | 关联 AC | 出口判据（可判定） | 依赖 |
|---|---|---|---|---|
| R2.40 docs(agents): AGENTS.md 追加开发工作流协议 | docs | `AC-S01a`/`AC-S01b` | 小节存在且四必备句+命令表机器扫描全命中；check:docs 通过 | — |
| R2.41 docs(evidence): 证据模板加归因三字段 | docs | `AC-S02a`/`AC-S02b` | TEMPLATE.md 含三字段；模板头部注明"存量不回填"豁免声明 | R2.40 |
| R2.42 docs(agents): 17 个笔记结构行回填 | docs | `AC-S04a`/`AC-S04b` | 机器扫描 17/17；diff 删除行核验通过 | R2.40 |
| R2.43 feat(scripts): check-ac-coverage 差集脚本 | feat | `AC-S03a`/`AC-S03b`/`AC-S03c` | npm run check:ac 基线差集=0；负例演示记录；tsc/eslint 零错 | R2.42 |
| R2.44 docs(evidence): 度量首份快照 | docs | `AC-S05a` | metrics.md 落 results/ 且数字带锚点；check-ac 差集=0 维持 | R2.43 |

轻量通道声明：R2.40–R2.42、R2.44 符合 §11.2 四条件（单一动作、无跨模块契约、无冻结变更、无新诊断码）→ 最小工件集（本规格 + 任务行 + evidence.md）；R2.43 为代码轨，走全流程。

## 实施与验证

每个任务提交前执行（写入 evidence.md）：

```
npm test            # 全量回归（scripts/run-tests.mjs）
npx tsc --noEmit
npm run lint        # eslint + check:branding
npm run check:docs
npm run check:ownership
npm run drift
npm run drift:sdk
npm run check:ac    # R2.43 起
```

收敛判定（§2.5）：R2.43 合并后 `npm test` 连续 3 轮全绿方可声明 R2.44 收官；任何一轮失败轮次归零。

## 度量基线（§10 裁剪后三项）

| 指标 | 采集方式 | 首份快照来源 |
|---|---|---|
| gate 一次通过率 | git log 提取 R2.x 提交，对照 evidence.md 中验证命令首跑结果 | R2.1–R2.39 evidence.md |
| 回归收敛轮次 | evidence.md 记录 npm test 轮次 | 同上 |
| 归因分布 | evidence.md 三字段统计（初始值：A/B/C 计数，C 类为 0） | 同上 |
| A 类拦截数 | check-ac 拦截计数（R2.43 起） | 运行时 |

快照归档：`results/R2.44/metrics.md`，连续两个里程碑劣化触发专项复盘。

## 风险与残余

| 风险 | 处置 |
|---|---|
| next dev 每次启动向 AGENTS.md 追加伪块（R2.40 提交前必须 `git checkout -- AGENTS.md` 复核） | 记入 R2.40 evidence.md 踩坑留痕 |
| check-ac 解析器对中文表格 AC 格式的健壮性 | fail-closed（`AC-S03b`），畸形即报错 |
| docs/agents 回填触碰高文件触发 merge-guard | 纯结构行，check:ownership 保证 sentinel 不受影响；回填先 dry-run 出 diff 评审 |
| 无 hooks 层的执行真空 | 裁剪留痕（§1.5 表）；CI 层兜底；双人评审时人工核验 trailer |

残余风险（可枚举）：L2 hooks 未挂载导致本地提交构成无机器拦截——处置为裁剪+CI 兜底，失效时补挂载脚本。

**状态**：implemented（活文档，随实现更新）
**Files**：`AGENTS.md`, `results/TEMPLATE.md`, `scripts/check-ac-coverage.mjs`, `test/merge-guards/sdd-plus-structure.test.mjs`, `results/R2.44/metrics.md`
