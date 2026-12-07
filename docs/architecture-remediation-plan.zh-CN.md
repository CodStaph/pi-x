# 架构整改计划（SDD-Plus 版）

| 项 | 值 |
|---|---|
| 状态 | 草稿（待评审 → 冻结） |
| 上位引用 | `SDD-Plus开发规范.md` v1.5（§1.5 适用与裁剪已核对） |
| 前置工件 | `docs/architecture-improvement-plan.zh-CN.md`（旧计划，A–F 阶段落地状态见其各节「实施状态」） |
| 角色分配 | 单人项目：一人兼任语言/产品负责人、架构师、实现、审计；**solo 模式声明**，评审条款按 §3.3 兜底（自我评审 + 审计抽查留痕） |
| 测量锚点 | 2026-12-03 实测（`wc -l`、`grep -rn`、`git status` 输出）；计数断言以「以 <命令> 输出为准」声明，随 G5-08 收官审计复核 |

---

## 0. 裁剪与差异留痕（§1.5 / §11.1）

| SDD-Plus 条款 | 本计划处置 | 理由 |
|---|---|---|
| §4.3 独立 `spec/` REQ 登记表 | **裁剪**：登记表内联于本文档第 1 节 | 单人项目，整改条目 ≤ 12，独立目录增加维护面；登记表仍满足「字段齐全、CI 可比对」要求 |
| §4.5 冻结指纹门 | **部分裁剪**：仅冻结本文档（整改规格），不冻结旧计划与 ADR | 冻结范围显式声明；冻结后变更走 §9.1 流程 |
| §3.3 AGENTS.md 五章结构 | **差异留痕**：不重构仓库 AGENTS.md | 仓库 AGENTS.md 会被 `next dev` 自动追加内容（见其文件头说明），重构会与自动改写冲突；SDD-Plus 的命令表/冲突优先级实质内容已存在（scripts 清单 + 「以仓库文档为准」约定） |
| §7.2 Git hooks（L2） | 缺口，列入 R2.12（2026-12-06 已补：commit-msg + pre-push + 一键挂载 + CI 校验） | 仓库当前无 commit-msg/pre-push hook，属规范强制条款，需新建（见第 6 节差距清单） |
| §2.5 固定点验证 | 不适用 | 无代码生成/自举场景 |

---

## 1. REQ 登记总表

