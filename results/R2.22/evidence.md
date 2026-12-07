# G5-08 收官一致性审计证据（R2.22）

**日期**：2026-12-08
**Task-Id**：R2.22
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §5/§6（G5-08：计划文档 ↔ 提交号 ↔ `results/` 证据交叉核对）

## 审计范围与方法

对 §1 REQ 登记表全部 10 条的「状态 + 提交号 + 证据路径」三方交叉核对：
提交号经 `git log`/`git cat-file -t` 验在位；证据路径经 `ls results/` 验存在；
功能断言抽查重跑（REQ-01 行数、REQ-04 grep、REQ-03 drift、REQ-09 根目录状态）。

## 抽查（重跑实测）

| 断言 | 重跑 | 结果 |
|---|---|---|
| REQ-01「rpc-manager.ts 收敛为 210 行」 | `wc -l lib/rpc-manager.ts` | 210 ✓ |
| REQ-04「grep 'from "@/hooks' lib 为空」 | grep 重跑 | 零匹配 ✓ |
| REQ-03「drift:sdk ≤ 基线」 | `npm run drift:sdk` | 30/41/8 = 基线 ✓ |
| REQ-09「git status 无根目录垃圾」 | git status + ls 根级 | 干净 ✓ |
| REQ-02「reducer 表驱动测试全绿」 | node --test client-state.test.mjs | 7 pass / 0 fail ✓ |

## 发现与处置

### F1（已修复）：REQ-08 行引用的 `results/R2.10/` 不存在

R2.12 提交（`360d295f`）把 R2.10 的证据文件移动/覆盖进了
`results/R2.12/evidence.md`（git rename 检测为 0 变更，实际内容被替换，
R2.10 内容丢失）。REQ-08 行的证据引用悬空。

**处置**：从 git 历史（`a76fa75d:results/R2.10/evidence.md`）恢复原件，
重建 `results/R2.10/evidence.md`（55 行，内容与提交时一致）。

### F2（已修复）：REQ-02 已完成但无证据文件（§6 纪律缺口）

**处置**：按提交（`e8a9b003`/`3b9df86e`）+ §3.2 叙事补 retroactive 证据
`results/R2.2/evidence.md`；reducer 测试重跑 7/7 通过后写入。

### F3（已修复）：§3.3 的 R2.14 轮无证据引用

**处置**：补 retroactive 证据 `results/R2.14/evidence.md`（提交 `64daa497`
+ 叙事 + 测量）；§3.3 R2.14 段落补证据引用。

### F4（已修复）：R2.13 增量无证据

**处置**：补 retroactive 证据 `results/R2.13/evidence.md`（提交 `7f550ab6`
三合一 chore，按提交信息补档）；REQ-08 行证据引用补 R2.13。

### 核对通过项（无处置）

- REQ-01：`7b6e8afe`/`2ec45e46`/`02034735`/`0ac7297c` 全在位；`results/R2.1/` 在位 ✓
- REQ-03：R2.21 提交（`d532816b` 等 5 笔）在位；`results/R2.21/` 在位 ✓
- REQ-04：提交 `06db6191` 在位；`results/R2.4/` 在位 ✓
- REQ-05：`results/R2.5/` 在位（含 4 个协议脚本）✓
- REQ-06：`results/R2.6/` 在位 ✓
- REQ-07：`results/R2.7/` 在位 ✓
- REQ-08：R2.19/R2.20/R2.8/R2.11 证据在位；R2.10 已恢复 ✓
- REQ-09：`results/R2.9/` 在位 ✓
- REQ-10：`results/R2.12/` 在位 ✓
- REQ-02 提交号在位（F2 处置后证据补齐）✓

## 提交

- 恢复/补档证据：`results/R2.{2,10,13,14}/evidence.md`
- 审计证据：本文件；计划文档 §1（REQ-02/REQ-08 行）、§3.3、§6 同步

## 提交

`12a76d9f`（证据恢复/补档 + 计划文档同步同批）。
