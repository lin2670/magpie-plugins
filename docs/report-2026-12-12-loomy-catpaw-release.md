# Loomy / CatPaw 插件差异、真机验证与发布报告

> 日期：2026-12-12；2026-12-14 补 CatPaw 0.3.1。版本：`magpie-loomy-auth@0.4.0`、`magpie-catpaw-auth@0.3.1`。Git 提交：`88a3024`（本报告另起一次提交）。

## 结论

1. **CatPaw 0.3.0 的核心缺口已补齐并真机通过**：工具调用与结果续接、`x-session-id` 会话复用、流式、图片输入、在线模型目录。**0.3.1 修复注册表丢失后以 `tool` 结尾的 `round` 报错。**
2. **Loomy 0.4.0 的 5 项增强已实现**：密码登录、图片生成/编辑转发、错误分类、短信 msgid 兼容、403 语义修正。对话与流式已真机通过；图片生成在本账号被上游拒绝（HTTP 406），属账号权益，不是插件错误。
3. 两个包已发布到 npm，并已把 magpie 的 provider 从本地路径切换为 npm 版本；登录态保留。
4. 参照许可边界保持不变：以旧 MIT `agent2api` `e8a9d57` 为移植来源；`Agent2Providers` `06f39dd`（AGPL-3.0-only）只当协议字典，不搬代码。

### 2026-12-14 补丁（CatPaw 0.3.1）

- **现象**：`妙手 /api/agent/conversation/round 失败：消息列表的最后一条必须是 user 类型，实际是: tool`。
- **根因**：会话注册表丢失（插件重启、进程切换等）后，工具结果无法命中续接记录，走了“新会话全量 `round`”分支；历史最后一条是 `tool`，上游拒绝。
- **修复**：`round` 前若最后一条是 `tool`，补一条明确的 user 继续提示，再发 `round`；该合成提示不进入客户端可见的指纹链，下一次请求仍可复用会话。
- **证据**：同一 orphan-tool 场景，修复前经 magpie 返回 HTTP 502；安装 0.3.1 后经 magpie 返回 HTTP 200，回答「北京目前天气晴，气温 25℃」。

## 差异与实施对照

### Loomy

| 能力 | 实施前 | 参照 | 本次结果 |
|---|---|---|---|
| 密码登录 | 无 | 有（仅 wasm 版） | 已实现：取 RSA 公钥 → PKCS#1 v1.5 加密 → `byPwd`；密码不落盘 |
| 图片生成/编辑 | 无 | 有 | 已实现：`/api/v1/images/generations` 双鉴权转发；本账号上游 406 |
| 错误分类 | 只分登录失效/普通错误 | 分登录、停用、积分、限流、内容拦截 | 已实现：401 / 403 / 402 / 429 / 400 映射 |
| 短信 msgid 兼容 | 只认 `data.msgid` | 兼容 `msgId`、双层 `data.data` | 已实现 |
| 403 语义 | 一律当登录失效 | `100003` 才是账号停用 | 已实现 |
| Anthropic Messages 协议 | 无 | 有 | 暂缓：当前只走 OpenAI `/chat/completions` |
| 本机登录态/整份凭据导入 | 无 | 有 | 暂缓 |

### CatPaw

