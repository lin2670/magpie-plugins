# AutoClaw 两地区：pi 1.11 的模型行 `You are powered by the model GLM-…` 触发 406 的改写修复

- 日期：2026-12-23
- 仓库：`magpie-plugins`，包 `packages/autoclaw-cn-auth`（0.9.0 → 0.10.0）
- 参考：社区插件 `magpie-community-plugins/packages/factory/index.mjs:1044-1045`（同款改写）
- 状态：**已实施（0.10.0，2026-12-23）**

## 1. 背景与根因

pi-web 0.24.1 内置的 pi 1.11.0 在 system prompt 里新增了 `model` 节（`dist/core/system-prompt.js:68-71` `renderModel()`）：

```text
You are powered by the model ${name} (${details}).
```

用 GLM 系模型时渲染为：

```text
You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).
```

2026-12-23 实测：**该句命中 AutoClaw 上游 406 内容闸门**（空响应体），插件的身份句改写表 `FOREIGN_IDENTITIES`（`index.mjs:1644-1698`）没有覆盖它，原样发出即被拒。主会话与子代理的 system prompt 都带这一行，所以都 406（`usage.jsonl` 当日 pi→autoclaw/glm-5.4 共 9 条全 406；同时段 dsh→glm-5.4 200）。

### 1.1 实测边界（2026-12-23，CN 账号，经插件真实转发）

| system 中的句子 | 结果 |
|---|---|
| `You are powered by the model GLM-5.4.` | **406** |
| `You are powered by the model glm-5.4.`（小写） | **406** |
| `You are powered by the model GLM-5.3.` / `GLM-5.4-Flash.` / `GLM-5` | **406** |
| `You are powered by the model GLM.`（无版本号） | 200 |
| `You are powered by the model GLM 5.4.`（空格） | 200 |
| `You are powered by the model DeepSeek V4.1 Flash.` / `GPT-5.` / `Claude-3.` / `Qwen-3.` / `DeepSeek-V4.` | 200 |
| `GLM-5.4` 单独（无 `You are powered by the model` 前缀） | 200 |
| 同一句放进 **user** 消息 | 200（闸门只看 system/developer） |
| 失败主会话完整 system prompt（22,091 字符）原样 | **406** |
| 同上，把该句改写成 `Current model: GLM-5.4 …` | **200** |
| 同上，把该句改写成 `You are powered by a GLM model …` | **200** |
| 同上，把该句改写成 `You are powered by the model GLM 5.4 …`（空格） | **200** |

结论：闸门按字面匹配 `You are powered by the model GLM-<版本>`（大小写不敏感），只看 system/developer 消息。

### 1.2 实施中发现的既有 bug（必须一并修）

`findIgnoreAsciiCase`（`index.mjs:1704-1721`）在 `Buffer.from(text, "utf8")` 的**字节**上找位置并返回字节下标，而 `replaceAllIgnoreAsciiCase`（`index.mjs:1723-1734`）拿这个下标去切 **JS 字符串**（UTF-16 code unit 下标）。纯 ASCII 时两者一致；**匹配点之前出现任何多字节字符（中文）时错位**，改写会切碎文本：

```text
输入：'中文中文 You are powered by the model GLM-5.4.'
输出：'中文中文 You are Current model:.'        ← 前半截被吃掉
输入：'中文 You are ZCode, an interactive coding agent'
输出：'中文 You You are an interactive coding agent'   ← 错位拼接
```

pi 1.11 的 system prompt 里模型行排在 `project_context` / `skills`（含中文）之后，所以新规则在真实请求上根本不生效——实测「失败主会话的完整 system prompt 经修复后的插件转发」仍 406，抓包确认转发体里还是原句。既有规则（pi 旧 preamble、ZCode 等）碰巧都在 system 开头（前面是 ASCII）才一直没暴露。

**修复**：`findIgnoreAsciiCase` 改为直接在 JS 字符串上按 UTF-16 下标比较（逐 `charCodeAt` 做 ASCII 大小写折叠，返回字符串下标）；`replaceAllIgnoreAsciiCase` 的切片逻辑不变。注释同步更正。

## 2. 设计（采纳方案 A）

在 `index.mjs` 的 `FOREIGN_IDENTITIES` 表末尾新增一族规则（复用现有 `replaceAllIgnoreAsciiCase`，大小写不敏感），长串在前：

```js
// ── pi 1.11+ (pi-web) renders the active model as
// 「You are powered by the model ${name} (${details}).」 (system-prompt.js
// renderModel); the GLM-* form is an upstream 406 fingerprint (measured
// 2026-12-23: "You are powered by the model GLM-5.4" → 406, "GLM-5.4" alone →
// 200, "GLM 5.4" → 200). Same neutralisation as the community plugin.
["You are powered by the model named", "Current model name:"],
["You are powered by the model", "Current model:"],
```

