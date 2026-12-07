# R2.19 — startup 编排哨兵转行为断言（REQ-08 第四项）

## 背景

R2.15 判定「startup 编排类哨兵需进程内假 SDK 链，转换不可行」。R2.19 推翻该结论：
**不需要拦截 SDK 工厂**——`getAgentDir()` 尊重 `PI_CODING_AGENT_DIR` 环境变量，
`createAgentSessionServices` 从 `<agentDir>/models.json` 构建 ModelRuntime。因此用
**临时 agentDir + models.json 注册本地 provider + auth.json 配置凭证**即可让真实
`startRpcSession` 端到端跑起来：services → 模型作用域解析 → 会话构造 → wrapper →
registry，全程真 SDK，无进程内拦截、无生产 DI 接缝（规则 2 不受触）。

## 转换（lib/rpc-manager.test.mjs → lib/rpc-manager-startup.integration.test.mjs）

删除的源码匹配哨兵（6 组）与其行为对应物：

| 哨兵 | 行为断言（新集成测试） |
|---|---|
| startup 在恢复模型前预载扩展注册 provider（services 先于 fromServices） | 真 startup 以目录内 provider 请求模型 → `get_state.model` 命中（作用域先于构造解析并传入） |
| 解析并传入 SDK 原生 enabled model 作用域 | 正例：作用域内 initialModel 生效；负例：作用域外 initialModel 被拒（`/not available in the enabled scope/`）；`allowInitialModelFallback: true` 回落配置默认 |
| 仅含会话消息的会话才延续（saved-model 恢复） | 正例：有 user message 的文件恢复其 model_change 的模型（压过请求）；负例：仅 model_change 无消息的文件用请求模型 |
| 只开一次现有文件且信任其 cwd | 传 `cwd` 参数 ≠ 文件 cwd → `wrapper.cwd` 仍为文件 cwd；同 id 二次 startup 返回同一 wrapper 实例 |
| 仅普通会话加载 codemode/tool-search/mcp 内建 | 普通会话 get_tools 声明 codemode+tool_search；chat-only（toolNames: []）get_tools 为空；subagent 文件（手建 pi-web:subagent 条目）仅快照工具激活且无内建 |
| 普通会话在加载资源前恢复持久化工具选择 | 文件内选择 [read,grep] → 激活集恰为二者；请求 toolNames: ["read"] → 激活 read 且条目写回文件（重开文件读回） |

保留（REQ-08 显式标注）：subagent **spawn 时**的文件写入（SessionManager.create 的
parentSession 链接、appendCustomEntry SUBAGENT_META/RESULT）——驱动 spawn 需要模型回合，
resourceSnapshot → startup options 的映射已由上述 subagent 行为用例覆盖。

## 验证

```
node --test lib/rpc-manager-startup.integration.test.mjs   → 5 pass / 0 fail
node --test lib/rpc-manager.test.mjs（裁剪后）            → 全绿
npm test                                                  → 3350 pass / 0 fail / 19 skipped
npx tsc --noEmit                                          → exit 0
npm run lint                                              → 无新增问题（9 errors 均为 main 既有：scheduled-tasks/shared-stream.ts、session/transport.ts）
npm run check:docs                                        → 871 references resolve
npm run check:ownership                                   → every high-risk file covered or exempt
```

提交：tests `7c1a2de`；证据与计划文档随本批提交。

本批提交：tests `7c1a2de0`，证据与计划文档 `3afe7d2d`。
