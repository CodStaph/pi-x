# REQ-08 第三项证据（R2.11）：快照与 emit 哨兵 → 行为断言

**日期**：2026-12-06
**Task-Id**：R2.11
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.8（AC-08a）

## 转换 1：完成通知抑制快照

**转换前**（哨兵）：

```js
const snapshotSource = registrySource.slice(
  registrySource.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
);
assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
assert.match(source, /export \{[\s\S]*?getCompletionNotificationSuppressedRpcSessionIds[\s\S]*?\} from "\.\/session\/registry";/);
```

匹配 registry 的函数体与 rpc-manager 的转出口——源码重排即失效。

**转换后**（行为）：`getCompletionNotificationSuppressedRpcSessionIds` 读
`globalThis.__piSessions`（registry 的注入面）——种入四个假 session：

| session | running | suppressed | 入选 |
|---|---|---|---|
| s1 | true | true | ✓ |
| s2 | true | false | ✗（未抑制） |
| s3 | false | true | ✗（未运行） |
| foreign-key（sessionId s1） | true | true | ✓ 以 s1 报告（Set 去重：sessionId 胜键） |

断言返回 `["s1"]`——语义（仅 running 且 suppressed、id 报告、Set 去重）全部行为化。路由字段的暴露（`completionNotificationSuppressedSessionIds: …`）保留为接线检查——薄胶。

## 转换 2：wrapper 的 emit 隔离

**转换前**（哨兵）：

```js
assert.match(emitSource, /for \(const listener of this\.listeners\)/);
assert.match(emitSource, /try \{\s*listener\(event\);/);
assert.match(emitSource, /catch \(error\)/);
```

**转换后**（行为）：`new AgentSessionWrapper({})`（假 inner——
`detectSessionCapabilities` 用 `in`/typeof 检查，空对象安全）+ 三个
onEvent 监听（其一抛错）：

- `emit({type:"agent_start"})` 不抛；
- 抛错监听被跳过（console.error 记录），不中止其余；
- 其余监听照收（`["agent_start", "second:agent_start"]`）。

## 保留的哨兵（及其理由）

- **wrapper 的 start() 空闲维护**（`IDLE_RESET_EVENT_TYPES.has(event.type)`
  门控 resetIdleTimer）：观察面是计时器——行为化需时序断言（空闲超时
  触发），正是首项 flake 治理要避免的形状。哨兵保留。
- **startup 编排顺序**（start.ts 的 resolve→create 序、builtins 展开点）：
  需假 SDK 工厂链（createAgentSessionServices…）——下一增量候选。
- **state.test.mjs 的命令接线**（prompt/bash/session 处理器驱动
  advancePhase）：处理器依赖 SDK prompt 链——假 host 不足以驱动。
- **架构边界哨兵**（facade 无 SDK 导入、add 面板无副本、派发表元数据）：
  非行为——REQ-04 的模块边界不变量，不该转。

## 结果

- rpc-manager.test.mjs：28 pass / 0 fail（三处 1:1 替换）；
- 全量：3334 pass / 0 fail；tsc exit 0；check:docs 通过。
