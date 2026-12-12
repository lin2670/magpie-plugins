# AutoClaw 国际版：同包双 provider（autoclaw-intl）

- 日期：2026-12-12
- 仓库：`magpie-plugins`，包 `packages/autoclaw-cn-auth`（0.7.0 → 0.8.0）
- 状态：设计已与用户逐项确认（21 项决策），**待实现**；本文档只定义设计，不含实现
- 参考：`ProvidersPlugin/Agent2Providers` 的 `crates/providers/src/providers/autoclaw/`（下称 agent2api）；`magpie-community/plugins` 的 `packages/autoclaw/index.mjs`（下称社区插件）

## 1. 背景与目标

本包目前只支持 AutoClaw **国内版**（手机验证码登录，上游 `autoglm-acceleration-api.zhipuai.cn`）。目标是加入 **国际版**：Z.AI / Google 网页授权登录，上游 `autoglm-api.autoglm.ai`，由同一个包提供第二个 provider。

当前基线（2026-12-12 实测）：

| 项 | 值 |
|---|---|
| 包版本 / npm `latest` | 0.7.0 / 0.7.0 |
| `index.mjs` | 2473 行，单文件，默认导出 `AutoClawAuthPlugin` |
| 测试 | 166 个用例，3 个文件（`index.test.mjs` 132、`forward.test.mjs` 12、`web.test.mjs` 22），全部通过 |
| 本机账号 | 4 个国内账号（`autoclaw`、`autoclaw#9q9l5x`、`autoclaw#mhvji3`、`autoclaw#8j7bu9`） |

## 2. 已确认的事实

### 2.1 国际版与国内版的差异

| 维度 | 国内版 | 国际版 | 依据 |
|---|---|---|---|
| 上游 host | `autoglm-acceleration-api.zhipuai.cn` | `autoglm-api.autoglm.ai` | agent2api `region.rs:139-144` |
| 登录 | 手机验证码 | 仅 Z.AI / Google 网页授权，须先过阿里云滑块 | `login.rs:9-23`、`oauth.rs:25-46` |
| 订阅接口 | `/agentpay/v1/assistant/subscribe-info` | `/agentpay/v1/assistant/oversea-subscribe-info` | `balance.rs:65-80` |
| 模型清单 | 含 `zaicoding_glm-5.3` 系 | 另一套清单 | `catalog.rs:75-113` |

以下两地**完全相同**，可直接复用：签名 appId/appKey（`region.rs:1-13`）、`X-Auth-Sign = md5(appId&秒级ts&appKey)`、token 续期路径与降级规则、聊天转发路径、积分/流水/任务接口路径、请求体整形（system 前缀、身份句改写、`max_tokens` 归一）。

### 2.2 网页授权链路

```text
① POST {intl}/userapi/overseasv1/oauth-captcha-config  {}           → 是否启用滑块 + 阿里云场景参数
② POST {intl}/userapi/overseasv1/{zai|google}-oauth-url
       {source_id, device_id, navigate_uri, ali_captcha_verify_param}  → 官方授权页地址
③ 浏览器在官方授权页登录 → 302 到 {navigate_uri}?code=…&state=…
④ POST {intl}/userapi/overseasv1/{zai|google}-oauth-login
       {source_id, device_id, code, state, navigate_uri}               → access_token / refresh_token / user_id / user_name
```

- `navigate_uri` 必须是 `http://localhost:{端口}/auth/callback-{zai|google}`；Z.AI 逐字校验，端口只能是 `18432`、`19654`、`19723`、`53699` 之一（`oauth.rs:149-190`）。本机实测这四个端口当前均可绑定。
- 不带验证码回执调用 ② 会得到业务码 `631002`，带无效回执得到 `630014`；④ 不需要验证码。
- **GitHub 不需要单独对接**：它是 Z.AI 授权页内的「快捷登录」选项之一（同页还有邮箱密码、手机验证码），登录后仍回到 `callback-zai`。插件只需处理 `zai` 与 `google` 两个变体（用户截图确认，2026-12-12）。

