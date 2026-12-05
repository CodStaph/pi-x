# R2.5 — REQ-05 `globalThis` 状态清单落地（2026-12-04 本轮）

## 交付

1. `test/state-guards/`（新目录，与 merge-guards 同级、不同职责——README 说明分类）：
   - `global-keys.test.mjs`：`globalThis` 键登记清单（string 键 40 个 + Symbol 键 20 个 +
     协议键 2 个），扫描 lib/app/components/hooks 源码，新增键未登记即失败；清单陈旧（键已消失）
     也失败。
   - `agent-dir-writers.test.mjs`（AC-05a）：写入点清单——自识别写入者（引用 agent 目录 +
     原始写入原语）必须 ∈ 清单 ∪ {writePrivateFileAtomicSync / proper-lockfile 受认可通道}；
     清单 18 项带 ADR 0008 class 与理由；清单陈旧失败。
   - `dual-process.test.mjs`（AC-05b 可执行半）：双进程隔离验证。
2. 清单本身即文档：WRITER_INVENTORY 每项含 class（locked/atomic/append/surgical/create-once/
   atomic-inline）与理由；STRING_KEYS/SYMBOL_KEYS 每键带归属模块。

## 验收

### AC-05a 测试通过 + 负例逃逸验证

```
$ node --test test/state-guards/agent-dir-writers.test.mjs
ℹ tests 3  ℹ pass 3  ℹ fail 0

# 负例：向未登记的 agent-dir 引用文件注入原始写入
$ printf '\n// REQ-05 probe: writeFileSync(getAgentDir(), "x")\n' >> lib/project-file-index.ts
$ node --test test/state-guards/agent-dir-writers.test.mjs
✖ every self-identifying writer is registered or sanctioned
  lib/project-file-index.ts          ← 报警并指出文件
$ git checkout -- lib/project-file-index.ts   # 还原后
ℹ pass 3  ℹ fail 0
```

### globalThis 键清单（含负例）

```
$ node --test test/state-guards/global-keys.test.mjs
ℹ tests 4  ℹ pass 4  ℹ fail 0

# 负例：注入未登记键
$ printf '\nglobalThis.__piProbeKey = 1;\n' >> lib/models-cache.ts
✖ every globalThis string key is registered   ← 报警并指出 __piProbeKey
$ git checkout -- lib/models-cache.ts
ℹ pass 4  ℹ fail 0
```

### AC-05b 双进程隔离（已执行——HTTP 层）

`results/R2.5/dual-server-protocol.mjs` 启动两个真实服务器（A：`next dev`；B：构建产物
`next start`——正是桌面 launcher 运行的形状），共享一个 scratch agent 目录
（`PI_CODING_AGENT_DIR`，真实 `~/.pi/agent` 全程未触碰），种子化假 key + 最小
models.json（A 的会话首轮以 401 快速失败——隔离声称不需要一个成功的轮次）：

```
$ node results/R2.5/dual-server-protocol.mjs
PASS  A creates a session
PASS  A's own list catches up to its session (its own view) — scanner caught up
PASS  B's running set does NOT contain A's session
PASS  B's list shows A's session row
PASS  B's list shows A's session after the flush
PASS  B still does not see A's session as running
PASS  both concurrent default writes accepted
PASS  settings.json is complete JSON after concurrent writes
PASS  both servers read the same default back
PASS  both concurrent models.json writes accepted
PASS  models.json is complete after concurrent writes
11/11 checks passed
```

**实测行为发现**（比声称更强/更具体的证据）：

1. **运行集合隔离**：A 的会话在 A 侧进入运行集合（rpc 在途），B 的
   `/api/agent/running` 始终不含它——广播不跨进程，ADR 0008 规则 1 成立。
2. **会话列表各自节奏收敛磁盘**：B 的冷扫**立即**看到 A 新建的会话行；A 自己的
   列表（索引驱动）滞后数秒直到其扫描器追上——两个视图都收敛到磁盘，但节奏
   不同。这不是缺陷，是「各自增量索引」的直接后果。
3. **locked 类并发写**（settings.json，proper-lockfile）：两服务器同时写不同
   默认模型 → 文件完整 JSON、两服务器读回一致值——锁串行化成立。
4. **atomic 类并发写**（models.json，LWW）：两服务器同时写不同 provider →
   文件完整、恰好一个 provider 存活（后写者赢）——永不为半写状态成立。

**仍需人工的剩余步骤**（需要浏览器 GUI + web-push 订阅）：侧栏对上述响应的
渲染、浏览器收到的 SSE 帧（`session_info_changed`/`sessionListVersion` bump
不跨进程）、web-push 通知只达连接本服务器的窗口。协议与本次执行记录见
`dual-server-protocol.mjs` 头部说明与上表。

**已静态核实的相关面**：settings/auth/mcp 走 proper-lockfile（class 1）；
models/agents/desktop/scheduled/migrations 走 writePrivateFileAtomicSync
（class 2）；sessions 与 runs.jsonl append-only（class 3）——由
`agent-dir-writers.test.mjs` 持续强制。

### 全量套件

```
$ npm test
ℹ tests 3350  ℹ pass 3330  ℹ fail 0  ℹ skipped 20
```

（3341 → 3350：state-guards 新增 9 个测试。）

### 实施中发现的同族 flake（已修）

全量套件首轮出现 `retrieve.test.mjs` 的 guide-symbol 测试失败（reasons 缺
`guide-symbol`）。根因与 R2.8 同族但更深一层：主内容搜索的 520ms 上限
（`MAIN_SEARCH_CAP_MS`）是**真实子进程超时**（git grep 的 spawn timeout），
不是注入预算时钟能覆盖的——负载下 tiny repo 的 grep 也能超过 520ms，搜索超时
→ hits 空 → guide-symbol 不折叠。修复：`RetrieveContextOptions` 新增
`searchCapMs` 接缝（产品默认不变，测试抬高），该测试传 30s。tsc 0 错误，
retrieve 单跑 24/24。

### AC-05b 可执行半（机制）

```
$ node --test test/state-guards/dual-process.test.mjs
ℹ tests 2  ℹ pass 2  ℹ fail 0
```

两个进程各自只看到自己的 `__piProbe` 值；Symbol.for 键进程内共享、槽位不共享——正是
mcp-status / scheduled-task 注册表的形状。系统级行为见上一节的双服务器执行。
