# Loomy / CatPaw 插件与参照实现差距分析

> 状态：**调研完成；后续已实施**。日期 2026-12-12。参照仓库 HEAD：`agent2api` `e8a9d57`、`Agent2Providers` `06f39dd`。下文保留调研时的基线数字；实施与真机结果见根 `README.md` 和各包 README。

## 结论

1. **两个插件都没有必须马上修的线上缺陷**，离线测试全绿（Loomy 23 / CatPaw 20）。差距主要是「参照多出来的能力」。
2. **新参照 `Agent2Providers` 是 AGPL-3.0-only**，当前仓库是 MIT。它的 Loomy / CatPaw 代码不能直接搬进当前包，否则这两个包不能再按 MIT 发布。
3. **CatPaw 的差距是一条整链**：会话复用、工具调用、图片输入互为前提，不能只挑其中一项做。
4. **Loomy 的差距是几项独立能力**：图片生成 / 编辑、密码登录、错误分类。可以逐项单独做。
5. 参照里确有 4 处值得现在就修的偏差，均为小改动，且不需要引入 AGPL 代码。

## 依据

### 参照是哪几份

| 代号 | 路径 | 规模 | 许可 |
|---|---|---|---|
| A | `agent2api` 的 `providers/{loomy,catpaw}`（Rust） | Loomy 1944 行；CatPaw 7686 行 | MIT |
| B | `Agent2Providers/crates/providers`（Rust 内置版） | Loomy 2392 行；CatPaw 8863 行 | AGPL-3.0-only |
| C | `Agent2Providers/wasm`（wasm 插件版） | Loomy 3061 行；CatPaw 3993 行 | AGPL-3.0-only |

- B 的模块头注释与 A 逐字相同（如 CatPaw `registry/mod.rs:1`、Loomy `balance.rs:11`），说明 B 是把旧 MIT 代码搬进新仓库后继续演进，不是独立重写。
- C 不是 B 的 wasm 编译版，两者能力不等价：Loomy 密码登录只在 C（`wasm/loomy/src/auth.rs:81`），B 没有。
- C 的 wasm 包依赖 Agent2API 宿主能力（`http.catpaw-turn.v1`、`sessions.v1`、`login.loopback.v1` 等），在 magpie 里没有等价物，只能当协议字典。

### 当前基线

| 项 | Loomy | CatPaw |
|---|---|---|
| 版本 | 0.3.3 | 0.2.3 |
| 离线测试（本次复验） | 23 pass / 0 fail | 20 pass / 0 fail |
| 实现规模 | `index.mjs` 595 行 | `index.mjs` 576 行 |
| 真机复验 | 2026-10-15 之后未复验 | 2026-10-15 之后未复验 |

### CatPaw 差距

| 能力 | 当前插件 | 参照 | 本次建议 |
|---|---|---|---|
| 会话复用 | 每次请求新建会话，整段历史压成一段文本 | 按 `x-session-id` 复用会话，只提交增量 | 二期 |
| 工具调用 | 拒绝，返回 400 | 支持，并可在工具结果回传后继续同一会话 | 二期 |
| 图片输入 | 拒绝，返回 400 | 支持 data URI 和 https URL，超过 60KB 自动压缩 | 二期 |
| 会话终态上报 | 无 | 每轮上报完成 / 失败 / 取消 | 二期 |
| 停止生成 | 无 | `turn/stop` 端点 | 二期 |
| 模型目录 | 9 个模型的静态表 | 按账号在线查询，15 分钟缓存 | 二期 |
| 请求头 | CLI 版 appkey + `1.2.0-beta.6` | 桌面版 appkey + `1.0.1` | 需真机确认 |
| 网页登录 | 仅后台轮询；state 生成后未校验 | 本地回调 + 后台轮询两条通道；state 逐字校验 | 可单独做 |
| 整份凭据文件导入 | 只收单个 token | 可导入整份 `auth.json` 或账号 JSON | 可单独做 |
| 余额字段 | 可用积分和套餐名 | 另含到期时间、自动续费、是否 pro | 可单独做 |
| 登录失效信号 | 积分接口 401；聊天靠报错文案判断 | 积分接口 401；聊天保留上游状态码 | 可单独做 |
| 每日签到 | 无 | 无 | 无差距 |

CatPaw 的具体证据：

- 当前拒绝工具和图片：`packages/catpaw-auth/index.mjs:331`、`packages/catpaw-auth/index.mjs:335`。
- 当前请求头：`packages/catpaw-auth/index.mjs:122`、`packages/catpaw-auth/index.mjs:127`。
- 参照请求头与 `user-uid`：`crates/providers/src/providers/catpaw/upstream_http.rs:57`、`crates/providers/src/providers/catpaw/upstream_http.rs:69`。
- 参照会话注册表的容量与有效期：`crates/providers/src/providers/catpaw/registry/mod.rs:90`。
- 参照在线模型目录：`crates/providers/src/providers/catpaw/catalog.rs:46`。
- 参照工具续接：`crates/providers/src/providers/catpaw/decision.rs:94`。
- 参照图片输入：`crates/providers/src/providers/catpaw/blocks.rs:118`。
- 参照终态上报与停止端点：`crates/providers/src/providers/catpaw/turn_executor.rs:488`、`crates/providers/src/providers/catpaw/upstream_http.rs:222`。

### Loomy 差距