### 2.3 magpie 宿主约束

- 一个模块可以导出多个插件函数，宿主逐个调用并各收一份 hooks；同一安装包下可以有两个 `auth.provider`（`host.js` 的 `servers()`、`signsIn()`）。社区插件即「一个工厂、两个实例」。
- 宿主不提供「按账号选择上游 host」的机制，地区由 provider 实例决定，host 在实例内固定。
- 插件没有自己的窗口，验证码 SDK 只能放在浏览器打开的本地页里运行（社区插件的做法）。

### 2.4 待验证项的实测结论（2026-12-12，真实账号只读探测 + 真机登录）

| 项 | 实测结论 |
|---|---|
| 请求指纹 | agent2api 口径（`X-Version 1.18.5`、`X-Lang zh-CN`、`X-Channel: official`）在两地区均可用。**关键发现：国际版网关的 WAF 按 User-Agent 拦截——Bun 默认 UA（`Bun/1.4.5`）一律 405 + 阿里 HTML 错误页**（登录链路 ② 因此必失败）；修复为所有账号域请求统一带 `User-Agent: AutoClaw/2.5.3 (win-x64)` |
| 签到卡 | **存在且与国内版同构**（`biz_date`/`card_visible`/`claim_status`/`daily.amount: 300`/`vip_benefit` 等字段一致）；探测当日已被桌面端领取 |
| 每日任务 | 4 个任务全部存在，含 `daily_inspiration_center`（200/日）；**返回顶层是裸数组**（无 `{code,data}` 信封），解析需兼容两种形态 |
| 日切时区 | `biz_date` 为北京日期，与国内版同口径 |
| 订阅 | `/agentpay/v1/assistant/oversea-subscribe-info` 返回 404——**国际版不接订阅**，`plan` 用显示名 |
| 钱包 / 活动流水 / 模型目录 | 同路径同形态；模型 6 个（含国际特有 `zai_glm-5.4`、`zai_glm-5.3-flashx-legal`） |

## 3. 设计决策（已与用户确认）

| # | 决策 | 结论 |
|---|---|---|
| Q1 | 包结构 | 同一个包导出两个插件：工厂函数生成国内、国际两个实例 |
| Q2 | provider id | 国际版 `autoclaw-intl`，显示名「AutoClaw 国际版」；国内版 id `autoclaw` 不变 |
| Q3 | 登录方式 | 网页授权为主；「粘贴 token」作为兜底；不做「从 agent2api 导入」 |
| Q4 | 功能范围 | 聊天转发、模型目录、续期、积分与订阅、每日签到、活动奖励确认、本地用量统计；签到卡与灵感中心任务按探测结果决定 |
| Q5 | 国内版 | 本次只增加国际版。重构中发现的国内版与参考实现的差异单独列出，不在本次修改 |
| Q6 | 请求指纹 | 实测决定，默认以 agent2api 口径为基线 |
| Q7 | 验证账号 | 用户已有国际版账号，验证时配合完成一次登录 |
| Q8 | 重构 | 允许重构国内版代码，但国内版行为必须不变；以重构前后真实请求比对来验证 |
| Q9 | 国际版签到 | 由探测结果驱动，流程结构与国内版保持一致 |
| Q10 | 日切时区 | 优先使用服务端返回的日期，取不到时回退北京时间 |
| Q11 | 登录入口 | 一个登录项「网页登录（z.ai / Google）」，点开后选择提供方；登录过程以官方授权页为准 |
| Q12 | 滑块异常 | 页面内给出中文提示；不自动重试滑块；10 分钟无操作即结束并释放端口 |
| Q13 | 粘贴 token | 提供，并说明「没有 refresh token 就无法续期」 |
| Q14 | 用量显示 | 沿用国内版的窗口结构；订阅信息作为 `plan` 显示 |
| Q15 | 国际版网页链接 | 第一版不做；`web.mjs` 只服务国内版账号 |
| Q16 | 版本 | 0.8.0，一次发布 |
| Q17 | 验证码承载 | 本地临时页加载官方 `AliyunCaptcha.js`，用户手动完成；插件不实现、不绕过验证码 |
| Q18 | 端口占用 | 依次尝试四个端口取第一个可用；全部被占时提示先退出 AutoClaw 客户端 |
| Q19 | 回调校验 | 从授权页地址读出 `state`，回调必须原样带回，否则拒绝换取 token |
| Q20 | 文件组织 | `index.mjs` 保持单文件；新增一个入口文件负责导出两个插件 |
| Q21 | 测试 | 服务端链路用本地假上游自动化；滑块与真实登录由用户手动验证一次 |