| REQ | 来源 | 类型 | AC（oracle） | 正例 | 负例 | 承接任务 | 状态 |
|---|---|---|---|---|---|---|---|
| REQ-01 | 本文档 §3.1 | 重构 | AC-01a/b/c/d（见 §3.1） | tsc 通过 + npm test 0 失败 | 拆分后行为变更（既有测试失败） | R2.1 | **已完成**（四步提交 `7b6e8afe`/`2ec45e46`/`02034735` + 合入 `0ac7297c`；rpc-manager.ts 收敛为 210 行 re-export 兼容层，31 命令 dispatch 单点委托 commands/*.ts；证据 `results/R2.1/evidence.md`） |
| REQ-02 | 本文档 §3.2 | 重构 | AC-02a/b/c | reducer 表驱动测试全绿 | 传输层持有业务 state | R2.2 | **已完成**（e8a9b003 + 3b9df86e，client-state.ts 纯函数 reducer + transport.ts 传输层外移；G5-08 审计补档证据 `results/R2.2/evidence.md`） |
| REQ-03 | 本文档 §3.3 | 约束 | AC-03a/b | drift:sdk 实测 ≤ 基线 | 新增直接 import 未走 facade | R2.3 | 🔄 **进行中**（持续；R2.21 本轮 49/62/8 → **30/41/8**；R2.23 续轮 **27/39/8**：plugins 路由/session-reader/session 命令/skill-frontmatter 四文件脱 SDK（类型经 pi-types、值经 agent-dir/plugin-updates/sdk-frontmatter/session-manager-access 边界）。证据 `results/R2.21/evidence.md`、`results/R2.23/evidence.md`） |
| REQ-04 | 本文档 §3.4 | 重构 | AC-04a/b | `grep 'from "@/hooks' lib` 为空 | 类型仍从 hook 导入 | R2.4 | **已完成**（AgentPhase 下沉 `lib/session/state.ts`，hook re-export；ESLint `lib/**` 禁 `@/hooks/*` 规则挂载，证据 `results/R2.4/evidence.md`） |
| REQ-05 | 本文档 §3.5 | 约束 | AC-05a/b | 写入点清单测试通过 | 未登记的新写入点 | R2.5 | ✅ **完成**（AC-05a 守卫 + AC-05b 全层已执行：`test/state-guards/` 三守卫；`dual-server-protocol.mjs` 双服务器 13/13（HTTP+SSE）；`browser-protocol.mjs` 真 Chromium 9/9（侧栏渲染 A/B + web-push 投递：订阅→完成→VAPID 签名加密 POST 达假推送服务）。未测仅剩厂商跳 FCM/APNs——浏览器厂商的服务，非本应用。证据 `results/R2.5/evidence.md`） |
| REQ-06 | 本文档 §3.6 | 清理 | AC-06a/b | 删除后 npm test 全绿、`npm run check:docs` 通过 | 误删活跃引用模块 | R2.6 | ✅ **完成**（AC-06a 两命令全绿：3325 pass/0 fail + 847 引用解析；AC-06b 五层数据流图入 `docs/agents/sessions.md`。删除前实证零生产调用——模块仅被自己的测试覆盖；连带更新：守卫清单移除 `__piSessionScanCache`、golden-set 干扰项换为仍存在的 `lib/session-data-cache.ts`、allowlist 收录两处历史记录。证据 `results/R2.6/evidence.md`） |
| REQ-07 | 本文档 §3.7 | 扩展 | AC-07a/b | 并发表驱动测试通过 | 重复通知/误驱逐可复现 | R2.7 | ✅ **完成**（并发维度进 reducer：prompting/compacting/branch-summary 携带 queued 计数、prompt-queued 信号、agent-start 消费、agent-end/compaction-end/branch-summary-finished 保留——途中修掉一个真 bug：compaction-end 忽略 queued 会 settle 成 idle 违反 flags；通知去重服务端窗口语义（PI_WEB_PUSH_DEDUP_MS 30s 可注入）+ 测试化；busy 上限与回收阶梯入 docs/agents/state-authority.md。AC-07a 并发表 3 会话无串扰 + 无误驱逐 + 去重 5 例全绿（3334 pass/0 fail）。证据 results/R2.7/evidence.md） |
| REQ-08 | 本文档 §3.8 | 治理 | AC-08a | 哨兵可全删且行为断言全绿 | 哨兵删除后回归逃逸 | R2.8 | 🔄 **进行中**（持续；R2.20：subagent spawn 哨兵组转行为断言——真实 controller 端到端驱动（meta 在模型回合前落盘、result 在 finally 落盘，回合对不可达 provider 快速失败），rpc-manager.test.mjs startup 哨兵组全部转换完毕。R2.24：project-trust.test.mjs 两组源码读取断言（10 处 readFile、17 条接线 match）转三个行为测试，该文件脱源码读取榜（11→10）。R2.25：rpc-manager.test.mjs 剩余 19 处 triage——2 处转行为（reload 失效缓存、clone 复制分支），17 处接线补保留原因注释；9 个小文件 triage 完毕（结构/分层/内容契约，保留并标注）。源码读取存量至此全部 triage 完毕，10 个保留文件均为接线/契约断言且原因入注。证据 `results/R2.19/`、`results/R2.20/`、`results/R2.24/`、`results/R2.25/`、`results/R2.10/`（G5-08 审计自 git 历史恢复）、`results/R2.13/`（审计补档），另见 `results/R2.8/`、`results/R2.11/`） |
| REQ-09 | 本文档 §3.9 | 卫生 | AC-09a/b | git status 无根目录垃圾 | 垃圾文件再次入库 | R2.9 | ✅ **完成**（R2.9：根级垃圾实证被误提交进 ec26ca12——git ls-files 跟踪而 git status 干净，常规审查不可见；git rm 删除，根级清零，grep 零引用。R2.17：.gitignore 根级 scratch 模式 + commit-msg 根文件守卫，双层防线防「再次入库」，端到端负例实证。AC-09a/b 均满足。证据 `results/R2.9/evidence.md`） |
| REQ-10 | §7.2 规范强制 | 基建 | AC-10a/b/c | hook 拦截违规提交 | 违规提交成功入库 | R2.12 | ✅ **完成**（R2.12：commit-msg hook（三轨校验）+ pre-push（npm test 失败即拒）+ hooks:install（一键挂载）+ hooks:check（CI 校验）。R2.18 复核：四工件全在位且功能正常——commit-msg 含根守卫（R2.17）、pre-push 假 npm 失败 exit 1（AC-10b 负例再实证）、hooks:install 幂等、hooks:check 在 ci.yml:29。全量套件 3350 pass/0 fail。证据 `results/R2.12/evidence.md`） |

**满射声明**：每条 AC 至少一个正例与一个负例；负例语料为既有测试/新增测试文件，诊断码口径以 `lib/agent-error-codes.ts` 既有词汇为准（本计划不新增诊断码）。

---

## 2. 优先级总表（不变）

| 优先级 | REQ | 工期 | 风险窗口 |
|---|---|---|---|
| P0 | REQ-01（wrapper 拆分）、REQ-02（reducer 拆分） | 2–3 周 / 1.5–2 周 | REQ-01 必须独立窗口，错开上游合并（✅ 两项均完成，2026-12-06） |
| P1 | REQ-03（facade 补全）、REQ-04（分层倒挂） | 持续 / 0.5 天 | 无 |
| P2 | REQ-05（globalThis 清单）、REQ-06（读取层收敛）、REQ-07（并发语义） | 1 周 / 3 天 / 1 周 | ✅ 三项均完成（2026-12-06） |
| P3 | REQ-08（测试密度）、REQ-09（仓库卫生） | 持续 / 0.5 天 | 无 |
| 基建 | REQ-10（L2 hooks） | 2 天 | ✅ 完成（2026-12-06，随 REQ-09 之后落地） |

依赖 DAG：R2.7 → R2.2；R2.3 随各阶段滚动；其余无环（CI 校验 §G3-04）。

---

## 3. 各 REQ 详情

> 每条结构：WHAT（纯条款，禁实现状态混排）→ AC 表（oracle）→ 出口判据 → 证据要求。

### 3.1 REQ-01：`lib/rpc-manager.ts` 上帝文件拆分（P0）

**WHAT**：将 `AgentSessionWrapper` 类、`startRpcSession()`、31 个命令 case 按 `docs/agents/stage-c-wrapper-split.md` 四步顺序迁出，`rpc-manager.ts` 收敛为 re-export 兼容层。**纯结构迁移，零行为变更。**

| AC | oracle（正例） | 负例 |
|---|---|---|
| AC-01a 拆分后 `wc -l lib/rpc-manager.ts` ≤ 400 | `wc -l` 输出 | > 400 行即 block |
| AC-01b `tsc --noEmit` + `npm test` 0 失败 | 命令退出码 0 | 任一失败即回流 |
| AC-01c `npm run drift` 重算结果已写入 `fork-ownership.json` 并附 reason | manifest diff | 未重算即提交 |
| AC-01d 31 个命令 case 全部迁至 `lib/session/commands/*.ts`，`send()` 为 lookup | `grep -c "case " lib/session/commands/*.ts` 合计 = 31 | 残留 case 在 rpc-manager |

**出口判据**：四个子步骤（注入→wrapper→start→commands）各自独立提交、各自全绿；拆分窗口内零上游合并。

**2026-12-06 归档（R2.1）**：按上表四步执行完毕——`7b6e8afe`（wrapper 迁出，rpc-manager 2807→~590）、`2ec45e46`（startRpcSession + subagent controller → `lib/session/start.ts`）、`02034735`（命令 switch → `lib/session/commands/*.ts`），经 `0ac7297c` 合入 main，窗口内零上游合并。AC-01a：`wc -l lib/rpc-manager.ts` = 210（≤400）；AC-01b：tsc exit 0 + 全量套件 3345 pass/0 fail（归档当天首跑见 1 例 retrieve 同族负载 flake，隔离单跑 24/0、复跑全绿，与拆分无因果）；AC-01c：拆分当时 fork-ownership.json 已重算（rpc-manager drift 652→1909，reason 记录于提交 diff）；AC-01d：commands/*.ts 零残留 case，send() 单点 switch 委托 32 个 handler。证据：`results/R2.1/evidence.md`。（后续：`lib/web-push.ts` 的 drift manifest 缺口已补录——该文件为 upstream 基线已有文件、fork 侧 REQ-07 加了去重窗口，medium/31 structural，reason 记录于 `scripts/fork-ownership.json`。）

**证据**：每步 `results/R2.1-stepN/`（命令 + 输出 + 提交号）。

### 3.2 REQ-02：`hooks/useAgentSession.ts` 状态机拆分（P0）

**WHAT**：按「传输层 / 纯函数 reducer」切两半。传输层（SSE 连接、重连、轮询 reconciliation、`sessionHookMountedRef` 守卫）外移；状态层收敛为 `lib/session/client-state.ts` 纯函数 reducer。**render 阶段滚动保存、单调 id 守卫、Strict Mode 挂载顺序三处原样保留。**

| AC | oracle | 负例 |
|---|---|---|
| AC-02a reducer 表驱动测试通过（idle→prompt→agent_end、重试退避期间忙、Stop 后立即闲） | `lib/session/client-state.test.mjs` 全绿 | reducer 含副作用/非纯函数 |
| AC-02b `lib/pi/events.test.mjs` 哨兵改为「reducer case 集合 ↔ CLIENT_HANDLED_EVENTS」且通过 | 该测试 | 哨兵与 switch 集合不一致 |
| AC-02c 刷新中途流式续接（`seedStreamingSnapshot`）回归通过 | `hooks/useAgentSession.test.mjs` 对应用例 | 传输层持有 messages state |

**出口判据**：传输层先抽（状态语义不动）→ switch 改 dispatch（影子比较）→ hook 收敛，分步各自验证。

### 3.3 REQ-03：SDK facade 补全（P1，持续）

**WHAT**：压低 `sdkImportFiles`/`sdkImportStatements`/`unsafeAssertions` 三个棘轮指标；新代码一律走 `lib/pi/`；`as unknown as` 逐条消灭（25 → ≤10）。

| AC | oracle | 负例 |
|---|---|---|
| AC-03a `npm run drift:sdk` 实测 ≤ 基线（棘轮文件为准，2026-12-08 同步为 27/39/8），抬基线须有 reason | 脚本输出 | 超基线未说明 |
| AC-03b SDK 升级 runbook 四项（drift / drift:sdk / check:ownership / npm test）全绿方可发布 | CI 记录 | 缺一项发布 |

**出口判据**：棘轮只降不升；每轮压降后 `--update` 同步基线。

**2026-12-04 本轮（R2.3）**：77/96/25 → **59/70/10**。手段：`lib/agent-dir.ts` 收敛 22 处 `getAgentDir`/`CONFIG_DIR_NAME` 直接 import（值边界放 `lib/`，因 ESLint 禁止 `lib/pi/` import SDK——那里只做类型镜像）；`lib/types.ts` 增 `ThinkingLevel` 结构联合（8 文件脱 SDK）；`lib/scheduled-tasks/global-slot.ts` 收敛三处 `globalThis` 断言为一处；`lib/image-blocks.ts` 收敛 ChatInput/MessageView 三处 flat image 断言；`TitleAgentSource` 结构类型替掉 auto-name 路由的 SDK 会话断言；`AgentSessionLike` 增 `agent.state.messages/model`、`streamFunction`、`getApiKey` 等真实会话字段。剩余 10 处断言均为正当逃逸口（SDK 私有字段写入、DOM 结构失配、facade 转换本身、MCP 联合类型）。

**2026-12-06 本轮（R2.14）**：59/72/10 → **49/62/8**，基线已 `--update` 同步。手段：`McpExposure`/`ResourceDiagnostic`/`SettingsManager`/`AgentMessage`/`StreamFn` 类型经 `lib/pi-types.ts` 再导出（5 个 importer 脱 SDK，含 `lib/api-types.ts` 整体脱 SDK）；`SlashCommandInfo` 改从 `lib/pi/session-commands.ts` 结构性接口导入（tools.ts 连值 import 一起消失）；`SessionManager` 值调用收敛进 `lib/session-manager-access.ts`（`openSessionManager`/`listAllSessionInfos`，rpc-manager.ts 与 web-push.ts 脱 SDK）；`session-tool-selection.ts` 的 `SessionManager` 参数结构化为 `SessionManagerLike`（只用 `appendCustomEntry`）；`shared-stream.ts` 两处 DOM 结构失配断言以接口 `any` 回调参数消除。剩余 8 处断言均为正当逃逸口（SDK 私有字段写入、DOM this 型参、facade 转换本身、MCP 联合类型、ExtensionAPI 桩、globalThis 符号槽、Node 计时器）。证据 `results/R2.14/evidence.md`（G5-08 审计补档）。

**2026-12-08 本轮（R2.21）**：49/62/8 → **30/41/8**，基线已同步。手段：类型侧——`lib/pi-types.ts` 增 26 个 SDK 类型再导出（MCP 配置/传输形状、inline 扩展与工具暴露契约、模型作用域数学输入输出、auth 事件对、SettingsManager/SessionInfo 等），MCP 簇 9 文件、`mcp-host.ts`、`agent-event-wire`、`artifact-guide-extension`、`exact-system-prompt`、`model-catalog-refresh`、`provider-listing-runtime`、`provider-credential-store`、两个 components、login 路由等 19 文件脱 SDK；值侧——新建 `lib/pi-ai-values.ts` 承接 pi-ai 的值（`Type` schema DSL、`getSupportedThinkingLevels`、`normalizeContext`、`completeSimple`、`getBuiltinProviders`），`getAgentDir` 复用 `agent-dir.ts`、`ModelRuntime` 复用 `model-runtime.ts` 边界。仅 `mcp-read-only-policy.ts` 的 `ToolInfo` 留直导（SDK sourceInfo 形状比结构联合精确）；其余值导入为各边界模块正当成员。断言 8 处不变。

**2026-12-08 续轮（R2.23）**：30/41/8 → **27/39/8**，基线已同步。四文件脱 SDK：`app/api/plugins/route.ts`（类型 → pi-types，`getAgentDir` → agent-dir，`DefaultPackageManager`/`SettingsManager` 值经 `plugin-updates.ts` 补的 re-export）；`lib/session-reader.ts`（`SessionManager.open` → session-manager-access 的 `openSessionManager`，类型 → pi-types，`getAgentDir` → agent-dir）；`lib/session/commands/session.ts`（同前）；`lib/skill-frontmatter.ts`（新建 `lib/sdk-frontmatter.ts` 值边界承接 `parseFrontmatter`，与既有 js-yaml 的 `lib/frontmatter.ts` 区分）。`openSessionManager` 增可选 sessionDir 参数（语义不变）。过程留痕：新边界一度误用 `frontmatter.ts` 名覆盖既有文件（git 恢复后改名）；session-reader 别名导入漏改一处致递归（模型配置存储 7 例失败，修复）；原生 .ts 加载器下扩展名省略导入不可解析（按仓库惯例改显式 `.ts`）。剩余 27 个直接 import 多为边界自身与 composition root，继续压降边际递减。

### 3.4 REQ-04：lib → hooks 分层倒挂（P1，0.5 天）

**WHAT**：`AgentPhase` 类型下沉 `lib/session/state.ts`（与 `SessionPhase` 对齐），`useAgentSession` re-export。

| AC | oracle | 负例 |
|---|---|---|
| AC-04a `grep -rn 'from "@/hooks' lib --include="*.ts"` 为空 | grep 退出码 1 | 仍有倒挂 import |
| AC-04b ESLint 规则 `lib/**` 禁 `@/hooks/*` 生效（临时违规文件验证后删除） | lint 报错再通过 | 规则未挂载 |

**2026-12-04 本轮（R2.4）**：唯一倒挂点 `lib/chat-phase-label.ts`（`AgentPhase` 从 `@/hooks/useAgentSession` 导入）消除。该类型此前在两处重复定义（hook 与 `lib/session/client-state.ts` 各一份，字节相同），统一下沉至 `lib/session/state.ts`（与 `SessionPhase` 同处），hook 侧 `export type { AgentPhase }` 保持公共 API；`client-state.ts` 改从 `./state` 导入。ESLint 新增 `files: ["lib/**/*.ts"]` 块，`no-restricted-imports` 禁 `@/hooks/*`（与 `lib/pi/**` SDK 边界块同风格）。验收：AC-04a grep 退出码 1；AC-04b 临时违规文件报 `no-restricted-imports` 后删除；tsc 0 错误；eslint 全量前后均为 23 problems（5 errors 为 transport.ts 既有，HEAD 对照同）；相关测试子集 11+61+51+24 全绿。全量套件并行负载下 retrieve/mcp-host 两文件的时序 flake 在 HEAD 对照下同样复现，与本轮无因果。证据：`results/R2.4/evidence.md`。

