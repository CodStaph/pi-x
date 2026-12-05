# REQ-08 第二项证据（R2.10）：get_tools 哨兵 → 行为断言

**日期**：2026-12-06
**Task-Id**：R2.10
**Spec-Ref**：`docs/architecture-remediation-plan.zh-CN.md` §3.8（AC-08a：某模块哨兵可全部删除且行为断言全绿）

## 转换前（哨兵）

```js
test("get_tools preserves the SDK tool definition fields", async () => {
  const source = await readFile(new URL("./session/commands/tools.ts", import.meta.url), "utf8");
  assert.match(source, /\.getAllTools\(\)/);
  assert.match(source, /\.\.\.t,/);
  assert.match(source, /active: active\.has\(t\.name\)/);
});
```

匹配源码接线：handler 调用 `.getAllTools()`、展开 `...t,`、计算 `active`。源码一旦以
等价方式改写（如 `for` 循环替代 `.map`），哨兵无声失效——回归逃逸面。

## 转换后（行为断言）

假 host（inner 回答三个 SDK 读取：getAllTools / getActiveToolNames /
agent.state.tools）真调用 `handleGetToolsCommand`，断言返回形状：

1. **SDK 字段透传**：name / exposure / parameters / sourceInfo 原样到达——
   「保留 SDK 工具定义字段」的行为含义；
2. **hidden 过滤**：exposure "hidden" 的工具被 withdraw（不在返回里）；
3. **declared 描述胜**：agent.state.tools 里的声明描述覆盖工具自带描述
   （prepareLoadload 重写的场景）；
4. **active 计算**：activeToolNames 集合决定 active 标记；
5. **declarationHidden**：`_hiddenDeclarations`（codemode "only" 模式）标记。

三个场景（正常 / 无声明 / 声明隐藏）覆盖全部分支。

## 结果

- `lib/session/commands/tools.ts` 的哨兵自此**全部删除**，行为断言全绿——
  AC-08a 在该模块达成；
- rpc-manager.test.mjs：28 pass / 0 fail（哨兵与行为测试 1:1 替换，套件总量不变）；
- 全量：3334 pass / 0 fail；tsc exit 0。

## 盘点：哨兵分布（本次增量后的剩余面）

| 文件 | 哨兵数 | 可转性 |
|---|---|---|
| `lib/rpc-manager.test.mjs` | ~85（startup 编排顺序、wrapper 接线、registry 转出口） | startup 接线转换需假 SDK 工厂链（createAgentSessionServices…），wrapper 接线需真 AgentSession——留待后续增量 |
| `lib/session/state.test.mjs` | 15（shadow-mode 接线） | 部分可转（命令处理器接线可用假 host 断言 advancePhase 收到的信号），wrapper 本体接线需真 SDK |
| `lib/pi/session-commands.test.mjs` | 13（wrapper send 派发表、路由接线） | 派发表是架构元数据（REQ-04 模块边界），非行为 |
| `lib/project-trust.test.mjs` | 31 | 多为「源码无某模式」的架构不变量 |
| `lib/pi/entries.test.mjs` | 3 | 模块边界（facade 无 SDK 导入）——架构哨兵，非行为 |
| `lib/mcp-config-values.test.mjs` | 1 | 「add 面板无副本」接线不变量 |

模式总结：**纯函数 handler（host.inner 为输入）可干净转换**（tools.ts 已示范）；
**编排/接线哨兵**转换成本是假 SDK 链——按模块逐个推进，不批量。