## 4. 详细设计

### 4.1 工厂与地区配置

把现有 `AutoClawAuthPlugin({ client })` 改为 `makeAutoClawPlugin(region, { client })`，`region` 是一个只读配置对象：

| 字段 | 国内版取值 | 国际版取值 | 说明 |
|---|---|---|---|
| `id` | `autoclaw` | `autoclaw-intl` | provider id，也是账号键前缀 |
| `name` | `AutoClaw 国内版` | `AutoClaw 国际版` | 显示名 |
| `host` | `https://autoglm-acceleration-api.zhipuai.cn` | `https://autoglm-api.autoglm.ai` | 账号域与聊天代理共用 |
| `envPrefix` | `AUTOCLAW_` | `AUTOCLAW_INTL_` | 环境变量覆盖的前缀 |
| `lang` / `channel` / 各版本常量 | 现值不变 | 按 §2.4 实测结果填写 | 指纹 |
| `subscribePath` | `/agentpay/v1/assistant/subscribe-info` | `/agentpay/v1/assistant/oversea-subscribe-info` | 订阅接口 |
| `loginMethods` | 手机验证码、agent2api 导入、粘贴 token | 网页授权、粘贴 token | 登录方式 |
| `supportsWebEntry` | 是 | 否 | 是否显示网页版快捷登录行 |

- 现有的模块级常量（`ID`、`NAME`、`CN_HOST`、`CLIENT_VERSION` 等）改为从 `region` 读取。所有与上游交互的函数增加 `region` 参数，或改为工厂内部函数。
- 地区无关的逻辑保持原样：签名算法、JWT 解析、续期串行化、403 语义、活动流水对账、积分归一化、模型路由、请求体整形、回复改写、缓存、本地用量状态文件。
- 缓存键与用量状态键已经带 provider 前缀（`accountKey(providerId, auth)`，`index.mjs:1589`），国际版账号与国内版天然隔离，无需改动。
- **按天去重的时区**（Q10）：新增 `dayOf(region, date)`。国内版固定北京时间；国际版在能取得服务端日期时使用服务端值，否则回退北京时间。探测确认国际版的日切时区后，若与北京时间不同，改为该时区。

对外导出：

```js
export const AutoClawAuthPlugin = (input) => makeAutoClawPlugin(CN_REGION, input)
export const AutoClawIntlAuthPlugin = (input) => makeAutoClawPlugin(INTL_REGION, input)
```

`AutoClawAuthPlugin` 的名字与行为保持不变，现有的调用方与测试不受影响。

### 4.2 入口文件与包结构

| 文件 | 改动 |
|---|---|
| `index.mjs`（改） | 工厂化；新增国际版配置、OAuth 链路、本地回环页 |
| `plugins.mjs`（新） | 两行导出：`AutoClawAuthPlugin`、`AutoClawIntlAuthPlugin` |
| `package.json`（改） | `main` 指向 `./plugins.mjs`；`exports` 保留 `"."` → `./index.mjs`（`web.mjs` 与测试从此导入）；`files` 增加 `plugins.mjs`；版本 0.8.0 |
| `fake.mjs`（改） | 增加国际版路由（见 §4.5） |
| `*.test.mjs`（改） | 现有用例改为构造国内实例；新增国际版用例 |
| `README.md`（改） | 国际版用法、登录步骤、两种 provider 的说明 |

