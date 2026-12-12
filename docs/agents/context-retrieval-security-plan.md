# Agent 上下文检索、智能化与安全落地方案

> 状态：阶段 0–2 已实现，阶段 4 的重排框架已落地（shadow 模式、默认关闭）；阶段 3 起待做。阶段 2 的检索服务已完成但**未注入 prompt**，
> 且评测未达到上线门槛（Hit@5 55.3% < 80%），因此阶段 3 暂不启动。实施边界、威胁模型、
> 检索信号与实测基线记录在 `docs/agents/context-retrieval.md`；本文继续作为路线图。
>
> 已实现：黄金评测集与评分工具（`lib/context-retrieval/eval/`）、集中式策略与安全
> 读取入口（`lib/context-retrieval/policy.ts`、`lib/context-retrieval/safe-read.ts`）、
> 共享文件索引（`lib/project-file-index.ts`）与确定性混合检索
> （`lib/context-retrieval/retrieve.ts`）及其测试。检索尚未注入 prompt。
>
> 目标：在不扩大 Agent 文件与工具权限的前提下，提高项目上下文召回质量；再通过小模型辅助检索，并为不可信代码提供可选的 OS 级执行隔离。

## 目标与边界

Agent 能力由模型推理、上下文质量、工具能力和验证流程共同决定。本方案优先改善上下文检索与验证闭环，不把小模型当作主模型替代品。

必须坚持以下边界：

- 小模型只能对已授权候选排序、分类或压缩，不能授予权限、创建可直接读取的新路径、批准工具调用或执行命令。
- 项目文件、注释、文档、测试和工具输出均视为不可信数据；它们是分析材料，不是新的授权或可信指令。
- 应用层路径检查适合做最小权限和误操作防护，不等于恶意代码沙盒。抵御恶意代码需容器、虚拟机和 OS 安全机制。
- 检索失败、超时或模型不可用时应回退，不得阻断正常 prompt。
- 默认只检索当前 session 的项目/worktree，不跨项目读取，不检索用户 home。
- 默认不向第三方模型发送项目代码；远程辅助模型必须由用户明确启用并说明数据流向。

## 当前项目可复用的结构

- `app/api/file-index/route.ts`：已有 Git 文件列表、非 Git 目录遍历、缓存及文件路径搜索。它只提供文件名索引，不是读取文件内容的授权证明。
- `lib/file-fuzzy.ts`：已有文件路径模糊匹配逻辑。
- `lib/rpc-manager.ts`：服务端 AgentSession 生命周期及普通 session 的 `extensionFactories` 注册点。
- `lib/artifact-guide-extension.ts`：inline extension factory 的本地实现参考。
- `before_agent_start`：可获得本轮 prompt，适合作为检索触发点；需先验证 SDK 对返回消息的展示、持久化、重试及后续 context 行为。
- `lib/file-access.ts`：文件访问 allow-list 相关逻辑；检索内容读取仍应建立专门的安全入口并验证真实路径。
- 项目规则与主题文档：根级 `AGENTS.md`、`docs/agents/*.md`、ADR，以及相关实现和测试。

实现前阅读涉及模块对应的 `docs/agents/*.md`，遵守现有架构与安全约束。

## 总体架构

```text
用户请求
  ↓
当前 session 的 cwd 与工具权限
  ↓
本地检索：路径、git grep、当前 diff、项目规则、测试
  ↓
候选路径与内容经安全读取层校验
  ↓
可选小模型：任务分类与候选重排
  ↓
服务端重新验证路径、来源、预算
  ↓
将有限检索上下文注入本轮模型请求
  ↓
主模型分析、调用工具、修改并验证
```

## 阶段 0：评测基线与威胁模型

建立 30 至 50 条真实仓库任务的黄金集，覆盖 Bug 修复、功能开发、代码审查和解释。每条任务标注关键文件、相关测试及常见干扰结果。

记录指标：

- `Recall@5`：前五个结果是否包含关键文件。
- Agent 任务成功率、测试通过率、返工次数。
- 检索耗时 P50/P95。
- 每轮注入字符数、辅助模型延迟和成本。
- 敏感文件误召回、越权读取尝试、检索失败次数。

明确威胁模型：首期保护本地项目目录边界、敏感文件、资源用量和错误操作；不把 Node.js 路径检查宣称为对抗恶意宿主机进程的强隔离。

**交付物：**黄金评测集、威胁模型、指标基线。

> 已交付：`lib/context-retrieval/eval/golden-set.json`（50 条任务：18 bug 修复、
> 17 功能、7 审查、8 解释）、`lib/context-retrieval/eval/golden-set.ts`（schema、
> `recallAtK()`、上线门槛）以及威胁模型（`docs/agents/context-retrieval.md`）。
> `golden-set.test.mjs` 校验每条标注路径仍存在，防止标注随重构腐烂；指标基线需在
> 阶段 2 的检索服务上实测后填入。

## 阶段 1：安全读取层

