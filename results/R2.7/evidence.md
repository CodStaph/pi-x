# REQ-07 证据（R2.7）：多会话并发语义

**日期**：2026-12-06
**Task-Id**：R2.7
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.7

## WHAT 三部分落地

### 1. 并发维度进状态 reducer（`lib/session/state.ts`）

`SessionPhase` 的 prompting / compacting / branch-summary 三个阶段携带
`queued?: number`（排队提示的并发维度）：

| 信号 | 折叠 |
|---|---|
| `prompt-queued`（新，运行中接纳） | busy 阶段 → prompting/compacting/branch-summary 的 queued+1；idle 防御性 → admitted |
| `agent-start` | 消费一个排队（min 0） |
| `agent-end` / `compaction-end`（无 retry）/ `branch-summary-finished` | **保留**排队——排队提示在轮次/压缩/摘要后运行 |
| `prompt-settled` / `agent-settled` | 清空（一切 settle） |

接线（`lib/session/commands/prompt.ts`）：接纳时
`host.isRunning() ? prompt-queued : prompt-admitted`——运行中接纳走排队信号。

**过程中修掉的一个真 bug**：初版 compaction-end 忽略 queued——排队提示在压缩
期间到达、压缩结束时机器 settle 成 idle，而 flags 的 `pendingPromptCount > 0`
仍报 busy——正是文档警告的 wrongful-idle 方向（会触发误驱逐）。修复：
compaction-end 在 queued>0 时回到 prompting(queued)。

### 2. 通知去重语义测试化（`lib/web-push.ts`）

服务端去重：notifier 内存 `Map<sessionId, lastNotifiedAt>`，窗口
`PI_WEB_PUSH_DEDUP_MS`（默认 30s，0 禁用，invalid 回落 30s）。语义写进
environment 接口（`dedupWindowMs` 可注入——测试不等 30s）：

- 同一完成的重复信号（双回调、重连重发）在窗口内抑制；
- 真正的二次完成是新一轮（分钟级），过窗照发；
- 无订阅时不发送也不记去重（窗口未武装，后续订阅仍收通知）；
- 内存态不持久化——重复信号风险在本进程内。

浏览器侧：payload 的 tag `pi-session-complete:<sessionId>` 平台级合并（原有）。

### 3. busy 上限与回收策略（`docs/agents/state-authority.md`）

- Dimensions 表新增「Concurrency (queued prompts)」行；
- 新章节「Busy limits and reclamation under parallel sessions」：每个 wrapper
  自有机器与计时器（reducer 纯函数按会话、诊断按会话键——并行无串扰）；
  idle 超时（`PI_WEB_IDLE_TIMEOUT_MS` 默认 10 分钟，0 禁用）**仅回收非 busy
  会话**——排队提示、重试、压缩、分支摘要期间永不回收；回收阶梯（idle 超时 →
  Stop 的 forceShutdownOnIdle → 磁盘压力驱逐 → 处置规则）；双层去重说明。

## AC-07a：并发表驱动测试全绿

`lib/session/state.test.mjs` 新增（4 例）：

1. **排队计数折叠**：admitted → agent-start → 两次 prompt-queued →
   queued 2，agent-end 保留 2，agent-start 消费到 1，settle 清空；
2. **prompt-queued 从 idle 防御性当接纳**；
3. **排队期 compaction 保持 busy**（无误驱逐——排队会话在整个压缩期
   isBusy，idle 回收只会看到非 busy）；
4. **三会话并发表**：15 步交错信号驱动三台机器，各自轨迹只依赖自己的信号，
   全部收敛 idle（无串扰、无遗留 busy）。

`test/state-guards/web-push-dedup.test.mjs` 新增（5 例）：窗口内重复只发一次；
过窗再发（真二次完成）；三会话并行互不抑制（各发一次）；dedupWindowMs 0
禁用；无订阅不发且不记去重。

```
$ npm test
ℹ pass 3334   （3325 → 3334：+9 新例）
ℹ fail 0

$ npx tsc --noEmit   （exit 0）
$ npm run check:docs
docs: 856 reference(s) resolve.
```

## 哨兵适配（REQ-08 语境）

`state.test.mjs` 的接线哨兵 `/host\.advancePhase\(\{ type: "prompt-admitted" \}\)/`
改为匹配条件式调用 `/host\.advancePhase\(host\.isRunning\(\) \? \{ type: "prompt-queued" \} : \{ type: "prompt-admitted" \}\)/`——
接线检查的语义保留（prompt 处理器仍驱动机器），形状跟随实现。