`main` 与 `exports["."]` 指向不同文件是有意为之：宿主按 `main` 加载并读取全部导出；`web.mjs` 和测试只需要 `_internal` 与工厂，继续从 `index.mjs` 导入。实现时需确认宿主在包同时声明 `main` 与 `exports` 时使用 `main`；若宿主优先使用 `exports["."]`，则把入口文件与 `exports["."]` 调整为同一个文件，并在报告中说明。

### 4.3 网页授权登录（国际版）

登录方法返回 `{ url: 本地引导页地址, method: "auto", callback }`，与社区插件的形态一致。

**本地回环服务**

- 监听地址 `127.0.0.1`。端口按 `18432`、`19654`、`19723`、`53699` 顺序取第一个可绑定者；探测后立即用正式服务监听该端口。四个都不可用时，登录失败并提示「请先退出 AutoClaw 客户端后重试」。
- 监听就绪后才返回引导页地址。
- 一次登录一个会话。回调到达、超时（10 分钟）或取消时关闭服务并释放端口。

**引导页提供的路由**

| 路由 | 方法 | 作用 |
|---|---|---|
| `/` | GET | 引导页 HTML |
| `/captcha-config` | GET | 转发 ①，返回是否启用滑块及场景参数 |
| `/captcha` | POST | 接收页面交回的验证码回执 |
| `/open-auth` | POST | 携带回执调用 ②，返回官方授权页地址 |
| `/auth/callback-{zai\|google}` | GET | 接收 ③ 的回调，取出 `code` 与 `state` |

- 页面只接受来自本机的请求（校验 `Host` 为 `127.0.0.1` 或 `localhost` 加当前端口）。
- 引导页通过 `<form>` 或 `window.location` 跳转到官方授权页，不使用会弹出「打开外部应用」提示的协议。
- 未启用滑块时（① 返回 `enabled: false`），页面直接显示「继续授权」。

**回调用 `state` 校验**（Q19）

- ② 返回的授权页地址里带有 `state`，服务端记下该值。
- 回调带来的 `state` 必须与记录值完全一致，才调用 ④。
- 不一致时返回错误页「回调校验失败，请回到引导页重试」，不调用 ④，但**不结束本次会话**——之后到达的合法回调仍能完成登录（修订：浏览器可能先带回一个旧的或无效的回调，不应让正常登录作废；采纳社区实现的做法）。

**换取 token**

④ 成功后返回：

```js
{ type: "success", access, refresh, expires, userId, name, vendor, source: "oauth" }
```

- `expires` 取 access token 的 JWT `exp`；取不到时用「当前时间 + 5 小时」。
- `vendor`（`zai` 或 `google`）写入账号记录，便于区分身份来源。
- `deviceId` 在本次登录中生成一次，② 与 ④ 使用同一个值。

**失败与超时**（Q12）

| 情况 | 处理 |
|---|---|
| 验证组件加载失败 | 页面提示「验证组件加载失败（网络或广告拦截），请刷新重试」 |
| ② 返回 `631002` 或 `630014` | 登录失败，提示「安全验证未通过，请重新登录并完成验证」 |
| 页面关闭或 10 分钟无操作 | 登录失败，提示「登录已超时，请重新发起登录」 |
| 四个端口均被占用 | 登录失败，提示「请先退出 AutoClaw 客户端后重试」 |
| ④ 返回其他业务码 | 登录失败，附带上游原始说明 |

### 4.4 粘贴 token（国际版）

与国内版的「手动粘贴 token」相同：`accessToken` 必填，`refreshToken` 与 `deviceId` 可选。提示语注明：只填 accessToken 时无法自动续期，token 过期后需重新粘贴；建议使用网页登录。

### 4.5 本地假上游

`fake.mjs` 新增国际版能力，与国内版路由并存，由请求的 host 或独立的 base 区分：