### 3.5 REQ-05：`globalThis` 状态清单落地（P2）

**WHAT**：ADR 0008 的写入路径清单变成可执行测试；新增 `globalThis` 键必须登记。

| AC | oracle | 负例 |
|---|---|---|
| AC-05a 写入点清单测试：全仓 `~/.pi/agent/**` 写入点 ∈ 清单 ∪（锁/原子替换模式） | 新增测试通过 | 未登记写入点逃逸 |
| AC-05b 桌面双进程（App + npx pi-web）手动验证会话列表/通知行为，结论入 `results/` | 验证记录 | 未验证即声明完成 |

**2026-12-04 本轮（R2.5）**：`test/state-guards/`（新目录，与 merge-guards 同级，README 说明分类差异）。三个守卫：`global-keys.test.mjs`（string 键 40 + Symbol 键 20 + 协议键 2，扫描 lib/app/components/hooks，新增键未登记即失败、清单陈旧也失败）；`agent-dir-writers.test.mjs`（AC-05a——自识别写入者 ∈ 清单 ∪ {writePrivateFileAtomicSync/proper-lockfile}，清单 18 项带 ADR 0008 class 与理由；负例注入验证报警后还原）；`dual-process.test.mjs`（机制半）。全量 `npm test` 3350/0 fail（并顺带修了同族 flake：搜索上限 520ms 是真实子进程超时，新增 `searchCapMs` 接缝供测试抬高）。**AC-05b 全层已执行**：`dual-server-protocol.mjs` 双服务器 13/13（HTTP+SSE——运行集合不跨进程、SSE 帧不跨进程、各自节奏收敛磁盘、并发写类验证）；`browser-protocol.mjs` 真 Chromium 9/9——侧栏渲染（A 渲染行、B 渲染同一行 idle，截图存证）+ web-push 投递管道（订阅经真实路由、会话真实凭证完成、假推送服务收到 VAPID 签名加密 POST）。**未测仅剩厂商跳**（FCM/APNs——浏览器厂商服务）。过程中发现的环境要点（next build 配置加载器故障、Turbopack 符号链接限制、Node tls 路径 PEM、webpush 密钥校验）均已记录在证据文件。证据：`results/R2.5/evidence.md`。

