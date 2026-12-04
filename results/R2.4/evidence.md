# R2.4 — REQ-04 lib → hooks 分层倒挂（2026-12-04 本轮）

## 改动

- `lib/session/state.ts`：`AgentPhase` 类型下沉至此，与 `SessionPhase` 同处（带 doc 注释区分两种 phase 的语义：wrapper 侧服务端机器 vs 浏览器侧事件流驱动）。
- `lib/session/client-state.ts`：删除重复的本地 `AgentPhase` 定义，改为 `import type { AgentPhase } from "./state"`（原两份定义完全相同，hook 一份、reducer 一份）。
- `hooks/useAgentSession.ts`：删除本地定义，顶部 `import type` + `export type { AgentPhase }` re-export，hook 公共 API 不变。
- `lib/chat-phase-label.ts`：倒挂 import `@/hooks/useAgentSession` → `@/lib/session/state`（全仓唯一一处 lib → hooks 倒挂）。
- `eslint.config.mjs`：新增 `files: ["lib/**/*.ts"]` 块，`no-restricted-imports` 禁 `@/hooks/*`，与既有 `lib/pi/**` SDK 边界块同风格。

## 验收命令与输出

### AC-04a `grep -rn 'from "@/hooks' lib --include="*.ts"` 为空

```
$ grep -rn 'from "@/hooks' lib --include="*.ts"
$ echo $?
1
```

退出码 1（无匹配）。改前唯一命中：`lib/chat-phase-label.ts:1`。

### AC-04b ESLint 规则生效（临时违规文件验证后删除）

```
$ printf 'import type { AgentPhase } from "@/hooks/useAgentSession";\nexport type Probe = AgentPhase;\n' > lib/__lint-probe-req04.ts
$ node_modules/.bin/eslint lib/__lint-probe-req04.ts

D:\systool\Harness\pix\lib\__lint-probe-req04.ts
  1:1  error  '@/hooks/useAgentSession' import is restricted from being used by a pattern. lib/ must not import hooks; the dependency direction is hooks → lib. Move the shared type/helper down into lib/  no-restricted-imports

✖ 1 problem (1 error, 0 warnings)

$ rm lib/__lint-probe-req04.ts   # 验证后删除，探针文件不再存在
```

### `node_modules/.bin/tsc --noEmit`

```
（无输出，0 错误）
```

### `node_modules/.bin/eslint .`（前后对照，规则块零新增）

```
HEAD 配置:  ✖ 23 problems (5 errors, 18 warnings)
本配置:    ✖ 23 problems (5 errors, 18 warnings)
```

5 个 error 全部在 `lib/session/transport.ts`（`@typescript-eslint/no-explicit-any`），用 HEAD 配置单跑该文件同样报 5 个——既有问题，非本轮引入（REQ-03 提交说明中已记录同一事实）。

### `npm test`（相关子集全绿）

```
node --test lib/chat-phase-label.test.mjs lib/session/client-state.test.mjs
ℹ tests 11  ℹ pass 11  ℹ fail 0

node --test hooks/useAgentSession.test.mjs lib/session/state.test.mjs
ℹ tests 61  ℹ pass 61  ℹ fail 0

node --test lib/mcp-host.test.mjs
ℹ tests 51  ℹ pass 51  ℹ fail 0

node --test lib/context-retrieval/retrieve.test.mjs
ℹ tests 24  ℹ pass 24  ℹ fail 0
```

全量 `npm test` 在并行负载下出现 1–4 个失败，全部集中于 `lib/context-retrieval/retrieve.test.mjs` 与 `lib/mcp-host.test.mjs` 两个时序敏感文件（失败子测试每次不同、单跑均全绿）。对照实验：`git stash` 掉本轮全部改动后跑全量，HEAD 同样失败 1 个（retrieve.test.mjs 另一子测试）——既有 flake，与 REQ-04 无因果路径（本轮改动为纯类型下沉 + lint 配置，类型在 jiti 下运行时擦除）。**后续**：该 flake 类的根因（运行器无限并发过订阅 + 测试依赖真实墙钟）已在 R2.8 系统性治理，见 `results/R2.8/evidence.md`。

## 出口判据核对

- AC-04a grep 为空 ✓
- AC-04b 规则报错 → 删除探针后 lint 通过 ✓
- 无行为变更（纯类型搬迁 + 门禁规则），既有测试全绿 ✓
