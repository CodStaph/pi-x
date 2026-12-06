# REQ-09 证据（R2.9）：仓库卫生

**日期**：2026-12-06
**Task-Id**：R2.9
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.9

## 发现：根级垃圾文件已被跟踪

REQ-09 启动时的盘点：

```
$ ls cb-sidebar.js scan.tmp   （根目录存在）
$ git status --short          （干净——常规审查不可见）
$ git ls-files cb-sidebar.js scan.tmp   （两者均被跟踪！）
$ git log --oneline -1 -- cb-sidebar.js scan.tmp
  ec26ca12 feat: context retrieval — shadow extension, file index split…
```

两个文件是外部抓取的压缩 JS 垃圾（CodeBuddy 文档侧栏 dist bundle 与扫描
残留），被误提交进 context retrieval 提交（commit message 的「shells
cleanup」条目）。因为已提交，`git status` 永远干净——正是 AC-09a 要防的
形态：**垃圾不是「未提交」，而是「已入库且不可见」**。

## 处置

- `git rm cb-sidebar.js scan.tmp`（787 行删除）；
- 根级跟踪文件盘点：其余根级文件均为合法配置/文档（package.json、
  next.config.ts、AGENTS.md 等）——垃圾清零；
- grep 实证零引用（lib/app/components/hooks/test/scripts 均不引用）；
- 测试不受影响：3334 pass / 0 fail。

## AC 满足

- **AC-09a**：`git status --short` 无根级垃圾——删除提交后根级清零；
- **AC-09b**：context-retrieval 无未提交改动——git status 除本次删除外
  干净；该风险项（「48 项未提交改动污染 drift 度量」）随 ec26ca12 提交
  已消解。