### 3.6 REQ-06：会话读取层收敛（P2，3 天）

**WHAT**：删除 `lib/session-scan.ts`（零活跃引用）；读取层数据流图入 `docs/agents/sessions.md`；**不合并**活跃缓存层。

| AC | oracle | 负例 |
|---|---|---|
| AC-06a 删除后 `npm test` 全绿、`npm run check:docs` 通过 | 两命令 | 文档指针断链 |
| AC-06b 数据流图覆盖 scanner/reader/view-cache/data-cache/revision 五层与失效条件 | 文档章节 | 图缺层 |

**2026-12-06 完成（R2.6）**：删除前实证——`scanAllSessions`/`invalidateScannedSession` 零生产调用，模块仅被自己的专属测试覆盖。连带更新三处：`test/state-guards/global-keys.test.mjs` 守卫清单移除 `__piSessionScanCache`；golden-set 的干扰项（正确答案不该打开的路径）换为仍存在的 `lib/session-data-cache.ts`——删除后原干扰项失效；`scripts/doc-link-allowlist.json` 收录两处历史记录引用（merge-history 的合并史、计划文档的删除目标句）。AC-06a 两命令全绿（3325 pass/0 fail、847 引用解析）；AC-06b 五层数据流图（scanner/reader/data-cache/view-cache/revision + 失效条件表 + 跨进程注记）入 `docs/agents/sessions.md`。

