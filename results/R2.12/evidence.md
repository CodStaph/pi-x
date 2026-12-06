# REQ-10 证据（R2.12）：L2 本地门禁挂载

**日期**：2026-12-06
**Task-Id**：R2.12
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.10（AC-10a/b/c）

## 工件

| 工件 | 位置 | 职责 |
|---|---|---|
| commit-msg hook | `scripts/hooks/commit-msg`（100755） | 三轨校验入口 |
| 校验模块 | `scripts/hooks/commit-msg-validate.mjs` | 规则（可单测） |
| 校验单测 | `scripts/hooks/commit-msg-validate.test.mjs` | 11 例 |
| pre-push hook | `scripts/hooks/pre-push`（100755） | `npm test` 失败即拒 |
| 一键挂载 | `scripts/install-git-hooks.mjs`（`npm run hooks:install`） | `core.hooksPath` 挂载 |
| CI 挂载校验 | `scripts/check-hooks-mounted.mjs`（`npm run hooks:check`） | 已入 ci.yml |

## AC-10a：违规提交被本地 hook 拦截（实证）

```
$ printf 'REQ-10 feat(scripts): mount local gates\n\nTask-Id: R2.12\nSpec-Ref: ... §3.10\n' > msg
$ scripts/hooks/commit-msg msg
[pi-web] commit rejected (code track):
  - Task-Id "R2.12" does not match the first line's task token "REQ-10" (one commit, one task)
bad-exit=1
```

首行任务号与 Task-Id 不一致（单任务关联被破坏）被拦；修正为
`R2.12 infra(gates): …` 后提交成功，且 hooks 以 100755 exec 位入库——
挂载随克隆传播。11 例单测覆盖：三轨通过样例、系统提交放行、AC-10a
（无 Task-Id 的代码提交）、任务号不一致、非 R-major.minor、文档轨带
Task-Id（轨混用）、豁免轨缺声明、首行格式违规、中文声明。

## AC-10b：pre-push 失败即拒（实证）

假 npm（exit 1）置于 PATH 最前：

```
$ PATH="/tmp/fakebin:$PATH" sh scripts/hooks/pre-push
[pi-web] pre-push: running npm test (AC-10b)...
shim: npm test FAILED
[pi-web] pre-push: npm test failed — push blocked (REQ-10 AC-10b)
pre-push-fail-exit=1
```

`--no-verify` 保留为逃生口（git 惯例）；CI 门禁仍对该 ref 运行。

## AC-10c：一键安装 + CI 校验

- `npm run hooks:install`：`core.hooksPath` 指向 `scripts/hooks`
  （幂等，重跑只再断言）；hooks 在仓库内，新克隆自带门禁——相比
  `.git/hooks` 拷贝方案解决了「不随克隆传播」；
- `npm run hooks:check` 入 `.github/workflows/ci.yml`（lint 之后）：
  验证仓库级挂载（hooks 文件 + 安装器 + exec 位）。exec 位检查 POSIX
  强制（CI 在 ubuntu）；Windows 文件系统不存 exec 位（git for Windows
  经 shebang 运行 hook）故本地跳过——平台差异的显式说明。

## 三轨规则（§5 的机器化）

| 轨 | 首行 | trailer | 校验 |
|---|---|---|---|
| 代码 | `<任务号> <type>(<scope>): <描述>` | `Task-Id: R\d+\.\d+` + `Spec-Ref: …` | Task-Id 与首行任务号一致；Spec-Ref 必须在 |
| 文档 | 同上 | `Spec-Id: …`（禁 Task-Id） | 带 Task-Id 即拒（轨混用） |
| 豁免 | 同上 | 无 | 必须有一行无行为变更声明（中/英） |
| 系统 | Merge/Revert… | — | 放行（生成消息） |

## 验证

```
npm test            → 3345 pass / 0 fail（+11 hook 校验单测）
npx tsc --noEmit    → exit 0
npm run check:docs  → 859 reference(s) resolve
npm run hooks:check → mounted
```
