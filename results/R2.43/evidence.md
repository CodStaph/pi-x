# R2.43 — feat(scripts): AC 覆盖差集脚本 check-ac-coverage

**日期**：2026-12-12
**Task-Id**：R2.43
**Spec-Ref**：`docs/agents/sdd-plus-adoption.md` §AC 清单（AC-S03a/b/c）

## 归因（§9.2，三字段必填）

| 归因类别 | 关联 AC | 发现阶段 |
|---|---|---|
| A 实现缺陷（脚本三处 bug：expandToken 丢前缀、ACISH 未用、斜杠 token 前缀匹配） | AC-S03a | P4 实现 |
| B 规格缺陷（AC 编号形式 `AC-S01a` 超出解析器模式，规格先行未定义编号惯例） | AC-S03b | P4 实现 |
| 无——非缺陷修复 | — | — |

## 验证

```
npm test                → 3463 tests / 3443 pass / 0 fail / 20 skipped（含本任务守卫测试 5 pass + AC-S05a skip）
npx tsc --noEmit        → exit 0
npm run check:docs      → 1094 reference(s) resolve
npm run check:ownership → every high-risk file covered or exempt
npm run check:ac        → 33 declared, 14 referenced, coverage complete
npm run drift           → cosmetic 2212 / structural 18053 (89% structural)
npm run drift:sdk       → 38/38/8（不变）
```

## 产物

- `scripts/check-ac-coverage.mjs`：规格层（docs/agents/*.md + 整改计划）声明 ↔ 测试引用双射；fail-closed 畸形 token 硬报错；`--json` 供脚本化
- `scripts/ac-coverage-baseline.json`：19 条存量 AC 一次性基线（只减不增）
- `test/merge-guards/sdd-plus-structure.test.mjs`：结构类 AC 守卫（AC-S01a/b、S02a/b、S03a、S04a/b、S05a 引用齐备；AC-S05a 断言在 R2.44 落地前 skip）
- `package.json`：`check:ac` script
- `scripts/doc-link-allowlist.json`：移除 R2.40 登记的两条临时条目（文件已存在）

## 负例演示（AC-S03c，留痕）

```
注入 `AC-99xyz`（畸形）→ check-ac: 1 malformed AC token(s)，exit 1（fail-closed，AC-S03b）
注入 `AC-99a`（声明无引用）→ check-ac: 1 declared AC(s) no test references，exit 1
移除后           → check-ac: 33 declared, 14 referenced, coverage complete，exit 0
```

## 踩坑留痕

- worktree 无 node_modules（ignored 目录不随 worktree 走）：`cmd /c mklink /J` junction 链接主检出 node_modules 后方可跑 npm test；junction 本身 gitignored 不入库
- bash 双引号内嵌反引号会被当命令替换执行——向 markdown 追加含 `` `path` `` 的行必须用 write/edit 工具或单引号脚本
- expandToken 初版对 `AC-01a/b/c/d` 展开丢 `AC-` 前缀（生成 "b"/"c"/"d" 伪声明）；且 `AC-99xyz` 被前缀匹配成 `AC-99x`——负向断言 `(?![a-z])` 修复
- 移除 allowlist 条目后留尾逗号致 JSON 非法，check:docs 立刻拦截——编辑 JSON 后先跑 check:docs

## 残余

- AC-S05a 的 metrics.md 断言以 skip 存在到 R2.44 落地（保持"禁止带已知失败提交"）
- 存量基线 19 条 AC 的测试引用补齐不在本任务范围（属整改计划自身节奏）
