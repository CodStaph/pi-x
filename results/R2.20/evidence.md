# R2.20 — subagent spawn 哨兵转行为断言（REQ-08 收尾）

## 背景

R2.19 留存的最后一组 rpc-manager.test.mjs 哨兵——subagent **spawn 时**的文件写入
（SessionManager.create 的 parentSession 链接、appendCustomEntry SUBAGENT_META/RESULT）——
当时判定「驱动 spawn 需要模型回合」。R2.20 推翻：**模型回合不需要成功**。
spawn 流程（lib/subagent-runtime.ts start()）在模型回合**之前**写入 meta 条目、在
finally 中**之后**写入 result 条目；回合本身对不可达 provider 快速失败（连接拒绝），
run 以 failed 终止——条目照样落盘。因此整条 spawn 可端到端驱动。

## 驱动方式

与 R2.19 同一条技术：临时 agentDir（models.json 注册本地 provider），父会话经
真实 startRpcSession 启动并持久化；controller 按 start.ts 的 SUBAGENT_CONTROLLER
同款依赖接线（真实 registry、真实 startRpcSession 作 reopenSession），
`isBuiltInSubagentsEnabled: () => true` 显式开启（不污染全局默认）。
`controller.extensionRuntime.start({...})` → `await execution.completion`。

## 转换（lib/rpc-manager.test.mjs → lib/rpc-manager-startup.integration.test.mjs）

| 哨兵 | 行为断言 |
|---|---|
| `SessionManager.create(parent.cwd, undefined, {parentSession: parent.sessionFile})` | 子文件 header.parentSession === 父文件 |
| `appendCustomEntry(SUBAGENT_META_TYPE` | meta 条目存在，resourceSnapshot 精确匹配（tools=[read,bash,edit,write,grep,find,ls]、loadSkills/loadExtensions false、appendSystemPrompt 为 profile 系统提示） |
| `appendCustomEntry(SUBAGENT_RESULT_TYPE` | result 条目存在，version 1，status ∈ {completed, failed, aborted}（回合失败 → failed，条目仍落盘） |
| （附带）`dependencies.registerSession(inner, {...})` | 子 wrapper 注册进 registry（后续 get_subagent_result 可达） |

同批裁剪：rpc-manager.test.mjs 的「normal sessions restore persisted tool selections
before loading resources」——其 startup 断言已被 R2.19 集成测试行为覆盖，整组删除；
仅保留注册接线断言（beginExtensionBinding 的 chat-only 门控，无行为对应物），
改名为「wrapper registration binds extensions for every session but chat-only」
并标注保留原因。

## 验证

```
node --test lib/rpc-manager-startup.integration.test.mjs lib/rpc-manager.test.mjs → 28 pass / 0 fail
npm test                                                  → 0 fail（全量）
npx tsc --noEmit                                          → exit 0
npx eslint（改动两文件）                                   → 无问题
npm run check:docs                                        → 872 references resolve
npm run check:ownership                                  → every high-risk file covered or exempt
```

rpc-manager.test.mjs 的 startup 编排哨兵组至此**全部转换完毕**；文件剩余源码检查均为
接线级（exact-prompt 扩展接线、全局默认不写入、路由标记等），按 REQ-08 以保留原因
标注处置。REQ-08 信号在 rpc-manager 模块达成。

提交：本批（tests）+ 证据与计划文档（docs）。

本批提交：tests `4ab2ee9`，证据与计划文档随本批提交。