### 3.7 REQ-07：多会话并发语义（P2，依赖 REQ-02）

**WHAT**：并发维度进状态 reducer；通知去重语义测试化；明确 busy 上限与回收策略。

| AC | oracle | 负例 |
|---|---|---|
| AC-07a 并发表驱动测试：3 会话并行无重复通知、无误驱逐 | 测试全绿 | 重复通知可复现 |
| AC-07b idle timeout（10 分钟）在多会话下的语义写入 `docs/agents/state-authority.md` | 文档更新 | 语义未定即合并 |

**2026-12-06 完成（R2.7）**：三部分落地。(1) 并发维度进 reducer：`SessionPhase` 的 prompting/compacting/branch-summary 携带 `queued` 计数（排队提示），新信号 `prompt-queued`（运行中接纳），agent-start 消费一个，agent-end/compaction-end/branch-summary-finished 保留排队（途中修掉一个真 bug：compaction-end 忽略 queued 会 settle 成 idle，与 flags 矛盾——wrongful-idle 方向）；(2) 通知去重服务端语义：notifier 内存 Map 按会话去重，窗口 `PI_WEB_PUSH_DEDUP_MS`（默认 30s，0 禁用，可注入测试）——同一完成的重复信号（双回调、重连重发）在窗口内抑制，真正的二次完成是新一轮（分钟级）；浏览器侧 tag `pi-session-complete:<id>` 平台级合并；(3) busy 上限与回收阶梯（idle 超时仅回收非 busy 会话、Stop 的 forceShutdownOnIdle、磁盘压力驱逐、处置规则、去重双层）写入 `docs/agents/state-authority.md`（Dimensions 行 + 新章节）。测试：`state.test.mjs` 并发表（3 会话交错信号无串扰、各机独立收敛 idle、排队计数折叠、排队期 compaction 保持 busy）与 `web-push-dedup.test.mjs`（窗口内去重、过窗再发、并行互不抑制、0 禁用、无订阅不记去重）——AC-07a/07b 均满足。

### 3.8 REQ-08：测试行为断言密度（P3，持续）

**WHAT**：重构某模块时，其源码匹配型哨兵改写为行为断言（C2-5 `lib/composer-send.ts` 已示范）；新增测试默认行为断言。

**出口判据**：无量化门槛；信号 = 「某模块哨兵可全部删除且行为断言全绿」。

**2026-12-04 首项（R2.8）**：发现于 REQ-04 验收——`npm test` 无限并发下 retrieve/mcp-host/mcp-sign-in 轮流 flake（失败集每次不同、单跑全绿、HEAD 对照同）。两层根因：运行器把 400+ 文件无限并发交给 `node --test`（过订阅）；两个测试用真实墙钟断言时序（检索管线预算降级是设计行为，测试未注入 API 已支持的 `now`）。修复：`run-tests.mjs` 并发绑 `os.availableParallelism()`（`PI_TEST_CONCURRENCY` 可覆盖）；`retrieve.test.mjs` 25 个调用点统一注入冻结时钟；`mcp-host.test.mjs` idle 测试窗口 20→200ms（另一处依赖快速触发的不动）。产品零改动。修复后三轮全量零失败（1m56s/2m48s/8m41s 三种并发档实测）。证据：`results/R2.8/evidence.md`。

**2026-12-06 第二项（R2.10）**：`lib/rpc-manager.test.mjs` 的 get_tools 哨兵（匹配 tools.ts 源码的三处接线）改写为行为断言——用假 host（inner 回答 getAllTools/getActiveToolNames/agent.state）真调用 `handleGetToolsCommand`，断言返回形状：SDK 字段透传（name/exposure/parameters/sourceInfo）、hidden 过滤、declared 描述胜、active 计算、declarationHidden 标记。**`lib/session/commands/tools.ts` 的哨兵自此全部删除且行为断言全绿——REQ-08 信号在该模块达成**。其余 rpc-manager.test.mjs 哨兵（startup 编排顺序、wrapper 接线）转换需假 SDK 链，留待后续增量。

