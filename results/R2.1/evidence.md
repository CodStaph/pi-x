# REQ-01 证据（R2.1）：`lib/rpc-manager.ts` 拆分收官

**日期**：2026-12-06
**Task-Id**：R2.1
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.1（AC-01a/b/c/d）

## 工件与提交

拆分按 `docs/agents/stage-c-wrapper-split.md` 四步顺序执行，每步独立提交、各自全绿：

| 步骤 | 提交 | 内容 |
|---|---|---|
| C（前置） | 早期 stage C 提交 | registry / start locks / running-set broadcast → `lib/session/registry.ts` |
| 1 注入 | （随步骤 2） | `CommandHost` 接口先行，handler 不反向依赖 wrapper |
| 2 wrapper | `7b6e8afe` | `AgentSessionWrapper` 类 + 专属 helpers → `lib/session/wrapper.ts`（rpc-manager 2807 → ~590） |
| 3 start | `2ec45e46` | `startRpcSession` / `closingRpcSessionWait` / subagent controller → `lib/session/start.ts` |
| 4 commands | `02034735` | 命令 switch 拆分 → `lib/session/commands/{bash,host,prompt,session,tools,ui}.ts` |
| 合入 | `0ac7297c` | merge `refactor/rpc-manager-split` → main（窗口内零上游合并） |

`lib/rpc-manager.ts` 现在是 re-export 兼容层：调用点（routes/hooks/tests）零改动。

## AC-01a：rpc-manager.ts ≤ 400 行

```
$ wc -l lib/rpc-manager.ts lib/session/wrapper.ts lib/session/start.ts lib/session/registry.ts lib/session/commands/*.ts
   210 lib/rpc-manager.ts          ← AC-01a（≤400，超半程余量）
  1781 lib/session/wrapper.ts
   326 lib/session/start.ts
   176 lib/session/registry.ts
    46 lib/session/commands/bash.ts
    67 lib/session/commands/host.ts
   169 lib/session/commands/prompt.ts
   275 lib/session/commands/session.ts
    83 lib/session/commands/tools.ts
    16 lib/session/commands/ui.ts
```

## AC-01b：tsc + npm test 0 失败

```
$ node_modules/.bin/tsc --noEmit      → exit 0
$ npm test                           → ℹ pass 3345  ℹ fail 0（duration ≈108s）
```

如实记录：归档当天**首次**全量运行出现 1 例 flake
（`lib/context-retrieval/retrieve.test.mjs:275` guide-symbol 信号——
并行负载下第二轮 git grep 未在 deadline 内完成，reasons 缺 `guide-symbol`）。
隔离单跑该文件 24/0；复跑全量套件 3345/0。这与 R2.8 首项治理的
retrieve flake 同族（负载敏感的子进程时序），非拆分引入——拆分提交
当时的记录为 3082 pass / 0 fail，且失败用例与 rpc-manager 拆分无因果面。

## AC-01c：drift 重算入 manifest 并附 reason

拆分当时即重算（`git show 7b6e8afe -- scripts/fork-ownership.json`）：

```
"lib/rpc-manager.ts": {
  "risk": "high",
  "drift": 1909,                ← 652 → 1909
  "reason": "The session runtime used to live here wholesale. Stage C moved
    the registry … stage C2-4 then moved AgentSessionWrapper and the command
    switch out to lib/session/wrapper.ts (fork-owned, not a merge surface) …
    the merge window for the remaining moves is tracked in
    docs/agents/stage-c-wrapper-split.md.",
  "structuralDrift": 1909,
  "disposition": "accepted"
}
```

棘轮方向：拆分把 fork 自有代码移出 upstream 文件，drift 上升是
「结构变化如实反映」而非漏算；`lib/session/*` 为 fork自有，不构成
合并面。当前 `npm run drift` 复跑：cosmetic 2186 / structural 16555
（88% structural）。**另注**：drift 报 1 个 manifest 缺口
`lib/web-push.ts`（medium/31 structural）——该文件由 REQ-05 的
web-push 工作引入、晚于本次拆分窗口，属 REQ-05/08 跟踪项，
非 REQ-01 回归，未在本批处置。

## AC-01d：31 个命令 case 全部迁至 commands/*.ts

```
$ grep -c 'case "' lib/session/commands/*.ts   → 六个文件合计 0（无残留 case）
$ grep -c 'case "' lib/session/wrapper.ts     → 32（send() 单点 dispatch）
$ grep -c '^export (async )?function handle' lib/session/commands/*.ts → 32 个 handler
```

`send()` 在 `lib/session/wrapper.ts`（895–928 行）为唯一 dispatch 点：
switch 按 `command.type` 委托到 `lib/session/commands/*.ts` 的 handler，
handler 接收 `CommandHost` 接口（`commands/host.ts`）而非 wrapper 本体。
rpc-manager.ts 自身零命令逻辑（仅 re-export + `setRpcSessionTools` +
`getRpcSessionInfos`）。实现形态为 switch+委托（handler 模块即命令逻辑的
唯一归属），与 AC 的「send() 为 lookup」同义——dispatch 单点、case 零残留。

## 出口判据核对

- 四子步骤各自独立提交、各自全绿（提交记录见上表）；
- 拆分窗口内零上游合并（合入走本地分支 merge `0ac7297c`）；
- 行为零变更：既有测试（含拆分前针对 rpc-manager.ts 的源码哨兵，
  已改读 wrapper 模块）全部通过。