- `overseasv1/oauth-captcha-config`：可配置启用或禁用滑块
- `overseasv1/{zai|google}-oauth-url`：校验签名、`navigate_uri` 的端口与路径、验证码回执是否有效；返回带固定 `state` 的授权页地址
- `overseasv1/{zai|google}-oauth-login`：校验 `code` 与 `state`；返回 token 对
- `oversea-subscribe-info`：返回国际版订阅结构
- 记录各路由的调用次数与请求体，供测试断言

### 4.6 国内版行为不变的验证（Q8）

1. 重构前：用现有 0.7.0 代码对一个真实国内账号发起只读请求（模型目录、积分、任务列表、签到卡），记录完整请求头与请求体。
2. 重构后：用同一账号、同一请求重复上述操作，逐字段比对。
3. 两者必须完全一致。聊天转发的请求体整形在本地假上游上比对（`forward.test.mjs` 已覆盖 12 个用例）。

## 5. 测试计划

**自动化（本地假上游）**

| 范围 | 用例要点 |
|---|---|
| 国内版回归 | 现有 166 个用例全部通过，改为通过工厂构造国内实例 |
| 工厂与导出 | 两个实例的 `auth.provider`、`config.provider` 键、`provider.id` 正确；默认导出 `AutoClawAuthPlugin` 的行为与重构前一致 |
| 签名与续期 | 国际版 host 下的签名、`/userapi/v1/refresh`、`400002` 降级 |
| OAuth ①② | 未带验证码回执得到 `631002` 时登录失败；`navigate_uri` 使用四个端口之一；`deviceId` 在 ②④ 间一致 |
| OAuth 回调 | `state` 一致时换取 token；不一致时拒绝且不调用 ④；缺少 `code` 时失败 |
| 端口 | 第一个端口被占时取下一个；四个全被占时给出明确提示；登录结束后端口释放 |
| 超时 | 会话超时后登录失败并释放端口 |
| 聊天转发 | 国际版实例的请求头与请求体符合实测确定的指纹 |
| 用量与签到 | 订阅路径为 `oversea-subscribe-info`；`plan` 取值正确；不显示网页版快捷登录行 |
| 账号隔离 | 国际版账号的缓存键、用量状态键以 `autoclaw-intl` 为前缀，不与国内版混淆 |

**手动验证（真实账号，用户操作一次）**

1. magpie 中发起国际版网页登录，浏览器打开引导页
2. 完成滑块，跳转到官方授权页并登录
3. 回调成功，账号出现在 magpie 中
4. 发送一条聊天请求并收到回复
5. 积分、订阅、签到状态显示正确
6. 执行一次签到，结果与预期一致

无法自动化的部分（滑块、官方授权页登录、真实上游的指纹取舍）会在交付说明中逐项标注验证状态。

## 6. 实施顺序

1. **探测**：用真实国际版账号做只读请求，确定 §2.4 的五项待验证内容。
2. **重构**：完成工厂化，国内实例通过全部现有测试；执行 §4.6 的前后比对。
3. **国际版**：按探测结果填写国际版配置，实现 OAuth 链路与本地引导页。
4. **测试**：补齐 §5 的自动化用例。
5. **验收**：独立评审对照本规格逐条核对。
6. **手动验证**：与用户一起完成 §5 的手动步骤。
7. 发布：提交、推送、发布 npm 0.8.0（每一步单独确认）。

## 7. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 两种请求指纹实测都不可用 | 国际版聊天或积分接口被拒 | 如实报告，不以推测的头字段上线 |
| 验证码 SDK 在本地页中无法正常加载 | 无法完成网页登录 | 粘贴 token 仍可使用；同时报告原因 |
| 上游调整 OAuth 接口或回调端口 | 登录失败 | 该链路依赖上游，变更时需同步更新；在 README 中说明 |
| 重构影响国内版 | 现有 4 个国内账号受影响 | §4.6 的前后比对；国内版差异不混入本次改动 |
| 官方客户端占用四个回调端口 | 无法发起登录 | 提示用户先退出客户端 |
| 国际版日切不是北京时间 | 签到或活动到账判断偏差 | 探测后按实际时区实现；未确认前回退北京时间并在报告中说明 |
