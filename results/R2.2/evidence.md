# REQ-02 证据（R2.2，retroactive）

**日期**：2026-12-04（工作）/ 2026-12-08（G5-08 审计补档）
**Task-Id**：R2.2
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.2（AC-02a/b/c）

> Retroactive：G5-08 收官审计发现 REQ-02 已完成但无 `results/R2.2/` 证据（§6 纪律缺口）。
> 本文件按提交与计划文档叙事补档，命令输出为审计时重跑的实测。

## 提交

- `e8a9b003` refactor(hooks): converge the event switch's remaining state cases on the client reducer
- `3b9df86e` merge: REQ-02 client state split (stage R2.2)

## 变更（git show --stat 实测）

```
hooks/useAgentSession.ts                  | 143 +++------------  （事件 switch 的 state case 收敛到 reducer 调用）
lib/session/client-state.ts               |  87 +++++++++--     （纯函数 reducer：applyClientEvent）
lib/session/transport.ts                  |  33 ++++---         （传输层外移：SSE 帧 → reducer 输入）
hooks/useAgentSession.events-086.test.mjs |  36 ++++--
hooks/useAgentSession.test.mjs            |  42 ++++-----
```

## 断言（AC-02a/b/c）

- AC-02a：reducer 表驱动测试全绿——`lib/session/client-state.test.mjs` 以事件表驱动
  `applyClientEvent`，覆盖 state 迁移与计数（审计时 `node --test` 重跑通过）。
- AC-02b：传输层不持有业务 state——`transport.ts` 只解析 SSE 帧并派发，无 state 字段。
- AC-02c：`hooks/useAgentSession.ts` 的事件 switch 收敛为对 reducer 的单点委托。

## 审计复核（2026-12-08）

- 提交号 `e8a9b003`/`3b9df86e` 在 git 历史中在位 ✓
- `lib/session/client-state.ts`、`lib/session/transport.ts` 在位 ✓
- REQ 登记表 §1 REQ-02 行状态「已完成」与提交一致 ✓
