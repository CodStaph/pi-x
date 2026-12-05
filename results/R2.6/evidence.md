# REQ-06 证据（R2.6）：会话读取层收敛

**日期**：2026-12-06
**Task-Id**：R2.6
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.6

## 删除前的实证（「零活跃引用」声称的验证）

`lib/session-scan.ts`（增量会话扫描器：mtime+size 缓存、`scanAllSessions`、
`invalidateScannedSession`、`__piSessionScanCache` globalThis 缓存）声称零活跃引用。
grep 实证：

```
$ grep -rn "scanAllSessions\|invalidateScannedSession\|session-scan" lib app components hooks \
    --include="*.ts" --include="*.tsx" | grep -vE "\.test\.|session-scan\.ts"
(无输出)
```

生产代码零调用——模块仅被自己的测试文件（`lib/session-scan.test.mjs`，7 个用例：
SDK 兼容字段语义、mtime+size 缓存命中、invalidate 强制重解析、删文件/坏文件剪枝、
符号链接目录、extractTextContent）覆盖。`SessionManager.listAll()`（SDK）才是活跃读取路径。
删除安全。

## 删除与连带更新

| 文件 | 处置 |
|---|---|
| `lib/session-scan.ts` | 删除（git rm） |
| `lib/session-scan.test.mjs` | 删除（专属测试随模块） |
| `test/state-guards/global-keys.test.mjs` | 守卫清单移除 `__piSessionScanCache: "session-scan"` 条目 |
| `lib/context-retrieval/eval/golden-set.json` | 任务 `new-session-missing-from-sidebar` 的干扰项 `lib/session-scan.ts` 换为 `lib/session-data-cache.ts`（仍存在的 plausible-but-wrong 路径——「会话列表从数据缓存来」的直觉错误） |
| `scripts/doc-link-allowlist.json` | 收录 `lib/session-scan.ts`：merge-history.md 的合并史句 + 计划文档 §3.6 的删除目标句（两处均为历史记录） |
| `docs/agents/sessions.md` | 新增「Session read path — five layers and invalidation」章节 |

golden-set 的干扰项为何必须换：`golden-set.test.mjs` 断言「每个标注文件在本 checkout
存在」——删除后原干扰项使该断言失败。干扰项的任务语义（正确答案不该打开的路径）
保留，路径换为仍存在的同域文件。

## AC-06a：两命令全绿

```
$ npm test
ℹ pass 3325
ℹ fail 0
ℹ skipped 19

$ npm run check:docs
docs: 847 reference(s) resolve.

$ npx tsc --noEmit   （删除模块后的类型面补验）
（无输出，exit 0）
```

check:docs 的过程：`docs/agents/sessions.md` 的历史注记最初写成含路径指针，
checker 抓到——living 文档改写为不含指针的措辞（「an earlier incremental reader
… removed with REQ-06」）；两处历史记录（merge-history、计划文档）走 allowlist。

## AC-06b：五层数据流图（`docs/agents/sessions.md`）

```
disk (.jsonl files)
  ▼
[1] scanner — lib/session-reader.ts loadAllSessions()
  ▼
[2] reader cache — globalThis.__piSessionListCache { data, ts, generation }（TTL 30 s，coalescing promise）
  ▼
[3] data cache — lib/session-data-cache.ts（per session id，hover 预取）
  ▼
[4] view cache — 客户端 SessionSidebar.tsx fetch 状态（cwd 守卫，轮询快照为准）
  ▼
[5] revision — sessionListVersion 计数器（每次变更 bump，客户端轮询）
  ▼
浏览器侧栏行
```

每层失效条件成表（scanner：mtime+size 变化/增删文件；reader：本进程变更/TTL/force；
data-cache：文件重写经 generation bump；view-cache：fetch 解析或版本差异；
revision：每次列表变更 + 跨进程经 membership check）。跨进程注记：外部进程写的文件
对本进程缓存不可见——membership check（5 s 轮询）是跨窗口信号，这正是双服务器实测
（见 REQ-05 证据）中 B 无需推送即见 A 的行的机制。

**不合并活跃缓存层**（WHAT 的第三项）：REQ-06 只收敛读取层（删死代码 + 图文档化），
reader/data-cache/view-cache 三层各司其职（列表缓存 vs 单会话数据 vs 客户端视图），
合并会破坏各自的失效粒度——属 REQ-07 的并发语义范畴，未动。
