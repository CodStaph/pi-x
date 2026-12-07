# REQ-03 压降证据（R2.14，retroactive）

**日期**：2026-12-06（工作）/ 2026-12-08（G5-08 审计补档）
**Task-Id**：R2.14
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.3（AC-03a/b）

> Retroactive：G5-08 审计发现 §3.3 的 R2.14 轮叙事无对应证据文件。
> 提交 `64daa497` + §3.3 叙事补档；测量数字为审计时重跑实测。

## 提交

`64daa497` refactor(lib): ratchet down the SDK boundary — 59/72/10 → 49/62/8

## 变更（提交信息 + git show 实测）

- 类型经 `lib/pi-types.ts` 再导出：`McpExposure`、`ResourceDiagnostic`、
  `SettingsManager`、`AgentMessage`、`StreamFn`（5 个 importer 脱 SDK，含
  `lib/api-types.ts` 整体脱 SDK）
- `SlashCommandInfo` 改从 `lib/pi/session-commands.ts` 结构性接口导入
  （tools.ts 连值 import 一起消失）
- `SessionManager` 值调用收敛进 `lib/session-manager-access.ts`
  （`openSessionManager`/`listAllSessionInfos`，rpc-manager.ts 与 web-push.ts 脱 SDK）
- `session-tool-selection.ts` 的 `SessionManager` 参数结构化为 `SessionManagerLike`
- `shared-stream.ts` 两处 DOM 结构失配断言以接口 `any` 回调参数消除

## 测量（审计时重跑）

```
npm run drift:sdk → 49/62/8（R2.14 时点；2026-12-08 已压至 30/41/8，见 results/R2.21/）
```

## 审计复核（2026-12-08）

- 提交号在位 ✓；`lib/pi-types.ts`、`lib/session-manager-access.ts` 在位 ✓
- 剩余 8 处断言均为正当逃逸口（§3.3 叙事与 R2.21 审计一致）✓
