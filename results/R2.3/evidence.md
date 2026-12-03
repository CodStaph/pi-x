# R2.3 — REQ-03 SDK facade 补全（2026-12-04 本轮）

## 验收命令与输出

### `npm run drift:sdk`（AC-03a，棘轮只降不升）

```
$ node scripts/measure-sdk-boundary.mjs
SDK boundary (baseline 2026-12-03)
  sdkImportFiles         59  (baseline 77)  -18
  sdkImportStatements    70  (baseline 96)  -26
  unsafeAssertions       10  (baseline 25)  -15
```

基线已随降：`node scripts/measure-sdk-boundary.mjs --update` 写入 59/70/10
（`scripts/sdk-boundary-baseline.json`）。本轮无抬基线。

### `npm test`（AC-03b 之一）

```
ℹ tests 3341
ℹ suites 13
ℹ pass 3321
ℹ fail 0
ℹ cancelled 0
ℹ skipped 20
```

### `npm run drift` / `check:ownership` / `check:docs`（AC-03b）

- drift：无未登记漂移文件（`hooks/useDragDrop.ts`、`app/api/file-index/route.ts`、
  `lib/session-title.ts` 三处补录进 `scripts/fork-ownership.json`，附 reason + decisionLog）。
- check:ownership：every high-risk file is covered or explicitly exempt.
- check:docs：841 reference(s) resolve.
- `tsc --noEmit`：0 错误。`npm run lint`：无新增错误（`lib/session/transport.ts` 的 5 个
  `no-explicit-any` 在 HEAD 上即存在，本轮未触碰该文件）。

## 本轮改动清单

| 手段 | 文件 | 效果 |
|---|---|---|
| agent 目录值边界 facade | `lib/agent-dir.ts`（新） | 22 处 `getAgentDir`/`CONFIG_DIR_NAME` 直接 SDK import 收敛为 1。放 `lib/` 而非 `lib/pi/`：ESLint `no-restricted-imports` 禁止 `lib/pi/` import SDK（那里只做类型镜像） |
| `ThinkingLevel` 结构联合 | `lib/types.ts` + 8 个导入方 | default-preferences / model-scope / subagents / subagent-runtime / rpc-manager / wrapper / session-title / agent-new 路由脱 SDK |
| globalThis 槽位助手 | `lib/scheduled-tasks/global-slot.ts`（新） | events/index/run-index 三处 `globalThis as unknown as Record<symbol,…>` 收敛为一处 |
| flat image 块助手 | `lib/image-blocks.ts`（新） | ChatInput 1 处 + MessageView 2 处断言收敛为 0（联合类型 + `inlineImageFields()`） |
| 标题生成结构类型 | `lib/session-title.ts` | `TitleAgentSource`/`TitleAgentSource` 替 `AgentSession` 参数；auto-name 路由脱 SDK import 与断言 |
| facade 字段补齐 | `lib/pi-types.ts` | `AgentSessionLike.agent.state` 增 `messages`/`model`；agent 增 `streamFunction`（pi-agent-core `StreamFn`）/`getApiKey`/`transport`/`thinkingBudgets`/`maxRetryDelayMs`；`model` 放宽为 `Model<Api> \| undefined` |
| 其余断言消灭 | shared-stream（回退保留 DOM 失配断言）、runner、runtime、wrapper×2、session-reader、subagent-runtime、mcp-host、mcp-import-core | 见 `git diff`；mcp-import 两处因 `McpServerConfig` 联合类型保留 |

## 剩余 10 处断言（均为正当逃逸口）

1. `lib/builtin-extensions.ts` — codemode 扩展测试桩对象
2. `lib/mcp-import.ts` ×2 — `McpServerConfig` 联合类型的通用路径写入
3. `lib/pi/entries.ts` — facade 转换本身（+ 注释提及）
4. `lib/scheduled-tasks/global-slot.ts` — 收敛后的唯一 globalThis 断言
5. `lib/scheduled-tasks/shared-stream.ts` ×2 — DOM 事件处理器 `this` 绑定结构失配
6. `lib/session/wrapper.ts` — SDK `SessionManager` 私有 `flushed` 字段写入
7. `lib/session-liveness.ts` — dom-lib 下 `setTimeout` 返回 `number`，`unref` 防御性读取