**2026-12-06 第三项（R2.11）**：同文件两处再转换——(1) 完成通知抑制快照：`getCompletionNotificationSuppressedRpcSessionIds` 是 registry 上的纯迭代函数（读 globalThis.__piSessions）——种入假 session（running×suppressed 组合）行为断言：仅 running 且 suppressed 的 id 入选、外键注册的 session 以自身 id 报告、Set 去重；路由字段暴露保留为接线检查。(2) wrapper 的 emit 隔离：`new AgentSessionWrapper({})` + onEvent 三监听（其一抛错）——emit 不抛、抛错监听被跳过、其余照收。

**2026-12-06 补充（R2.15）**：尝试把 startup 编排哨兵转为行为断言——需要进程内假 SDK 链（拦截 `createAgentSessionServices`/`createAgentSessionFromServices` 调用顺序与 resourceLoaderOptions）。两条路均不可行：jiti 自己的解析器绕过 module loader hooks（探针实证）；Node 原生 TS 加载（strip-only）拒绝仓库 TS 的 parameter property（`lib/session/wrapper.ts` 构造函数）。可行路径只剩生产侧 DI 接缝——被规则 2（禁止新增架构层）排除。结论：startup 编排类哨兵按 AC-08a 的「显式标注保留原因」处置——rpc-manager.test.mjs 的 startup 测试组加保留注释（说明为何源码匹配是这里的正确工具、行为对应物在哪）；可行为化的数据契约（tool-selection 条目往返）新增真 SessionManager 行为测试。

**2026-12-06 补充（R2.16）**：wrapper 空闲计时器哨兵（`IDLE_RESET_EVENT_TYPES` 门控）转为行为断言——复用 `lib/rpc-manager-idle-timeout.test.mjs` 已有的 mock timers 基建（`t.mock.timers.tick` 推进时间，无真实时序等待）：窗口内事件（auto_retry_start）重新武装计时器、窗口外事件（message_update）不重新武装。哨兵删除，行为等价。rpc-manager.test.mjs 剩余哨兵均为 startup 编排类（保留原因见上）。

**2026-12-08 第四项（R2.19）**：推翻 R2.15 的不可行结论——**不需要进程内假 SDK 链**。`getAgentDir()` 尊重 `PI_CODING_AGENT_DIR` 环境变量，而 `createAgentSessionServices` 从 `<agentDir>/models.json` 构建 ModelRuntime、auth.json 提供已配置凭证：临时 agentDir 注册本地 provider 后，真实 `startRpcSession` 可端到端驱动（services → 作用域解析 → 会话构造 → wrapper → registry 全真 SDK）。新建 `lib/rpc-manager-startup.integration.test.mjs`（5 用例）承接 rpc-manager.test.mjs 删除的 6 组 startup 编排哨兵：模型作用域（正例命中 / 负例拒绝 / fallback 回落）、saved-model 恢复（有消息才恢复）、cwd 信任与 wrapper 复用、内建扩展按会话类型加载（普通 / chat-only / subagent）、持久化与请求工具选择。subagent 的 resourceSnapshot → startup options 映射由 subagent 行为用例覆盖；spawn 时文件写入（SessionManager.create parentSession、meta/result 条目）保留——驱动需模型回合，留待后续。rpc-manager.test.mjs 自此仅剩该保留组与路由级接线检查。

**2026-12-08 第七项（R2.25，REQ-08 收官 triage）**：rpc-manager.test.mjs 剩余 19 处源码读取 triage 完毕——2 处转行为断言：reload 失效 models 缓存（真实会话驱动：缓存预热计数 1，reload 命令后再读计数 2）；clone 复制分支（真实会话 send clone → 子文件含克隆分支，user 消息 content 为字符串/assistant 为数组的提取踩坑留痕）。其余 17 处接线断言全部补 REQ-08 保留原因注释（completionNotification 路由、teardown 四路径、new-session 构造期模型、promptAccepted 模式、exact prompt 负断言、全局默认负断言、headless facade/主题、chat-only 边界、注册绑定——行为分别由既有行为测试或驱动成本过高而保留接线 oracle）。9 个小文件 triage：全部为结构/分层/内容契约（CSS 结构、路由授权扫描、客户端 hook 切片、fire-and-forget import、package.json 脚本、apiKeyAuth 路由、types-only 分层、常量同一性），无行为 oracle，全部保留并标注原因。REQ-08 的源码读取存量自此全部 triage 完毕：10 个文件保留的均为接线/契约断言且原因入注，行为面全部有行为断言承接。

**2026-12-08 第六项（R2.24，project-trust.test.mjs 脱源码读取榜）**：该文件两组测试共 10 处 `readFile` 读源码、17 条接线 match（start.ts 的 projectTrustReloadOptions、commands/session.ts + wrapper.ts 的 syncProjectTrust、models/skills/install/plugins 四路由的信任门、信任 API 的 trustProject/invalidateModelsCache/destroyRpcSessionsForCwd/hasBusyRpcSessionForCwd、start.ts trackStartingSession 与 registry realpathSync）全部转为三个行为测试：①会话级——临时 agentDir + 假 provider 起 RPC 会话，未信任时项目扩展不执行、get_tools 无项目工具，trustProject 后 reload 命令使其加载；②信任 API——本地挂起 HTTP 服务造确定性 busy，POST 409 拒绝、destroy 后 200 且会话销毁、缓存失效可观测；③路由级——四路由在未信任 vs 信任下的真实响应差异。测试基建踩坑全部留痕于证据（Request body 流不可复用、jiti alias、无 Origin 才算同源、`__piAllowedRootsCache` 注入、projectResourcesLoaded 字段名、models 缓存失效）。该文件自此零源码读取；源码读取榜 11 → 10 文件。

