# R2.45 — feat(scripts): 补齐 19 条存量 AC 的测试引用

**日期**：2026-12-12
**Task-Id**：R2.45
**Spec-Ref**：`docs/agents/sdd-plus-adoption.md` §度量基线（AC-S05a 后续）

## 归因（§9.2，三字段必填）

| 归因类别 | 关联 AC | 发现阶段 |
|---|---|---|
| 无——非缺陷修复（基线清理） | — | P4 实现 |

## 验证

```
node --test test/merge-guards/architecture-remediation-acs.test.mjs → 16 pass / 0 fail
npm run check:ac                → 33 declared, 33 referenced, coverage complete（基线归零）
npm test                       → 3479 tests / 3460 pass / 0 fail
npx tsc --noEmit               → exit 0
npm run check:docs             → 1094 reference(s) resolve
npm run check:ownership        → every high-risk file covered or exempt
npm run drift                  → cosmetic 2212 / structural 18053
npm run drift:sdk              → 38/38/8（不变）
```

## 产物

- `test/merge-guards/architecture-remediation-acs.test.mjs`：15 条结构 AC 的机器断言（AC-01a/b/c/d、03a/b、04a/b、06a/b、07b、08a、09a/b、10b/c）
- `lib/session/client-state.test.mjs`：补 `// AC-02a:` 注释引用
- `lib/pi/events.test.mjs`：补 `// AC-02b:` 注释引用
- `hooks/useAgentSession.test.mjs`：补 `// AC-02c:` 注释引用
- `scripts/hooks/commit-msg-validate.test.mjs`：补 `// AC-10a:` 注释引用
- `scripts/ac-coverage-baseline.json`：19 条存量 AC 全部移除（基线归零，只减不增）

## 踩坑留痕

- git grep `--include` 在此 Git 版本不被识别（`error: unknown option`）——改用 fs 递归遍历 lib/**/*.ts 断言无 `@/hooks` import
- worktree 无 node_modules（ignored 目录不随 worktree 走）：`cmd /c mklink /J` junction 链接主检出 node_modules

## 残余

- 无：check:ac 基线归零，33 条声明 AC 全部有测试引用
