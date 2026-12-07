# R2.23 — SDK facade 压降续轮（REQ-03）：30/41/8 → 27/39/8

## 手段

四个文件脱 SDK（类型经 pi-types 再导出、值经既有/新建边界）：

| 文件 | 原来 | 现在 |
|---|---|---|
| app/api/plugins/route.ts | DefaultPackageManager 值 + getAgentDir 值 + SettingsManager 值/类型 + PackageSource/ResolvedPaths/ResolvedResource 类型 | 类型 → pi-types；getAgentDir → agent-dir；DefaultPackageManager/SettingsManager → plugin-updates 再导出（该模块本就用这两个值，补 re-export） |
| lib/session-reader.ts | SessionManager 值 + getAgentDir 值 | SessionManager.open → session-manager-access 的 openSessionManager（别名导入避名冲突）；SessionManager 类型 → pi-types；getAgentDir → agent-dir（保留 `export { getAgentDir }` 再导出） |
| lib/session/commands/session.ts | SessionManager 值（open ×4） | openSessionManager（session-manager-access） |
| lib/skill-frontmatter.ts | parseFrontmatter 值 | 新建 `lib/sdk-frontmatter.ts` 值边界（pi 方言 frontmatter 解析器；与既有 `lib/frontmatter.ts` 的 js-yaml markdown 解析器区分） |

配套：`openSessionManager` 增可选 sessionDir 参数（原实现固定传 undefined；调用方传 sessionDir 的语义不变，不传的仍为 undefined）；pi-types 补 `PackageSource`/`ResolvedPaths`/`ResolvedResource`/`SessionManager` 再导出。

## 过程事故与修复（留痕）

1. 新边界初名 `lib/frontmatter.ts` 与既有 js-yaml 解析器**同名**，write 覆盖原件——git checkout 恢复后改用 `sdk-frontmatter.ts`。
2. session-reader 本地 `openSessionManager` 与导入同名冲突，sed 替换漏掉 fall-through 一处造成无限递归（models-config-store 7 例失败）——补 `openSessionFile` 别名并修正全部内部调用。
3. skill-frontmatter.test.mjs 以原生 .ts 导入加载模块，扩展名省略的导入在该加载器下不可解析——按仓库惯例（artifacts.ts 等）改显式 `.ts` 扩展。

## 验证

```
npm test            → 3350 pass / 0 fail
npx tsc --noEmit    → exit 0
npm run lint        → 36 problems（main 基线，无新增）
npm run check:docs  → 874 reference(s) resolve
npm run check:ownership → every high-risk file covered or exempt
npm run drift:sdk   → 27/39/8（基线已 --update 同步）
```

## 剩余（REQ-03 持续）

27 个直接 import 文件中：边界/镜像模块自身（agent-dir、model-runtime、pi-types、
pi-ai-values、pi-sdk-internals、session-manager-access、frontmatter 簇）、
composition root（session/start、wrapper、subagent-runtime、project-trust、
mcp-host、codemode-settings、enabled-models-runtime、mcp-test、
mcp-read-only-policy、model-scope、skills-service、mcp-import-cli、plugins
route 值、models 路由簇、export 路由、instrumentation-node）——继续压降属为
composition root 建边界，边际递减，不建议。

提交：代码一批 + 证据与计划文档一批。

## 提交

- 代码：`54e0825f`（9 文件）
- 证据与计划文档：`5e57a883`
