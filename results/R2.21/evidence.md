# R2.21 — SDK facade 压降（REQ-03）：49/62/8 → 30/41/8

## 手段

类型导入收敛进 `lib/pi-types.ts`（纯类型镜像模块，运行时擦除，零耦合），
值导入收敛进既有/新建 lib 边界模块（`agent-dir.ts`、`model-runtime.ts`、
新建 `pi-ai-values.ts`）——与 R2.3/R2.14 同款手法，ESLint 保持 lib/pi/ 类型-only。

### pi-types.ts 新增再导出（26 个类型）

pi-coding-agent：`ExtensionAPI`、`ExtensionContext`、`ExtensionFactory`、
`InlineExtension`、`JsonAgentSessionEvent`、`LoadedMcpConfig`、
`LoadExtensionsResult`、`McpServerConfig`、`McpServerEntry`、
`McpTransportFactory`、`ModelRuntime`、`ModelScopeDiagnostic`、`ScopedModel`、
`SessionInfo`、`ToolDefinition`、`ToolExposure`
pi-ai：`Api`、`AssistantMessage`、`AuthEvent`、`AuthPrompt`、`Context`、
`Credential`、`Model`、`SimpleStreamOptions`

### 转换明细（19 文件脱 SDK）

| 文件 | 原来 | 现在 |
|---|---|---|
| mcp-add / mcp-config-read / mcp-entry-request / mcp-import / mcp-sign-out / mcp-transport（6） | McpServerConfig(McpTransportFactory) 类型直导 | pi-types |
| mcp-import-core | McpExposure + McpServerConfig | pi-types |
| mcp-host | CONFIG_DIR_NAME 值 + 7 类型 | agent-dir + pi-types（**整文件脱 SDK**） |
| agent-event-wire / artifact-guide-extension / exact-system-prompt | 各 1 类型 | pi-types（**整文件脱 SDK**） |
| model-catalog-refresh / provider-listing-runtime | ModelRuntime 类型 | pi-types（**整文件脱 SDK**） |
| model-scope | Api/Model/ModelRuntime/ModelScopeDiagnostic/ScopedModel 类型 | pi-types（值 resolveModelScopeWithDiagnostics 留） |
| enabled-models-runtime | Api/Model/ModelRuntime 类型 | pi-types（值留） |
| session-title | 5 类型 + getSupportedThinkingLevels/normalizeContext 值 | pi-types + **新建 pi-ai-values.ts** |
| subagent-extension | 4 类型 + Type 值 | pi-types + pi-ai-values（defineTool 值留） |
| provider-credential-store | Credential 类型 | pi-types（**整文件脱 SDK**） |
| builtin-extensions | 6 类型 + CONFIG_DIR_NAME | pi-types + agent-dir（值留） |
| project-command-env | 3 类型 + getAgentDir | pi-types + agent-dir（值留） |
| plugin-updates | getAgentDir | agent-dir（值留） |
| skills-service | getAgentDir | agent-dir（DefaultResourceLoader 值留） |
| model-runtime / model-discovery-auth / provider-usage | getAgentDir / ModelRuntime 复用边界 | agent-dir / model-runtime（边界自身留 SDK） |
| session-manager-access | SessionInfo 类型 | pi-types（SessionManager 值留——边界自身） |
| components/mcp-add-helpers / McpAddServer.tsx | McpServerConfig(McpExposure) 类型 | pi-types（**整文件脱 SDK**） |
| app/api/models/enabled | Api/Model/ModelRuntime 类型 | pi-types（SettingsManager 值留） |
| app/api/models/route | SettingsManager 类型 + getSupportedThinkingLevels 值 | pi-types + pi-ai-values（createAgentSessionServices 值留） |
| app/api/models-config/test | AssistantMessage 类型 + completeSimple 值 | pi-types + pi-ai-values（ModelRuntime 值留） |
| app/api/auth/login/[provider] | AuthEvent/AuthPrompt 类型 | pi-types（**整文件脱 SDK**） |

### 保留（值导入，属正当边界）

`mcp-read-only-policy.ts` 的 ToolInfo——SDK 的 sourceInfo 形状比 pi-types 的
结构联合精确（Pick<ToolInfo,...> 后访问 .path），留直导；其余值导入
（createAgentSessionServices、SessionManager、SettingsManager、
DefaultResourceLoader、defineTool、ModelRegistry、resolveModelScopeWithDiagnostics、
DefaultPackageManager、createBashToolDefinition 等）为各边界模块的正当成员。
`unsafeAssertions` 8 处不变（R2.14 已逐条核过均为正当逃逸口）。

## 验证

```
npm run drift:sdk   → 30/41/8（基线已 --update 同步为 2026-12-08）
npm test            → 0 fail（全量）
npx tsc --noEmit    → exit 0
npm run lint        → 36 problems（9 errors / 27 warnings，与 main 一致，无新增）
npm run check:docs  → 872 reference(s) resolve
npm run check:ownership → every high-risk file covered or exempt
```

提交：本批（代码）+ 证据与计划文档（docs）。

## 提交

- 代码：`d532816b`（35 文件）+ `2a4c9f1e`（补漏的两个 MCP 文件）
- 证据与计划文档：`54dc5a34`

（工作直接在 main 上进行，本增量未开 worktree。）
