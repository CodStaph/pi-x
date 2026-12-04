# R2.8 — 全量套件时序 flake 治理（REQ-08 首个落地项，2026-12-04）

发现于 REQ-04（R2.4）验收期间：`npm test` 全量并行下 1–4 个测试随机失败，
失败集每次不同；单跑全部通过；`git stash` 对照证明与 REQ-04 改动无因果。

## 根因（两层）

1. **运行器过订阅**：`scripts/run-tests.mjs` 把 400+ 个测试文件以**无限并发**
   交给 `node --test`（每文件一个进程）。Node 24 实测确认多文件并发（两文件
   500ms sleep 总耗时 790ms < 串行 1000ms）。数百个 node + git 进程同时抢
   CPU，墙钟敏感断言随机竞争。实测数据：无限并发 → 间歇失败；
   `--test-concurrency=1` → 3321/0 fail 但 8m41s；`--test-concurrency=4` →
   3321/0 fail 且 2m48s。
2. **两个文件用真实墙钟断言时序**：`retrieve.test.mjs`（检索管线是预算驱动
   的——预算耗尽时排序**按设计**降级，测试未注入 API 已支持的 `now`/`limits`）
   与 `mcp-host.test.mjs`（`idleMs: 20` 的真实定时器 vs `delay(5)` 宏任务假设，
   观察到失败的测试 88ms 内就翻车）。

## 修复

- `scripts/run-tests.mjs`：并发绑定 `os.availableParallelism()`（核数，永不过
  订阅），`PI_TEST_CONCURRENCY` env 可覆盖（故意复现 flake 用）。
- `lib/context-retrieval/retrieve.test.mjs`：新增 `retrieveIn()` helper，
  25 个调用点统一注入 `now: () => 0`（冻结时钟——预算永不过期、计数 caps 仍
  生效；唯一的 `timedOut` 断言由 abort signal 驱动，与时钟无关）。测试语义
  从「负载下的排序」回归其本意「无负载排序」。
- `lib/mcp-host.test.mjs`：idle 测试 `idleMs: 20 → 200`（「断言尚未关闭」型
  断言获得 ~195ms 余量；`waitUntil` 2000ms 预算 ≫ idle 窗口）。同文件另外
  4 处 `idleMs: 20` **不动**——它们断言 `idleMs < delay(50)` 的快速触发，
  加宽会破坏语义。
- 产品代码零改动：预算降级是特性（context-retrieval.md 有完整测量史），
  不该为测试稳定性改产品行为。

## 验收

```
$ npm test                       # 烘焙后的默认（availableParallelism）
ℹ tests 3341  ℹ pass 3321  ℹ fail 0     real 1m56s

$ npm test -- --test-concurrency=1     # 串行对照
ℹ tests 3341  ℹ pass 3321  ℹ fail 0     real 8m41s

$ npm test -- --test-concurrency=4
ℹ tests 3341  ℹ pass 3321  ℹ fail 0     real 2m48s

$ node --test lib/mcp-host.test.mjs lib/context-retrieval/retrieve.test.mjs
ℹ tests 75  ℹ pass 75  ℹ fail 0

$ node --test lib/mcp-sign-in.test.mjs
ℹ fail 0
```

修复前对照（同一命令、无限并发）：retrieve/mcp-host/mcp-sign-in 三文件轮流
失败，失败集每次不同。修复后三轮全量零失败。
