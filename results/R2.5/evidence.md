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

### AC-05b 双进程隔离（可执行半）

```
$ node --test test/state-guards/dual-process.test.mjs
ℹ tests 2  ℹ pass 2  ℹ fail 0
```

两个进程各自只看到自己的 `__piProbe` 值；Symbol.for 键进程内共享、槽位不共享——正是
mcp-status / scheduled-task 注册表的形状。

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

## AC-05b 剩余的手动验证协议（未执行——需要 GUI + 两个服务器）

按 AC-05b 的手动场景，本环境无法执行（桌面 Tauri 应用 + 独立 `npx pi-web` 服务器 +
GUI 观察），记录协议供人工执行：

1. 启动桌面应用（一个端口）与 `npx pi-web`（另一个端口），指向同一 `~/.pi/agent`。
2. 在**桌面窗口**新建会话并跑一轮；确认 `npx pi-web` 窗口的侧栏：
   - 会话列表**不**显示桌面窗口的会话（各自注册表 + 各自增量扫描索引，ADR 0008 规则 1）；
     会话文件 flush 后经磁盘扫描出现（mergeSessionLists 的 runtime 行合并只覆盖本进程）。
   - `session_info_changed` 的 `sessionListVersion` bump 不会跨进程推送（running 广播
     只达本服务器连接的窗口）。
3. 反向：在 `npx pi-web` 跑一轮，桌面窗口同样看不到运行状态。
4. 通知：web-push 订阅存在各进程自己的 desktop/*.json；通知只达连接本服务器的窗口。
5. 并发写：两个进程同时编辑 settings.json（locked 类）——proper-lockfile 应串行化；
   models.json 类（atomic LWW）允许丢失一方更新但文件永不为半写状态。
6. 结论（通过/不通过 + 现象）记回本文件，REQ-05 才能标完成。

**已静态核实的相关面**：settings/auth/mcp 走 proper-lockfile（class 1）；models/agents/
desktop/scheduled/migrations 走 writePrivateFileAtomicSync（class 2）；sessions 与
runs.jsonl append-only（class 3）——由 `agent-dir-writers.test.mjs` 持续强制。