**2026-12-08 第五项（R2.20，REQ-08 在 rpc-manager 模块收官）**：R2.19 留存的最后一组——subagent spawn 时文件写入——转为行为断言。判定修正：**模型回合不需要成功**。spawn 流程在模型回合之前写 meta 条目、finally 之后写 result 条目；回合对不可达 provider 快速失败（连接拒绝），run 以 failed 终止，条目照样落盘。驱动方式同 R2.19：临时 agentDir + 父会话真 startRpcSession + controller 按 start.ts 同款依赖接线（`isBuiltInSubagentsEnabled: () => true` 显式开启）。断言：子文件 parentSession 链接、meta 条目的 resourceSnapshot 精确形状、result 条目的 version 与终态 status、子 wrapper 注册。同批删除「normal sessions restore persisted tool selections before loading resources」整组（其 startup 断言已被 R2.19 行为覆盖），仅留注册接线断言（beginExtensionBinding 的 chat-only 门控，无行为对应物，标注保留）。rpc-manager.test.mjs 的 startup 编排哨兵组至此全部转换完毕；文件剩余源码检查均为接线级，按 REQ-08 以保留原因标注处置。

**2026-12-06 补充（R2.13）**：归档 REQ-01 后复跑全量套件，`retrieve.test.mjs` 的 guide-symbol 用例在并行负载下再次 flake（deadline 4 s 不够，隔离单跑全绿）——同族时序问题再降一档：deadlineMs 4 s → 8 s（测试侧鲁棒性，产品零改动）。同批清理：`lib/session/wrapper.ts` send() 里重复的 `abort_bash` case label 删除（委托同一 handler，行为等价）；`lib/web-push.ts` 补录 manifest。

### 3.9 REQ-09：仓库卫生（P3，0.5 天）

**WHAT**：根目录垃圾（`cb-sidebar.js`、`scan.tmp`）处置；context-retrieval 未提交改动分批入库；`.gitignore` 补模式。

| AC | oracle | 负例 |
|---|---|---|
| AC-09a `git status --short` 无根目录垃圾 | 输出 | 垃圾再入库 |
| AC-09b context-retrieval 系列分批提交，每批附无行为变更声明 | 提交记录 | 48 项改动继续滞留 |

**2026-12-06 完成（R2.9）**：根级垃圾文件 `cb-sidebar.js`（272KB 压缩的 CodeBuddy 文档侧栏 dist bundle）与 `scan.tmp`（27KB 压缩 JS）实证被误提交进 ec26ca12（context retrieval 提交，commit message 的「shells cleanup」条目）——`git ls-files` 实证跟踪状态而 `git status` 干净（已提交故常规审查不可见），这正是 AC-09a 要防的形态。`git rm` 删除：根级垃圾清零、grep 实证零引用、测试不受影响（3334 pass/0 fail）。AC-09b（context-retrieval 未提交改动分批提交）：git status 除本次删除外干净——该风险项随 ec26ca12 提交已消解。

**2026-12-06 补充（R2.17）**：WHAT 第三项「`.gitignore` 补模式」落地——双层防线防「垃圾再入库」（AC-09a 负例）：(1) `.gitignore` 增根级 scratch 模式（`/*.tmp`、`/*.log`）——`git add` 直接拒绝；(2) commit-msg hook 增根文件守卫（`validateStagedRootFiles` + `ALLOWED_ROOT_FILES` 白名单，当前根级合法文件全列）——暂存区出现白名单外的根文件即拒提交。端到端负例实证：`git add -f scan.tmp` 后真实提交流程被 hook 拦下（输出 block）；白名单内文件（package.json/.gitignore）正常入库。单测 +3 例（白名单内过、白名单外拒、空列表过）。

**2026-12-06 复核（R2.18）**：REQ-10 四工件复验——commit-msg（含根守卫）、pre-push（假 npm 失败 → exit 1，AC-10b 负例再实证）、hooks:install（幂等，重复运行不报错）、hooks:check（CI 步骤在 .github/workflows/ci.yml:29）。全量套件 3350 pass / 0 fail。AC-10a/b/c 均满足，无遗留。

### 3.10 REQ-10：L2 本地门禁挂载（基建，2 天）

**WHAT**：新建 commit-msg hook（分轨格式 + trailer 校验）与 pre-push hook（引用链 lint + 纯单元测试）；一键挂载脚本；CI 校验 hooks 已挂载（§7.2 机器强制）。

| AC | oracle | 负例 |
|---|---|---|
| AC-10a 违规提交（无 Task-Id trailer）被本地 hook 拦截 | hook 输出 block | 违规提交入库 |
| AC-10b pre-push 跑 `npm test` 失败即拒绝 push | push 被拒 | 失败仍 push |
| AC-10c CI 校验挂载状态，脚本一键安装 | 安装脚本 + CI 步骤 | hooks 不随克隆传播且无检测 |

**2026-12-06 完成（R2.12）**：四个工件。(1) commit-msg hook（`scripts/hooks/commit-msg` + 校验模块 `commit-msg-validate.mjs`，11 例单测）：三轨校验——代码轨（首行 `<任务号> <type>(<scope>): <描述>` + `Task-Id: R\d+\.\d+` + `Spec-Ref`，且 Task-Id 与首行任务号一致——单任务关联）、文档轨（`Spec-Id:` 且禁带 Task-Id）、豁免轨（无 trailer + 一行无行为变更声明，中英文均认）；系统提交（Merge/Revert）放行。(2) pre-push hook：`npm test` 失败即拒（AC-10b）。(3) 一键挂载 `npm run hooks:install`：`core.hooksPath` 指向 scripts/hooks——hooks 随仓库传播（相比 .git/hooks 拷贝方案，新克隆自带门禁），幂等。(4) CI 挂载校验 `npm run hooks:check` 入 ci.yml：验证仓库级挂载（hooks 文件 + 安装器 + exec 位，POSIX 强制——CI 在 ubuntu；Windows 文件系统不存 exec 位故本地跳过）。AC-10a 实证：违规提交（Task-Id 与首行不一致）被本地 hook 拦下 exit 1，修正后入库（100755 exec 位随提交传播）；AC-10b 实证：假 npm 失败 → pre-push exit 1；AC-10c：安装脚本 + CI 步骤齐。