| 能力 | 实施前 | 参照 | 本次结果 |
|---|---|---|---|
| 工具调用 | 直接 400 | 有 | 已实现：`tools` → `toolConfigs`，工具帧 → OpenAI `tool_calls` |
| 工具续接 | 无 | 有 | 已实现：历史末尾为工具结果时只补 `turn`，不新建会话 |
| 会话复用 | 每次新建，整段历史压成文本 | 按 `x-session-id` 增量提交 | 已实现：2 小时 TTL、匿名 10 分钟、200 条上限、按账号隔离 |
| 图片输入 | 直接 400 | data URI / https，超 60KB 压缩 | 已实现 data URI 与 http(s)，**不压缩**（运行环境无图片编解码） |
| 终态上报 | 无 | completed / failed / canceled | 已实现；未单独真机验证 |
| 停止生成 | 无 | `turn/stop` | 已实现（会话被新请求打断时停止旧 turn）；未单独真机验证 |
| 在线模型目录 | 9 个静态模型 | 按账号查询，15 分钟缓存 | 已实现；本账号实测 15 个模型 |
| 请求头 | 2026-10-09 CLI 抓包组 | 桌面版 appkey + `1.0.1` | 默认组真机可用；`CATPAW_CLIENT_IDENTITY=reference` 可切参照组 |
| `user-uid` | 无 | 有 uid 时发送 | 已实现 |
| 整份 `auth.json` 导入 | 只收单 token | 支持整份 | 已实现，只接受 `passport` |
| 余额字段 | 可用积分 + 套餐名 | 另含到期、续费、pro | 已实现 `expiresAt`（北京时间转 UTC）与 `renews` |
| 网页登录 state 校验 | 生成后未校验 | 逐字校验 | 未做：magpie 回调不带参数，无法校验；保持原 poll-token 链路 |

## 真机测试证据

测试入口均为 magpie 网关 `http://127.0.0.1:3425`，不是直接打插件。

| 测试 | 关键结果 |
|---|---|
| CatPaw 工具调用第 1 轮 | HTTP 200，`finish_reason=tool_calls`，`get_weather({"city":"北京"})`，call id `get_weather_0_81dc8e98` |
| CatPaw 工具结果续接第 2 轮 | HTTP 200，返回北京晴、25°C、西北风 3 级；`prompt_tokens` 5188 → 5323，证明只补增量 |
| CatPaw 会话记忆追问 | HTTP 200，回答「北京」 |
| CatPaw 流式 | HTTP 200，72 个 SSE 事件，正文完整，`finish_reason=stop`，收到 `[DONE]` |
| CatPaw 图片输入 | 32×32 纯红图答「红色」，纯蓝图答「蓝色」，均 HTTP 200 |
| Loomy 流式 | HTTP 200，32 个 SSE 事件，回答「1+1等于2。」，收到 `[DONE]` |
| Loomy 图片生成 | HTTP 406，`当前账号暂不支持图片生成`；请求已到达上游，插件透传正确 |

离线测试：当前有效包 **436 pass / 0 fail**；其中 Loomy 30、CatPaw 44。

## 发布与安装

| 包 | npm 版本 | npm latest | magpie 安装 | 登录态 |
|---|---|---|---|---|
| `magpie-catpaw-auth` | 0.3.1 | 0.3.1 | `@0.3.1`，npm 缓存 0.3.1，provider 目录 15 个 / 网关勾选 4 个 | `Dstny` |
| `magpie-loomy-auth` | 0.4.0 | 0.4.0 | `@0.4.0`，npm 缓存 0.4.0，12 个模型 | `185****9906` |

发布前审计：`npm pack --ignore-scripts` 后检查 tarball；Loomy 3 个文件、CatPaw 6 个文件，入口均可 `import`。发布使用 `--registry https://registry.npmjs.org`，因为本机默认 registry 是只读镜像 `registry.npmmirror.com`。

## 已知限制

- CatPaw 图片不压缩：运行环境没有 `createImageBitmap` / `OffscreenCanvas`，大图按原样发送。
- CatPaw 普通工具续接仍依赖进程内注册表；注册表丢失时 0.3.1 会补 user 继续提示并重建上下文，下一轮仍可复用（合成提示不进指纹链），但会多一次全量提交。
- CatPaw 终态上报与停止生成只有离线 fake 测试，未单独构造真实中断场景。
- Loomy 密码登录与错误分类只有离线测试；图片生成本账号无权益。
- magpie 网页登录回调不带参数，CatPaw 的 state 校验无法实施。

## 未纳入本次提交

工作区仍有上一轮的文档清理（根 `README.md`、`GLOSSARY.md`、`docs/README.md` 及多份 ADR/侦察笔记）和两个已废弃包 `packages/accio-auth`（AGPL-3.0-only）、`packages/codebuddy-auth`。本次只提交并推送了 Loomy/CatPaw 相关代码与文档，未回滚上述内容；是否单独提交由用户决定。