- 两条都要：`named` 变体（Claude Desktop 的句式，社区插件同样处理）在前，普通变体在后，避免短串把长串切碎。
- 作用面沿用现有 `normalizeSystemPrompt`：只改 system / developer 消息（user / assistant / tool 不动）。
- 两个地区共用同一段代码（`makeAutoClawPlugin` 工厂内），一次修复两边生效。
- 改写后整行变为 `Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).`，实测 200。

### 2.1 不做

- 不改 `UPSTREAM_406_HINT` 文案。
- 不新增设置项 / 开关。
- 不改 user / assistant / tool 消息。
- 不动 `FOREIGN_IDENTITIES` 既有条目与顺序。

## 3. 改动清单

| 文件 | 改动 |
|---|---|
| `index.mjs` | `FOREIGN_IDENTITIES` 末尾新增两条规则（`named` 在前）；`findIgnoreAsciiCase` 改为字符串下标（§1.2） |
| `forward.test.mjs` | 新增用例（§4 的 1-4） |
| `index.test.mjs` | `rewriteIdentities` 单测补 pi 1.11 完整行、大小写与中文前缀（§4 的 5-7） |
| `README.md` | 「406 指纹」段补 pi 1.11 模型行一句 |
| `package.json` | 0.9.0 → 0.10.0 |

## 4. 测试用例（fake-only）

1. 转发路径：system 含 pi 1.11 完整模型行（`You are powered by the model GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).`）→ 上游收到的 system 含 `Current model: GLM-5.4 · routing group (id: auto/glm-5.4, provider: magpie).`，不含 `You are powered by the model`。
2. `named` 变体：`You are powered by the model named GLM-5.4 (id: …).` → `Current model name: GLM-5.4 (id: …).`。
3. 大小写不敏感：`you are powered by the model glm-5.4` → `Current model: glm-5.4`（替换串用表内大小写）。
4. user 消息里的同一句不改写（沿用 test 33 的形态）。
5. `rewriteIdentities` 单测：pi 1.11 完整行、非 GLM 模型行（`DeepSeek V4.1 Flash`）、`nothing to change` 不动。
6. **中文前缀不错位**（§1.2）：`rewriteIdentities("中文中文 You are powered by the model GLM-5.4.")` → `"中文中文 Current model: GLM-5.4."`；`rewriteIdentities("中文 You are ZCode, an interactive coding agent")` → `"中文 You are an interactive coding agent"`；以及一段「中文 + 多规则混合」的文本改写后中文原样保留。
7. 转发路径带中文前缀的完整 system（含中文 project_context 段 + pi 1.11 模型行）→ 转发后中文段完整、模型行已改写。
8. 既有 230 用例 + 新增 10 条全绿（共 240）。

## 5. 验收标准

- `bun test` 全绿（≥ 240 用例）。
- 真机：把失败主会话的 system prompt 经插件转发（或 pi --print 走 magpie 网关）→ 200，不再 406。
- 两个地区共享同一改写（intl 未单独实测，因该账号 glm-5.4 当日免费额度已用完 429）。
- README 与实现一致。

## 6. 风险

- 规则把任意模型的 `You are powered by the model …` 改成 `Current model: …`（社区插件同款，实测 200）；不依赖闸门是否只认 GLM，模型名再变也不会漏。
- 改写只影响 system/developer 消息，不动对话内容。

## 7. 提交、发布与安装后真机测试（2026-12-23）

- 代码与规格提交：`33188d5`；GitHub `master` 推送成功（`836b33e..33188d5`）。
- npm 发布：`npm publish --registry=https://registry.npmjs.org` → `+ magpie-autoclaw-cn-auth@0.10.0`；`npm view` 确认 `latest = 0.10.0`。
- 换装：备份 `plugins.json` / `plugin-auth.json`（`*.bak-before-autoclaw-010-20261223-161941`）→ `magpie plugin rm "D:\Desktop\AI\magpie-plugins\packages\autoclaw-cn-auth"` → `magpie plugin add magpie-autoclaw-cn-auth@0.10.0`。`magpie plugin list --json` 的 spec 为 `magpie-autoclaw-cn-auth@0.10.0`，loaded 显示 `provides: ["autoclaw", "autoclaw-intl"]`；6 个账号（4 CN + 2 intl）原样保留。
- 安装后真机测试：

| 项目 | 结果 |
|---|---|
| 网关 `auto/glm-5.4` + 含中文与 GLM 模型行的 system（合成，npm 安装的插件） | HTTP 200（`group/auto-glm-5-4` SSE） |
| pi 1.11 CLI（pi-web 内置）`--print --model magpie/auto/glm-5.4`（真实 system prompt） | 回复 `ok`，exit 0 |
| usage.jsonl 记录 | `2026-12-23T16:24:15 pi glm-5.4 status 200 host autoclaw as 133****1200` |

注：安装前（本地路径版 0.10.0）也做了同款端到端验证：`2026-12-23T16:16:15 pi glm-5.4 status 200`（in 17560 / out 3）。