| 能力 | 当前插件 | 参照 | 本次建议 |
|---|---|---|---|
| 图片生成 / 编辑 | 无 | `POST /api/v1/images/generations`，同步 | 建议纳入 |
| 密码登录 | 无 | 仅 C 有：先取 RSA 公钥，再加密提交 | 建议纳入 |
| 错误分类 | 只分登录失效和普通错误 | 另分限流、积分不足、账号停用、内容拦截 | 建议纳入 |
| 短信 msgid 兼容 | 只认 `data.msgid` | 兼容 `msgId` 和双层 `data.data` | 建议纳入 |
| 403 语义 | 当作登录失效 | 不当作失效；`100003` 才表示账号停用 | 建议纳入 |
| Anthropic Messages 协议 | 只走 `/chat/completions` | 按模型目录的 `protocol` 字段分派 | 暂缓 |
| 本机登录态导入 | 无 | 仅 C 有 | 暂缓 |
| 整份凭据文件导入 | 无 | B 和 C 有 | 暂缓 |
| 思考档折叠 | `high` 映射到 `high` | `high` 映射到 `medium`，`xhigh` 才是 `high` | 需真机确认 |
| 模型目录缓存 | 每次都拉取 | 10 分钟缓存 | 可选 |
| 签到 | 每日首登赠送 + 8 个新手任务 | 相同；新手任务不并入签到 | 无差距 |

Loomy 的具体证据：

- 当前把 403 当作登录失效：`packages/loomy-auth/index.mjs:180`。
- 当前只认一种 msgid 形态：`packages/loomy-auth/index.mjs:357`。
- 当前思考档折叠：`packages/loomy-auth/index.mjs:205`。
- 参照密码登录：`wasm/loomy/src/auth.rs:81`。
- 参照图片生成：`crates/providers/src/providers/loomy/image_generation.rs:81`。
- 参照错误分类：`wasm/loomy/src/errors.rs:34`。
- 新手任务 8 个 key 与分值在当前插件和三份参照中逐字一致：`packages/loomy-auth/index.mjs:69`。

### 许可与来源

| 对象 | 许可 | 证据 |
|---|---|---|
| 当前仓库 | MIT | 根 `LICENSE` |
| A | MIT | `agent2api/LICENSE:1` |
| B | AGPL-3.0-only | `Agent2Providers/Cargo.toml:34` |
| C | AGPL-3.0-only | `wasm/loomy/Cargo.toml:5`、`wasm/catpaw/Cargo.toml:5` |

- 当前 Loomy 包 README 写明请求逻辑移植自 `aimod-cc/agent2api`（MIT），来源干净。
- 当前 CatPaw 包 README 写明协议实现移植自 `catpaw-proxy.mjs`（安安 2026-10-09 实测），没有声明 agent2api 来源。
- B 保留了旧 MIT 代码的内容，却没有保留 MIT 版权声明，出处链不干净，不应作为移植来源。

### 参照自身的矛盾

这些是参照里不可靠的地方，对齐时不能照抄。

| 项 | 矛盾 | 证据 |
|---|---|---|
| Loomy 思考档 | A 的注释写 `high` 对应 `high`，代码实际按排序折档，`high` 落到 `medium` | `agent2api` Loomy `mod.rs:235` 对比 `mod.rs:256` |
| Loomy 会话寿命 | B 的模块头仍写「session 14 天」，已废弃 | `crates/providers/src/providers/loomy/mod.rs:17` |
| Loomy 本机导入 | B 写「没有桌面端导入」，C 的清单声明支持 | `crates/providers/src/providers/loomy/mod.rs:19` 对比 `wasm/loomy/wasm.json` |
| CatPaw 回调超时 | A 轮询 5 分钟截止，B 无截止 | `agent2api` 的 `core/login/catpaw.rs:144` 对比 `crates/providers/src/providers/catpaw/login.rs:207` |
| CatPaw turn 超时 | A 设 15 分钟，B 不设总超时 | `agent2api` CatPaw `upstream_http.rs:48` 对比 B 同名文件 `:254` |
| CatPaw 环境变量 | B 的注释提到 `CATPAW_COOKIE`，实现已移除 | `crates/providers/src/providers/catpaw/adapter.rs:275` |

### 未能确认的事项

| 事项 | 原因 |
|---|---|
| CatPaw 当前这套请求头是否仍被上游接受 | 与参照是两套客户端标识，只有真机能判定 |
| CatPaw 在线模型目录的真实条目 | 需要登录态，离线无法请求 |
| CatPaw 的 `auto`（modelType 0）上游是否接受 | 参照把 `auto` 当界面档位过滤掉 |
| Loomy DeepSeek 图片标记里放完整 data URI 还是裸 base64 | A 与 C 的做法相反 |
| Loomy `high` 档的实际效果 | 三种实现语义不同 |
| 密码登录、本机登录态导入是否真机可用 | 参照清单自标 `verified: false` |

## 影响

- 许可：只要不把 B / C 的代码搬进来，两个包可以继续保持 MIT。
- 范围：Loomy 可以按能力逐项交付；CatPaw 二期必须整链交付，否则做一半的会话复用会让下一轮请求被上游以「会话正在执行」拒绝。
- 风险：CatPaw 请求头与参照不同，若上游收紧校验，当前链路可能整体失效，建议优先真机复验。
- 工作量：「建议纳入」的 Loomy 项以周计；CatPaw 二期整链明显更大，且需要先补一批 fake 用例。

## 下一步

需要你确认 3 件事：

1. **参照基准**：建议以旧 MIT 版（A）为移植来源，新参照只当协议字典读取事实，不搬代码。是否同意？
2. **Loomy 范围**：建议本次做 5 项——图片生成 / 编辑、密码登录、错误分类、msgid 兼容、403 语义。是否同意？
3. **CatPaw 范围**：建议本次不做二期整链，只修网页登录 state 校验、整份凭据导入、余额字段。是否同意？

确认后我按「先补 fake 用例，再改实现」的顺序逐项实施，每项完成后更新包 README 与版本号。
