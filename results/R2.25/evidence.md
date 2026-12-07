# R2.25 — REQ-08 收官 triage：rpc-manager.test.mjs 接线处置 + 9 个小文件标注

**日期**：2026-12-08
**Task-Id**：R2.25
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.8（AC-08a）

## rpc-manager.test.mjs triage（19 处源码读取）

**转行为断言（2 处）**：

1. **"reloading a session invalidates the models cache"**——原读 session.ts 的 reload case 断言 `inner.reload()` + `invalidateModelsCache()` 接线。改为真实会话驱动：SessionManager.create + startRpcSession → loadModelsWithCache 计数器预热（两次读取一次加载）→ `session.send({type:"reload"})` → 再读计数 2（reload 失效了缓存）。
2. **"clone copies the requested leaf into a child session"**——原读 session.ts clone handler 断言 6 条 match。改为端到端：真实会话（user + assistant 消息）→ `session.send({type:"clone"})` → 返回 `{cancelled:false, newSessionId}` → sessions 目录最新 jsonl 子文件含克隆分支（["source prompt","source reply"]）。踩坑留痕：user 消息 content 是字符串、assistant 是数组——提取需两者兼容。

**保留接线（17 处，全部补 REQ-08 保留原因注释）**：completionNotificationSuppressed 路由接线（驱动需浏览器通知管线）、teardown 优雅关停四路径（wrapper/路由/命令分散）、new-session 路由构造期模型作用域、prompt 路由 promptAccepted 模式、exact prompt 负断言（Pi 0.86 对 state.systemPrompt 赋值抛错，扩展接线是唯一 oracle）、startup 不写全局默认（负断言）、headless TUI facade 与主题背景回退（构造参数即 oracle）、chat-only 边界持久化重建（行为由工具选择往返测试覆盖）、wrapper 注册扩展绑定（行为由 startup 集成测试覆盖）。

## 9 个小文件 triage（均为结构/分层/内容契约，无行为 oracle）

| 文件 | 读取内容 | 处置 |
|---|---|---|
| app-background.test.mjs（2） | native-theme.css 结构（backdrop-filter 只在 ::before、表面透明） | 保留：CSS 文件即工件，渲染检查是同一断言的更多动件 |
| desktop-api-contract.test.mjs（1） | 全部桌面路由的授权扫描 | 保留：逐路由驱动需签名桌面客户端 |
| fetch-timeout.test.mjs（1） | useAgentSession loadSession 切片 | 保留：客户端 hook 不可驱动 |
| instrumentation-node.test.mjs（1） | SDK import fire-and-forget（#964） | 保留：Next 启动结构不变量，进程内驱动越界 |
| network-exposure-warning.test.mjs（1） | package.json lan 脚本前置警告 | 保留：配置契约 |
| provider-api-key-route.test.mjs（1） | 路由走 apiKeyAuth + signal 转发 | 保留：驱动需凭证与 provider 往返 |
| rpc-manager-tool-exposure.test.mjs（1） | startup 读持久化工具选择 | 保留：暴露行为由 startup 集成测试覆盖 |
| mcp-command.test.mjs（2） | host/policy 共用 mcp-command 常量（分层） | 保留：识别行为由 mcpPromptPreparation 覆盖 |
| mcp-config-values.test.mjs（2） | 模块 types-only（分层）+ 常量同一性 | 保留：types-only 是分层断言；同一性已行为断言 |

## 验证

```
node --test lib/rpc-manager.test.mjs → 22 pass / 0 fail
npm test                              → 3351 pass / 0 fail（mcp-host 一例并行时序 flake，隔离与全量均绿）
npx tsc --noEmit                     → exit 0
npm run lint                         → 36 problems（main 基线）
npm run check:docs                   → 883 reference(s) resolve
npm run check:ownership              → every high-risk file covered or exempt
npm run drift:sdk                    → 27/39/8（不变）
```

源码读取榜：10 文件（rpc-manager.test.mjs 保留 17 处接线，均已标注保留原因；其余 9 个为契约/分层断言）。

提交：测试一批 + 证据与计划文档一批。

## 提交

- 测试（豁免轨）：`6a5c7a76`（10 文件）
- 证据与计划文档：`d21ca8e5`
