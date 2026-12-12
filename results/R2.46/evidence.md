# R2.46 — 保存 API Key 后重开设置显示未保存

**日期**：2026-12-12
**Task-Id**：R2.46
**Spec-Ref**：`docs/agents/models.md`（Auth and model config 一节；无既有 AC，热修复走轻量路径）

> 存量豁免：R2.41 之前创建的 evidence.md 不回填三字段（§4.2 存量不迁移）；
> 本模板自 R2.41 起强制。

## 归因（§9.2，三字段必填）

| 归因类别 | 关联 AC | 发现阶段 |
|---|---|---|
| C 规格缺失（pi-web 集成层） | 无——热修复 | P5 验证（用户报障） |

SDK 侧行为（pi ≥ 1.6.1）已在 AGENTS.md 留痕，但"pi-web 的 auth 路由以
`refreshOnCreate: false` 建 runtime，因此必须自己跑一次可用性刷新"这一
pi-web 侧要求从未被记录——升级到 1.8.0/1.9.1 后该缺口变成用户可见缺陷。

## 验证

```
node --test lib/provider-listing-runtime.test.mjs → 2/2 pass（修复后）
  移除修复行后同一测试 → 2/2 fail（复现报障：stored key 读成 configured:false）
node --test lib/provider-listing.test.mjs lib/provider-credential-store.test.mjs → 13 pass / 0 fail
npx tsc --noEmit → 0 错误
npm run lint → fail 0
npm run check:docs → 1094 references resolve
npm run check:ownership → every high-risk file covered
npm run drift / drift:sdk → 与基线一致（sdkImportStatements 38/38, unsafeAssertions 8/8）
npm run check:ac → 33 declared, 33 referenced
npm test → 3462 pass / 0 fail / 19 skipped
```

## 踩坑留痕

- 根因：`lib/model-runtime.ts` 自 pi 1.0.0 升级起以 `refreshOnCreate: false`
  建 runtime（避免建 runtime 时跑 catalog 刷新）。pi ≥ 1.6.1 起
  `getProviderAuthStatus()` 不再直接读 auth.json，而是读可用性快照
  （`snapshot.storedProviders` / `configuredProviders`），快照只在可用性
  刷新 pass 后才有内容。`/api/auth/providers` 从不触发该 pass，于是所有
  已存 key 一律报 `configured: false`——保存成功、重开设置仍显示"未配置"。
- 为什么既有测试没抓到：`lib/provider-credential-store.test.mjs` 用默认
  `refreshOnCreate`（即建 runtime 时跑 refresh），生产路径却显式关掉——
  测试与生产配置不一致。回归测试 `lib/provider-listing-runtime.test.mjs`
  按生产配置（`refreshOnCreate: false` + `allowModelNetwork: false`）建
  runtime，pin 住"存 key → listed configured: true → 删 key → false"。
- 修复点选在 `collectProviderListingInputs`（`lib/provider-listing-runtime.ts`）
  而不是建 runtime 处：该 adapter 是 `getProviderAuthStatus` 的唯一生产
  消费者，修复局部化、不给其余 `createModelRuntimeWithExtensions()` 调用点
  增加成本。pass 本身离线（`checkAuth` 本地解析凭证），不会触网。
- 密钥输入框不回显 key 是设计（write-only secret），报障可见的其实是
  "已配置"绿点 / Disconnect 按钮 / "Enter your … API key"文案消失。

## 残余

- OAuth 登录/登出路由（`/api/auth/login`、`/api/auth/logout`）不读
  `getProviderAuthStatus`，不受本缺陷影响；`/api/auth/api-key` 的
  POST/DELETE 只写/删凭证后靠 `onRefresh` 重拉列表，已由本修复覆盖。
- 若 SDK 将来给 `getProviderAuthStatus` 增加直接读凭证的路径，本修复的
  `getAvailable()` 调用仍无害（幂等刷新快照）。
