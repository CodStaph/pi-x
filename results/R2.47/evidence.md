# R2.47 — 桌面构建无法读取会话列表（/api/sessions 双重 gzip）

**日期**：2026-12-12
**Task-Id**：R2.47
**Spec-Ref**：无——热修复（lightweight path：单一根因 + 复现测试）

> 存量豁免不适用：本文件为新建，自 R2.41 起模板强制，三字段如下。

## 归因（§9.2，三字段必填）

| 归因类别 | 关联 AC | 发现阶段 |
|---|---|---|
| A 实现缺陷 | 无——性能优化 #731 与 Next 16.5.1 压缩管道不兼容 | P5 验证（用户报告 + Playwright 复现） |

根因链：`lib/json-response.ts`（#731，2026-09-11）手动 gzip ≥1KB 的 JSON 响应并设置
`Content-Encoding: gzip`；上游 v0.22.1 端口（R2.33–36，2026-12-12）把 Next 升到
16.5.1 后，Next 生产服务器**无视已有 Content-Encoding 再压缩一次**（16.3.8 会跳过
已编码的响应）。客户端只解一层，`res.json()` 拿到 gzip 二进制 → 侧栏 `loadSessions`
抛错 → "Could not load conversations"（`sidebar.loadFailed`）。仅影响用
`jsonResponse` 的路由（会话列表/详情），且只在编译后的生产构建出现——与
"新编译后的 agent 无法读取列表"完全吻合。

中间弯路（留痕）：先试 `compress: false`（让手动层成为唯一压缩层）——实测 Next 16.5.1
反而把 `Content-Encoding` 头剥掉（body 是 gzip 但无头，更没法解）。两条路都证明
手动层无法与 Next 的响应管道共存，最终删掉手动层，让 Next 做唯一压缩层。

## 验证

```
node --test lib/json-response.test.mjs lib/next-config.test.mjs \
  app/api/sessions/runtime-route.test.mjs → 14 pass / 0 fail
npx tsc --noEmit → exit 0
Playwright（Chromium）打编译后 standalone 构建 → 侧栏渲染出完整会话列表
  （Projects: pix / obscura / LangSysQuanta，含全部会话标题），无 console 错误
curl 复现修复前后：修复前 gzip(gzip(JSON)) + 单头；修复后单层 gzip，解码即 JSON
```

## 踩坑留痕

- standalone 的 `server.js` 内嵌序列化后的 next.config（`__NEXT_PRIVATE_STANDALONE_CONFIG`），
  改 `next.config.ts` 后必须重新 `next build` 才生效——拿旧 server.js 起服务会以为修复无效。
- 在 Pi 桌面应用 shell 里构建会因 `__NEXT_PRIVATE_*` 环境变量失败，构建前要 unset。
- 打包资源的 `.next-desktop` 是 prepare-desktop 的产物，发布流程重新生成；本次未动
  `src-tauri/resources/`（已安装应用继续用旧构建，行为正常）。

## 残余

- 发布时需重新跑 `npm run desktop:prepare`（prepare-desktop 会重建 server.js 与
  resources 树）再打包，用户侧生效。
- #731 的 dev 环境 gzip 收益消失（dev 本就不压缩，与 #731 之前一致）；生产由 Next 压缩。