---

## 4. 门禁挂载（现有 CI → Gate 映射）

| Gate | 挂载 | 现状 |
|---|---|---|
| G4-01/03/04 提交分轨、trailer、单任务关联 | commit-msg hook（REQ-10 已挂载）+ CI `hooks:check` | 已具备 |
| G4-04/05 单元测试全绿、静态检查零错 | `npm test` + `npm run lint`（CI 已有） | 已具备 |
| G3-02/03/04 AC 关联、孤立 AC、依赖无环 | REQ 登记表（本文档 §1）+ 依赖 DAG | 本文档即工件 |
| G5-01/02 满射维持、回归三轮全绿 | `npm test` 连续三轮全绿（口径：默认三轮，计划标定） | 命令已具备，轮次纪律新增 |
| G5-06 安全扫描 | `npm run check:ownership` + `drift:sdk` | 已具备 |
| G5-08 收官一致性审计 | 每 REQ 收官时：计划文档 ↔ 提交号 ↔ `results/` 证据交叉核对 | 流程新增 |

---

## 5. 提交与追溯（§8.1 分轨）

格式：`<任务号> <type>(<scope>): <描述>`

| 轨道 | 示例 | trailer |
|---|---|---|
| 代码轨 | `R2.1 refactor(lib): extract AgentSessionWrapper to lib/session/wrapper.ts` | `Task-Id: R2.1` + `Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1` |
| 文档轨 | `R2.9 docs(docs): record scan-layer data flow diagram` | `Spec-Id:`（禁带 Task-Id） |
| 豁免轨 | `R2.6 chore(lib): remove dead session-scan module` | 无 trailer + 一行无行为变更声明 |

行为变更的代码与规格变更同批次原子提交（§8.2）；纯重构附声明（§2.3 豁免条款）。

---

## 6. 证据层

- `results/R2.<n>/`：命令、输出、提交号、指纹；一次性追加，禁止改写（§4.1）；
- 证据入库同批更新 REQ 登记表状态行（§8.2 第 4 条机器强制由 REQ-10 的差集检查承接）。

**2026-12-08 G5-08 收官一致性审计（R2.22）**：对 §1 全部 10 条 REQ 做「计划文档 ↔ 提交号 ↔ `results/` 证据」三方交叉核对（抽查重跑：rpc-manager.ts 210 行、lib 无 hook 导入、drift 30/41/8、根目录干净、client-state 7/7 全过）。发现并修复四处：F1——REQ-08 行引用的 `results/R2.10/` 缺失（R2.12 提交误覆盖，从 `a76fa75d` 历史恢复原件）；F2——REQ-02 已完成但无证据文件（补 retroactive 证据）；F3——§3.3 的 R2.14 轮无证据引用（补 retroactive 证据）；F4——R2.13 增量无证据（补 retroactive 证据）。其余各 REQ 的提交号与证据路径全部在位。审计证据 `results/R2.22/evidence.md`。

---

## 7. 度量（§10，命令自动采集）

| 指标 | 口径 | 采集 |
|---|---|---|
| Gate 一次通过率 | G4/G5 首次通过 ÷ 执行总次数 | CI 记录 |
| 语料执行率 | 已注册且执行 ÷ 语料全集（基线 100%） | `npm test` 统计 |
| 回归收敛轮次 | 连续全绿所需轮次 | 逐轮记录 |
| 缺陷归因分布 | A/B/C 占比 | `results/` 缺陷单 |
| 指纹/满射拦截次数 | block 计数 | CI |

---

## 8. 残余风险清单（G5-05，逐条有处置）

| 风险 | 处置 |
|---|---|
| REQ-01 拆分窗口撞上不可预判的上游合并（fork-ownership 高风险模型场景） | 独立窗口 + 每步全量测试 + 合并后立即重跑 drift |
| SDK 每月升级，直接 import 的破坏面短期无法归零（2026-12-08 实测 27 个文件） | REQ-03 持续压降 + runbook 四项门禁 |
| `globalThis` 单进程假设在桌面多窗口场景无机制级保障 | REQ-05 清单化 + ADR 0008 触发条件监控 |
| REQ-02 与 REQ-01 同周动事件语义两端 | 执行顺序约束：不同周 |
| AGENTS.md 被 `next dev` 自动改写，SDD-Plus §3.3 结构对齐受限 | 差异留痕（§0），实质内容已具备 |
| context-retrieval 48 项未提交改动在 REQ-09 完成前污染 drift 度量 | REQ-09 首批提交 |

---

## 9. 明确不做（沿用旧计划，裁剪留痕）

| 不做 | 理由 |
|---|---|
| 为降行数搬移 upstream-owned 渲染代码 | `fork-ownership.json`「clean merge 但语义错」 |
| 引入 DI 容器 / 状态机库 / schema 库 / 数据库 | TS 联合 + 纯函数 + `node --test` 足够 |
| 拆后端进程 / worker | 单用户本地场景 |
| 拿到基线前动同步 fs 路径 | F3 实测非瓶颈 |
| 无触发条件切割上游 / vendored SDK | 旧计划分支策略阈值未达，目标 L1 |
