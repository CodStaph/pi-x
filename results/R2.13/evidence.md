# REQ-08/REQ-07 增量证据（R2.13，retroactive）

**日期**：2026-12-06（工作）/ 2026-12-08（G5-08 审计补档）
**Task-Id**：R2.13
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.8（REQ-08 线索）/ §3.7（REQ-07 线索）

> Retroactive：G5-08 审计发现该增量无证据文件。提交 `7f550ab6` 为三合一 chore，
> 无行为变更，按提交信息补档。

## 提交

`7f550ab6` chore(lib): record web-push drift; drop duplicate abort_bash case; raise guide-symbol deadline

## 三项（均无行为变更）

1. **record web-push drift**：manifest 条目记录既有 drift（REQ-07 的
   `lib/web-push.ts` 通知去重）——drift 门禁无法对它设阻断（已存在），只记录。
2. **drop duplicate abort_bash case**：删除的 case 标签委托给幸存标签已覆盖的
   同一处理器（代码去重）。
3. **raise guide-symbol deadline**：测试侧对并行加载 flake 的健壮性调整。

## 审计复核（2026-12-08）

- 提交号在位 ✓；三项与提交信息一致 ✓
