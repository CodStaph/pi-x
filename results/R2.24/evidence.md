# R2.24 — project-trust 哨兵转行为断言（REQ-08 任务 1）

**日期**：2026-12-08
**Task-Id**：R2.24
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.8（AC-08a）

## 转换前（源码读取断言，10 处 readFile）

`lib/project-trust.test.mjs` 两个测试全靠读源码断言接线：
1. "all project resource loaders and reloads enforce project trust"——读 7 个文件
   （start.ts、commands/session.ts、wrapper.ts、models 路由、skills-service、
   skills/install 路由、plugins 路由），11 条 assert.match 断言
   projectTrustReloadOptions/syncProjectTrust/projectTrusted 等接线存在。
2. "the trust API invalidates cached models and restricted runtimes"——读 3 个文件
   （project-trust 路由、start.ts、registry.ts），6 条 assert.match 断言
   trustProject/invalidateModelsCache/destroyRpcSessionsForCwd/
   hasBusyRpcSessionForCwd/trackStartingSession/realpathSync 接线存在。

## 转换后（三个行为测试，零源码读取）

1. **"a session in an untrusted project loads no project resources until trust is
   reloaded"**——端到端：临时 agentDir + 假 provider 起 RPC 会话（项目含
   `.pi/settings.json` 触发信任要求 + `.pi/extensions/probe.js` 写标记），
   未信任时扩展未执行、get_tools 无项目工具；`trustProject` 后发 `reload`
   命令，扩展执行、标记落盘。覆盖：start.ts 的三处 projectTrustReloadOptions
   接线、commands/session.ts + wrapper.ts 的 syncProjectTrust×2 接线。
2. **"the trust API refuses a busy project, then destroys its sessions and caches
   on success"**——驱动真实 POST 处理器：本地挂起 HTTP 服务当 provider 使会话
   run 保持活跃 → POST 返回 409 session-busy；destroy 后 POST 200、trust.json
   落盘、注册表会话被销毁、models 缓存失效（loadModelsWithCache 重跑计数
   2）。覆盖：路由的 trustProject/invalidateModelsCache/destroyRpcSessionsForCwd/
   hasBusyRpcSessionForCwd 接线 + start.ts trackStartingSession 与 registry
   realpathSync 的 cwd 追踪（destroy 找得到会话即证）。
3. **"the API routes honor project trust for skills, plugins and model
   enumeration"**——驱动真实 GET/POST 处理器（未信任 vs 信任）：models 路由的
   扩展工厂未运行→运行（models.json 缓存失效后）；skills 路由的项目技能未列出
   →列出；skills/install 路由未信任 403 拒绝；plugins 路由的
   projectResourcesLoaded false→true。覆盖：models/skills/install/plugins 四
   路由的信任接线。

## 过程留痕（测试基建踩坑）

- `SessionCommand` 字段是 `type` 不是 `name`；prompt 命令载荷是 `message`。
- 路由处理器可裸驱动（`new Request(...)`），但 Request body 是流——同一
  Request 复用第二次 POST 因 body 已消费返回 400，须每次新建。
- `@/` 别名导入需 jiti alias 映射到仓库根（lib/ 下为 `new URL("..")`）。
- 无 Origin 头的请求视为同源（带 Origin 反而触发跨源拒绝）。
- 浏览器 configured allowed roots 不含临时目录——用既有的
  `globalThis.__piAllowedRootsCache` 测试钩子注入。
- plugins 路由响应字段是 `projectResourcesLoaded`（非 projectTrusted）。
- models 路由走 `loadModelsWithCache`——信任变更后须 invalidate（与信任 API
  的行为一致）才重跑扩展工厂。
- install 路由的成功路径会跑真实 npx——只断言未信任拒绝（信任门接线），
  不跑 npx。

## 验证

```
node --test lib/project-trust.test.mjs → 27 pass / 0 fail
npm test                              → 3351 pass / 0 fail
npx tsc --noEmit                     → exit 0
npm run lint                         → 36 problems（main 基线，无新增）
npm run check:docs                  → 883 reference(s) resolve
npm run check:ownership             → every high-risk file covered or exempt
npm run drift:sdk                   → 27/39/8（不变，测试不计入）
```

提交：测试一批 + 证据与计划文档一批。

## 提交

`1d55e3e8`（测试文件 + 证据 + 计划文档同批——豁免轨首批消息被
commit-msg hook 拒（§5 格式），文件留 staged 态被文档批扫入；内容
与门禁结果不受影响）。