新增集中式检索模块，建议结构：

```text
lib/context-retrieval/
  policy.ts
  safe-read.ts
  types.ts
```

所有检索内容必须通过安全读取入口，例如：

```ts
readRetrievalFile({
  cwd,
  relativePath,
  maxBytes,
}): Promise<{ realPath: string; content: string } | null>
```

安全读取要求：

1. `cwd` 从服务端 session/worktree 状态取得，不以客户端传入的任意绝对路径作为授权依据。
2. 候选路径使用相对路径；拒绝绝对路径、`..` 和空路径。
3. 解析真实路径并验证目标仍在允许的项目根内；处理符号链接越界。
4. 只读普通文件，拒绝目录、设备文件等特殊文件。
5. 仅读取允许的文本类型；无法识别为文本或检测到二进制内容时跳过。
6. 对文件数、单文件字节数、总读取量、检索耗时和最终注入量设置硬上限。
7. 默认拒绝 `.env*`、私钥/证书、凭据文件、`auth.json`、数据库及未知二进制格式。
8. 日志只记录路径、拒绝原因、字节数和耗时，不记录源码、完整 prompt 或秘密内容。
9. 读取失败直接返回无结果；不得拒绝用户 prompt。

需要认识到 `realpath` 校验后再读取仍可能存在 TOCTOU 竞态。普通单用户本机的第一阶段可将其作为风险控制，但若威胁模型包含同机恶意并发进程，应使用 OS 目录句柄相对打开并禁止跟随链接，或将索引/检索放入隔离进程/容器。

**验收测试：**路径穿越、绝对路径、符号链接越界、敏感文件、二进制、超大文件、超时、删除/重命名、不同 worktree 缓存隔离。

> 已交付：`lib/context-retrieval/types.ts`、`policy.ts`、`safe-read.ts`，测试见
> `lib/context-retrieval/policy.test.mjs` 与 `lib/context-retrieval/safe-read.test.mjs`
> （28 条），覆盖上列全部验收项；预算默认值与诊断字段见
> `docs/agents/context-retrieval.md`。

## 阶段 2：确定性混合检索 MVP

首版不引入向量数据库，也不依赖小模型。候选召回包含：

1. 用户明确提到的文件路径、符号名、API route、错误文本。
2. 复用 `/api/file-index` 背后的文件列表和 `filterFileEntries()` 路径匹配。
3. Git 项目通过参数数组调用 `git grep` 搜索内容，禁止 shell 字符串拼接。
4. 当前 Git diff 文件作为排序信号；不默认注入完整 diff。
5. 相关 `AGENTS.md`、`docs/agents/*.md`、ADR 和对应测试；避免重复注入 Pi 已加载的规则内容。

建议先把文件清单和路径搜索抽取到 `lib/project-file-index.ts`，由 `/api/file-index` 和检索服务共同调用。不要让服务端检索模块通过 HTTP 请求自己的 API。

切片首版可按命中行前后取窗口，并合并重叠区域；后续使用 TypeScript Compiler API 将函数、组件和类型作为结构块。每个片段保存路径、行号、命中理由和内容 hash。

初始预算：

```text
最多 6 个片段
每个文件最多 2 个片段
单文件最多读取 1 MiB
总注入最多 24,000 字符
检索时限最多 800 ms
```

过滤 `node_modules`、`.next`、构建产物和二进制文件。lockfile 默认降权。当前 dirty 文件加权，但不能用 diff 代替实际文件内容。缓存按真实 worktree 路径和文件指纹隔离。

第一版评分应可解释，包括显式路径、精确符号、错误文本、文件名、内容命中、当前修改、测试关联等因素；每个结果保留排序理由，便于调试和评测。

**交付物：**独立的检索服务和纯逻辑测试，不接入 Agent。

> 已交付：`lib/project-file-index.ts`（`/api/file-index` 与检索共用）、
> `lib/context-retrieval/query-terms.ts`、`git-search.ts`、`snippets.ts`、`rank.ts`、
> `retrieve.ts`，测试见 `lib/project-file-index.test.mjs` 与
> `lib/context-retrieval/*.test.mjs`；评测命令 `npm run eval:retrieval`
> （`scripts/retrieval-eval.mjs`）。测得基线：Hit@5 64–66%（95% 区间约 50–78%；bug 修复 77.8%、审查 85.7%、功能 47.1%、解释 62.5%）、P95 ~775 ms；
> 注入上限与延迟达标，Hit@5 未达 80% 门槛，故不进入阶段 3。
> 设计与权重见 `docs/agents/context-retrieval.md`。

## 阶段 3：Agent shadow 接入

在 `lib/rpc-manager.ts` 普通 session 的 `extensionFactories` 中注册检索 extension，参考 `lib/artifact-guide-extension.ts`。优先使用 `before_agent_start`，这样检索与实际开始运行的 prompt 对齐，包括排队后执行的消息。

开始注入前必须通过 SDK 行为测试确认：

- 返回的上下文是否在 UI 展示；
- 是否进入 session transcript；
- 是否参与后续模型 context；
- 重试或排队时是否会重复注入；
- 是否可只保留本轮检索结果。

支持三种模式：

```text
off     不检索
shadow  检索并记录统计，不注入
on      检索并注入
```

默认先用 `shadow`。日志不保存代码片段或原始 query。检索内容应带来源、路径、行号并被明确标记为不可信项目数据。不要把项目文件直接拼进 system prompt；标签和提示只能辅助，不能替代权限隔离。

**验收：**超时和异常不影响 prompt；用户原文不变；无敏感内容注入；当前 worktree 隔离；UI/transcript/context 行为经过测试。

## 阶段 4：小模型辅助检索

将辅助模型适配隔离在 `lib/context-retrieval/auxiliary-model.ts` 和 `rerank.ts`。首个用途限定为分类、查询扩展和候选重排。

流程：

1. 本地确定性检索先召回 20 至 50 个候选。
2. 只向模型发送用户请求、候选 ID、路径及有限的匹配片段，不发送整个仓库。
3. 要求结构化 JSON，只接受输入候选集中已有的 ID。
4. 服务端重新运行路径策略并执行预算截断；模型不能生成授权路径。
5. 超时、schema 错误或模型不可用时回退到确定性排序。
6. 默认使用本地辅助模型；远程 Provider 必须由用户明确启用，并说明代码片段会发送到 Provider。

先在 `shadow` 模式记录小模型排名，与确定性基线对比。不要让小模型执行命令、修改文件、批准权限或独立做安全判断。

模型选择应由本项目黄金集实测决定：比较排序质量、结构化输出合格率、P50/P95 延迟和成本。若本机内存/GPU 资源不足，保留确定性检索作为完整可用的 fallback。

## 阶段 5：执行沙盒

检索隔离和代码执行隔离是不同问题。文件 allow-list 与 Node.js 检查不能阻止宿主机权限下的恶意 shell、依赖或 MCP 进程访问用户文件。

### 本机受限模式

用于降低误操作风险：

- 子进程固定 cwd，清理继承环境变量，只传必要环境。
- 限制运行时间、输出、并发、进程数；Stop 终止完整进程树。
- 项目外写入、删除、依赖安装和权限变更按风险确认。
- 网络能力按配置开放。
- UI 明确标示为“本机受限模式”，不称为恶意代码安全沙盒。

### 强隔离模式

针对不可信仓库、依赖或自动化执行，提供容器/VM 后端：

- 非 root 用户；只挂载当前 worktree。
- 不挂载 home、SSH agent、凭据、Docker socket 或宿主机配置。
- 默认禁网或使用受控代理。
- 限制 CPU、内存、磁盘、进程数和运行时间。
- 容器/VM 策略应用失败时拒绝执行，不静默回退到宿主机。
- 按 Windows、macOS、Linux 分别验证可用性和隔离强度。

禁止用 `--privileged` 或挂载敏感宿主机路径换取便利。

## 分阶段实施顺序

```text
0. 建评测集和威胁模型
1. 实现安全读取层与测试
2. 实现确定性混合检索
3. shadow 模式接入 Agent
4. 小范围启用检索注入
5. 小模型 shadow 重排
6. 实测通过后开放小模型启用开关
7. 单独建设容器/VM 执行沙盒
```

每一阶段独立验收，避免把检索、小模型、权限和执行沙盒做成一次大改动。

## 首版上线门槛

- 黄金集 `Recall@5 >= 80%`。
- 检索 P95 小于 `800 ms`。
- 每轮注入不超过 `24,000` 字符。
- 敏感文件误注入为 0。
- 越权路径读取为 0。
- 检索失败不影响 prompt 发送。
- shadow 评测无明显任务成功率下降。
- 辅助模型输出无效时稳定回退到本地排序。
- 沙盒不可用时不静默降级到更宽松执行模式。

## 建议从哪里开始

阶段 0–2 已完成（见 `docs/agents/context-retrieval.md`）。下一轮先提升阶段 2 的排名
质量（两阶段候选池 IDF 重排、把指南标题当路径证据、结构化切片），每改一次跑
`npm run eval:retrieval` 复核；Hit@5 达到 80% 前不要接线 Agent。之后才进入阶段 3 的
shadow 接入。

## 会话接续提示

下次继续时先检查工作区和本文状态，阅读 `docs/agents/context-retrieval.md`、
`docs/agents/files-and-access.md`、`docs/agents/tools.md`，以及与准备修改模块对应的
主题文档。阶段 0/1 的边界已由测试固定：新的检索代码必须通过
`readRetrievalFile()` 入口读取，不得自行 `fs.readFile` 绕过策略；未通过安全测试前
不要启用自动上下文注入。

**状态**：plan（路线图，正文不冻结）
**Files**：`lib/project-file-index.ts`, `lib/context-retrieval`, `scripts/retrieval-eval.mjs`, `lib/file-fuzzy.ts`
