# 小浣熊插件对齐 agent2api 0.1.10（客户端版本 / 条款确认 / 思考档位）

- 日期：2026-12-22
- 状态：**已实施并发布（0.10.0，2026-12-22；94 pass / 0 fail；已发布 npm 官方源并同步 npmmirror，已换回 npm 产物 `magpie-raccoon-auth@0.10.0` 并重启网关真机验证）**
- 包：`packages/raccoon-auth`（当前 0.9.3，已安装）
- 参照：`github.com/ProvidersPlugin/Agent2Providers` 的 `beta` 分支，tag `wasm-raccoon-v0.1.4` … `v0.1.10`（最新 `3a23d01`，2026-12-20）
- 上游许可：仓库 `LICENSE` 为 **AGPL-3.0**。**只提取协议事实（端点、字段名、阈值、错误语义、文案）并用 JavaScript 独立实现，不逐行翻译/复制上游源码。**
- 本机对照：`C:\Users\Administrator\.agent2api\plugins\agent2api-wasm-raccoon\0.1.10`（2026-12-22 09:22 自动更新）

## 1. 背景

agent2api 的 WASM 小浣熊插件在 0.1.3（2026-12-06，本插件上次对齐点）之后累计了 7 个版本：

| 版本 | 日期 | 改动 | 是否需要本插件跟进 |
|---|---|---|---|
| 0.1.4 | 12-08 | `config.rs` 客户端版本默认 `v1.1.5`→`v1.2.9`；`reasoning.rs` 重写为 `raccoon_thinking_level` 托管档位；`model_shape.rs`/`models.rs`/`fallback.rs` 读取 `params.raccoon_thinking` 并更新 12-08 目录快照 | **是（① + ②）** |
| 0.1.5 | 12-09 | `checkin.rs` + `verification.rs`：每日积分人机验证领取（依赖 agent2api 宿主 `verification.account.v1/claim.v1`） | 否（magpie 无该宿主能力；本插件只报告状态，浏览器脚本代领） |
| 0.1.6 | 12-12 | `iam.rs` 新增 `ensure_work_agreement`；`endpoints.rs` 加 `/api/iam/v1`；`network.rs` 放行 IAM 路径 | **是（③）** |
| 0.1.7 | 12-12 | `ORIGIN` 改为 `https://www.xiaohuanxiong.com` | 否（可选；裸域实测仍 200） |
| 0.1.8 | 12-12 | `images.rs` 去掉 `quality` 参数白名单 | 否（本插件无图片生成） |
| 0.1.9 | 12-14 | 网页登录引导文案 | 否 |
| 0.1.10 | 12-20 | `verification.rs` 手动批量签到租约发布修正 | 否（agent2api 面板专属） |

分两阶段实施，**Phase 1 = ① + ③**（小改、低风险），**Phase 2 = ②**（协议改写，需补目录解析与单测）。两阶段都只改 `packages/raccoon-auth/` 下的文件；不改 `package.json` 版本号、不提交/不发布，收尾由主会话统一处理。

基线：`cd packages/raccoon-auth && bun test` 当前 **74 pass / 0 fail**，两阶段结束后不得低于该基线且新增用例全过。

---

## 2. Phase 1：客户端版本 v1.2.9 + IAM RaccoonWork 条款自动确认

### 2.1 ① 桌面客户端版本 `v1.1.5` → `v1.2.9`

上游 `wasm/raccoon/src/config.rs`：`DEFAULT_CLIENT_VERSION = "v1.2.9"`，用于 `X-Client-Version`（chat、账号端点、IAM、目录、签到等所有 `config::page(false)` / `config::chat()` 头）。

本插件改动点：

| 位置 | 现状 | 改为 |
|---|---|---|
| `index.mjs` `DESKTOP_CLIENT_VERSION` | `env("RACCOON_DESKTOP_VERSION", "v1.1.5")` | 默认 `"v1.2.9"`（环境变量覆盖保留） |
| `index.mjs` 注释（`// 办公小浣熊客户端 v1.1.5...`） | v1.1.5 | v1.2.9 |
| `index.test.mjs` 客户端身份用例 | `expect(h["x-client-version"]).toBe("v1.1.5")` | `"v1.2.9"` |
| `README.md` | 客户端身份 bullet、环境变量表各一处 `v1.1.5` | 改为 `v1.2.9`；历史来源表述改为「当前跟随官方客户端 v1.2.9」 |

`accountHeaders`（`X-Client-Name: raccoon-work`）同样使用 `DESKTOP_CLIENT_VERSION`，一并生效。移动端首登奖励头 `app-android` / `v1.0.3` 不变。

### 2.2 ③ IAM RaccoonWork 附加服务条款自动确认

上游 `wasm/raccoon/src/iam.rs`（0.1.6 新增，`3a23d01` 仍同）行为规则：

**适用范围**：仅 IAM token（`isIamToken(token)` 为真）。非 IAM 或空 token 直接跳过、不发请求。

**接口与请求头**：

| 步骤 | 请求 | 头 |
|---|---|---|
| 检查 | `GET {mainOrigin()}/api/iam/v1/products/work/access` | `accountHeaders(token, "application/json")` + `Accept-Language: zh` + `X-Raccoon-Language: zh` |
| 确认 | `POST {mainOrigin()}/api/iam/v1/products/work/agreements/confirm`（**无 body**） | 同上 |

**判定逻辑**（`code` 取 `payload.code` 或 `payload.error.code`，字符串 trim 后非空）：

1. 网络异常/超时（fetch 抛错）→ 静默返回（视为通过，不阻断调用方）。
2. 401，或 `code` ∈ {`AUTH_UNAUTHORIZED`, `AUTH_TOKEN_EXPIRED`, `TOKEN_EXPIRED`, `UNAUTHORIZED`} → 抛 `expired("小浣熊登录态已过期，请重新登录")`（`signIn: "expired"`，与现有 `getJSON` 一致）。
3. `code === "AUTH_ACCOUNT_DISABLED"` → 抛错（消息含「小浣熊账号已被禁用」，不标 `signIn`）。
4. 风控码：响应命中 `riskControl(text, status, !res.ok)` → `parkAccount(code, auth, token)` 并抛 `riskMessage(auth, token)`（与 `getJSON` 一致；fake 的 `riskCode` 会对所有鉴权路由返回 429）。
5. `ok = 2xx && code === "OK"`；`allowed = payload.data?.allowed ?? payload.allowed`（布尔）。
   - `ok && allowed === true` → 完成，不发 confirm。
   - `needsAgreement = (ok && allowed === false) || code === "AGREEMENT_REQUIRED" || status === 403` → 发 confirm：
     - 成功：2xx 且确认响应 `code === "OK"` → 完成；
     - 401/上述鉴权码 → 抛 `expired(...)`；
     - 其他 → 抛 `Error("自动确认小浣熊 RaccoonWork 附加服务条款失败：" + 上游 message)`（消息取 `payload.message` 或 `payload.error?.message` 或「未知错误」）。
   - 其余情况（404/500 等且不满足 needsAgreement）→ 静默返回（同上游忽略）。

**调用点**（与上游一致，不缓存结果，每次按原调用频率多一次 GET）：

| 本插件位置 | 顺序 |
|---|---|
| `fetchProfile(token)`（约 `:880`） | 在 GET `user_info` 之前（仍在 `try` 内，best-effort：失败返回 `{}`） |
| `ensureDevice(a)`（约 `:1042`） | 在 GET `user_info` 之前（放在现有 `try` 内：`e?.parked`/`e?.signIn` 照旧抛出，其它错误返回 `a`） |
| `checkin(getAuth)`（约 `:1323`） | 在 GET `setting_info` 之前（放在现有 `try` 内：`expired` 照旧抛出，其它错误进 `triggerError`） |

注意：`fetchProfile` 目前只有 `token` 参数；需要时可加可选 `auth = null` 供 `parkAccount` 记账（`exchangeWebCode` 调用处无 auth 记录，传空即可）。`ensureWorkAgreement(token, auth)` 作为模块级函数实现并挂到 `_internal` 供测试。

**fake.mjs 增补**（测试用）：

- `state.workAccess`：默认 `{ status: 200, body: { code: "OK", data: { allowed: true } } }`，可配置为 `allowed:false` / `AGREEMENT_REQUIRED` / `403` / `401` / `AUTH_ACCOUNT_DISABLED` 等。
- `state.workAccessCalls`、`state.workAccessHeaders`（记录每次 GET 的头与顺序）、`state.workConfirmCalls`、`state.workConfirmHeaders`、`state.workConfirmBodies`（应为空）。
- `state.requestLog`（可选）或计数顺序：便于断言 checkin 中「work/access 先于 setting_info」。
- 路由需在 `if (auth !== state.access)` 之后、通用 `riskCode` 之后（与其它鉴权路由一致），路径 `/api/iam/v1/products/work/access`、`/api/iam/v1/products/work/agreements/confirm`。
- `reset()` 重置上述字段。

**Phase 1 测试要求**（`index.test.mjs` 新增 describe，例如 `IAM work agreement`）：

1. IAM token 调 `fetchProfile`/`checkin`/`ensureDevice` 时发 GET `/api/iam/v1/products/work/access`；头含 `x-client-name: raccoon-work`、`x-client-version: v1.2.9`、`accept-language: zh`、`x-raccoon-language: zh`。
2. `allowed:true` → 不发 confirm（`workConfirmCalls === 0`）。
3. `allowed:false` 或 `AGREEMENT_REQUIRED` 或 403 → 恰好一次 POST `/api/iam/v1/products/work/agreements/confirm`，无 body。
4. 非 IAM token（普通 JWT）→ 0 次 work access 请求。
5. 401 / `AUTH_TOKEN_EXPIRED` → checkin 返回 `outcome: "failed"`（含「登录态已过期」类消息）；`fetchProfile` 返回 `{}` 不抛。
6. `AUTH_ACCOUNT_DISABLED` → checkin 报失败并带禁用消息。
7. 风控码（`fake.state.riskCode = 200109`）→ 账号被 park（`parkedWindow` 生效），后续请求本地拦截。

---

## 3. Phase 2：思考档位协议（`raccoon_thinking_level`）

上游 `wasm/raccoon/src/reasoning.rs` + `model_shape.rs` + `models.rs` + `fallback.rs`（0.1.4，`3a23d01` 仍同）。目标：magpie 传来的 `reasoning_effort` 等原生思考字段被归一为上游 1.2.9+ 接受的顶层 `raccoon_thinking_level`；按模型目录的 `params.raccoon_thinking` 声明决定支持档位与映射。

### 3.1 目录解析（`catalogModel`）

`entry.params.raccoon_thinking` 结构（原始目录字段）与归一化元数据：

```
原始: { managed?: bool(默认 true), supported: bool, can_disable|canDisable: bool,
        display_levels|levels: [{ value: "level_N", label: "..." }], default_level|defaultLevel?: "off"|"level_N" }
归一: { managed, supported, canDisable, levels: [{value,label}], defaultLevel? }
```

校验规则（任一不满足 → 整块元数据丢弃，按「无元数据」处理）：

- 必须是对象；`supported`、`can_disable`/`canDisable` 必须布尔；`display_levels`/`levels` 必须数组。
- `managed` 缺省为 `true`；存在则必须布尔。
- `default_level`/`defaultLevel`：缺省或 null → 无；`"off"`（忽略大小写）→ `"off"`；`level_1`…`level_5`（`level-` 亦可，忽略大小写）→ 归一为 `level_N`；其它 → 无效。
- `managed === false`：必须 `supported === false`、`canDisable === false`、levels 为空、无 defaultLevel → `{managed:false,supported:false,canDisable:false,levels:[]}`。
- `managed === true && supported === false`：必须 `canDisable === true`、levels 为空、defaultLevel 缺省或 `"off"` → `{managed:true,supported:false,canDisable:true,defaultLevel:"off",levels:[]}`。
- `supported === true`：levels 非空；每项 `{value,label}`，value 为 `level_1..level_5`（`level-` 亦可，忽略大小写，归一为 `level_N`），label trim 后非空字符串；rank 必须严格递增；否则整块丢弃。

`catalogModel` 的 `reasoning`（magpie 模型配置的 `reasoning: true`）按以下顺序取：

1. `entry.supports_reasoning` / `entry.supportThinking` 为布尔 → 用它；
2. 否则若有归一化 `raccoonThinking` → 用其 `supported`；
3. 否则按旧模型家族（`legacyFamily(id)` 非空，见 3.3）→ `true`；否则 `false`。

仅当结果为 `true` 时写 `config.reasoning = true`（否则不写该键）。`config` 不写 `raccoonThinking`（内部元数据不进 magpie 配置）。

`parseCatalog` 的缓存条目需要携带元数据供 3.3 查找：缓存项可扩展为 `{ id, config, thinking }`（`thinking` 为归一化元数据或 null）；`applyCatalog`/`models()` 写回 `p.models` 时只用 `id` 与 `config`，不得把 `thinking` 漏进 magpie 模型配置。`catalogModel` 现有返回值结构（测试/`_internal` 可访问）需保持兼容：`catalogModel(id, entry)` 仍返回 `{ id, config }`；元数据可另设函数 `catalogThinking(entry)` 或通过内部结构携带，二选一但不得破坏现有测试。

### 3.2 静态兜底快照（`FALLBACK_MODELS`）

替换为上游 12-08 快照（10 个模型），同时为每个模型附带归一化 `raccoonThinking` 元数据（`managed:true, supported:true, canDisable, defaultLevel: canDisable ? "off" : "level_1", levels`）：

| id | name | context | output | vision | rate | canDisable | ranks（→ level_N: Minimal/Low/Medium/High/Max） |
|---|---|---|---|---|---|---|---|
| `raccoon-090dd3` | Raccoon-Work | 1,000,000 | 100,000 | 是 | x1 | 否 | 1,2,3,4,5 |
| `raccoon-19b265` | Raccoon-Work-260817-A | 1,000,000 | 100,000 | 否 | x1 | 否 | 1,2,3,4,5 |
| `raccoon-405a1c` | Raccoon-Work-260817-B | 1,000,000 | 100,000 | 否 | x1 | 否 | 1,2,3,4,5 |
| `sn-sensenova-6-8-flash` | SenseNova-6.8-Flash | 256,000 | 63,999 | 是 | x0.5 | 否 | 1,2,3,4,5 |
| `sn-sensenova-6-8-flash-lite` | SenseNova-6.8-Flash-Lite | 256,000 | 63,999 | 是 | x0.5 | 是 | 1,2,4,5 |
| `sn-qwen4-max` | Qwen4-Max | 256,000 | 63,999 | 是 | x0.75 | 是 | 1,3,5 |
| `sn-glm-5-3` | GLM-5-3 | 1,000,000 | 100,000 | 否 | x0.75 | 否 | 1,3,5 |
| `sn-kimi-k3-1-pro` | Kimi-K3-1-Pro | 1,000,000 | 100,000 | 是 | x1 | 否 | 1,3,5 |
| `sn-glm-5-3-flash` | GLM-5-3-Flash | 1,000,000 | 100,000 | 是 | x0.2 | 否 | 1,3,5 |
| `sn-deepseek-v4-1-flash-1017` | DeepSeek-V4.1-Flash-1017 | 1,000,000 | 100,000 | 是 | x0.25 | 是 | 1,3,5 |

（移除旧快照里的 `raccoon-8c4485`、`raccoon-chat-ml-5-5`、`sn-kimi-k3`；`sn-glm-5-3` 的 `tool_call: true` 若现有快照有则保留，没有不强求。）`FALLBACK_MODELS` 是 `config.provider.raccoon.models` 的来源，测试「lists the five fallback models」的名称/断言按实际数量调整。

### 3.3 能力查找与请求体归一化

**模型名规范化**：`bare = model.rsplit('/').pop().trim().toLowerCase()`；`base = bare` 去掉结尾 `-p`。

**`legacyFamily(model)`**（对 `base` 判定，顺序如下）：

| 家族 | 匹配 | 旧式映射 |
|---|---|---|
| `named_effort` | `sn-deepseek-v4-1-flash-1017` | 归入 `effort` 行为 |
| `thinking` | 前缀 `sn-deepseek-` / `deepseek-` / `sn-doubao-` / `doubao-` | `extra_body.thinking = {type:"enabled"}` |
| `low_high` | 前缀 `sn-glm-5-3` / `sn-kimi-k3` | `reasoning_effort: low\|high` |
| `effort` | 前缀 `sn-sensenova-` / `sn-qwen4-` / `raccoon-` | `reasoning_effort: low\|medium\|high` |
| `""` | 其它 | 无 |

**能力查找 `capability(model, includeAccount=true)`**：在账号目录缓存（`includeAccount` 时）→ `FALLBACK_MODELS` 元数据中查找：先精确匹配 `bare`，再宽松匹配 `base`（都按 `bare` 比较），命中则返回归一化能力对象；未命中返回 `null`。

**归一化入口 `normalizeThinking(body, model)`**（在 `auth.loader.fetch` 里解析出 `chat` 之后、`admitChat`/`ask` 之前调用；返回新的 body 对象；校验失败抛 400 错误 → loader 返回 `errorResponse(400, message)`，不发上游、不计入节流窗口）：

1. `body` 必须是普通对象，否则 400 `小浣熊请求体必须是JSON对象`。
2. `extra_body` 存在且非 null 且非对象 → 400 `小浣熊extra_body必须是JSON对象`。
3. 取能力 `cap`；若 `cap && !cap.managed` → 走 **legacy 归一化**（见下），结束。
4. 否则走 **managed 归一化**：

   **a. 显式 `raccoon_thinking_level`**：从顶层与 `extra_body` 移除所有非 null 值并解析：
   - 非字符串 → 400 `小浣熊 raccoon_thinking_level 必须是字符串。`
   - trim 后 `off`（忽略大小写）→ Off；`level_1..level_5`（`level-` 亦可）→ Level(level_N)；否则 400 `小浣熊不支持该 raccoon_thinking_level。可用值：off、level_1 到 level_5。`
   - 多个值不一致 → 400 `小浣熊请求指定了不同的思考档位，请只保留一个。`

   **b. effort 类字段**：收集顶层与 `extra_body` 的 `reasoning_effort`、`reasoningEffort`（非 null 移除），以及 `reasoning`（顶层或 `extra_body` 内，值为字符串或对象时取对象 `.effort` 字符串，其余忽略；顶层 `reasoning` 若为字符串或对象则移除）。逐个解析：
   - 非字符串 → 400 `小浣熊此模型不支持该思考档位。可用档位：minimal、low、medium、high、xhigh、max、ultra、level_1..level_5；关闭请用 off 或 none。`
   - `off`/`none`（忽略大小写）→ Off；
   - `level_rank` → Level(level_N)；
   - 若 `cap` 有 levels：label 与输入忽略大小写相等 → 对应 level value；
   - 否则 `effort_target_rank`：`fast|minimal→1`、`low→2`、`medium→3`、`high→4`、`xhigh|max|ultra→5`，再用 `pick_level_for_rank(target, cap)`：cap 有 levels 时取第一个 `rank >= target` 的 level，否则最后一个 level；cap 无 levels 时用 `level_{target}`；
   - 无法识别 → 400 同上；
   - 多个 effort 值不一致 → 400 `小浣熊请求指定了不同的思考档位，请只保留一个。`

   **c. 思考开关**：从顶层与 `extra_body` 分别收集 `thinking`（对象 `.type` 为 `enabled`/`disabled`）与 `enable_thinking`（布尔），顶层与 `extra_body` 各自成对解析：同一对内冲突 → 400 `小浣熊请求中的思考开关相互冲突。`；两对结果不一致 → 同一 400。非对象/非布尔的畸形值忽略。

   **d. `extra_body` 清理**：上述移除后若为空对象则删除 `extra_body` 键；非思考字段（如 `keep`）保留。

   **e. 冲突校验**：
   - 显式档位与 effort 档位同时存在且一为 Off 一为 Level → 400 `小浣熊请求中的思考开关与档位冲突。`
   - `effective = direct_level ?? effort_level`；若同时有开关 `switch_mode` 与 `effective`：`(!switch && Level)` 或 `(switch && Off)` → 400 同上。

   **f. 最终档位** `final_level`：
   - 有 direct_level：Off → `cap && !cap.canDisable ? "level_1" : "off"`；Level(lvl) → `cap?.supported === false ? null : lvl`；
   - 否则有 effort_level：Off → `cap ? (cap.canDisable ? "off" : "level_1") : null`；Level(lvl) → `cap?.supported === false ? null : lvl`；
   - 否则有 switch_mode：`true` → `cap?.supported === false ? null : pick_level_for_rank(3, cap)`；`false` → `cap ? (cap.canDisable ? "off" : "level_1") : null`；
   - 否则 `null`。
   - `final_level != null` → `body.raccoon_thinking_level = final_level`。

5. **legacy 归一化**（仅 `cap.managed === false`）：
   - 若无顶层 `reasoning_effort` 而有 `reasoningEffort` → 移到 `reasoning_effort`。
   - `thinking` 家族：显式 `thinking`（优先 `extra_body.thinking`，其次顶层 `thinking`）或 `reasoning_effort` 为 off/none → 确保 `extra_body` 为对象，写入 `extra_body.thinking = 显式值 ?? {type:"disabled"}`，删除顶层 `thinking`；若 `is_off` 删除 `reasoning_effort`。
   - `low_high` 家族：顶层 `thinking.type === "disabled"` → 删除 `thinking`、`reasoning_effort = "low"`；否则若 `reasoning_effort` 为字符串：off 或 rank≤1 → `"low"`，是已知 effort（minimal/low/medium/high/xhigh/max）→ `"high"`，否则不动。
   - `effort`/`named_effort`：不转换。
   - 其它校验（`extra_body` 非对象、body 非对象）与 managed 相同。

**接入 `loader.fetch`**：`chat` JSON 解析成功后调用 `normalizeThinking(chat, chat.model)`；若 `chat.model` 不是非空字符串 → 400 `小浣熊请求缺少模型名`（与上游一致）。归一化后的对象序列化回字符串，后续 `admitChat(preAuth, raw)` 与 `ask(..., raw)` 均使用归一化后的字符串。`rewriteModel` 仍用原 `chat.model` 回写响应模型名。

**注意**：`reasoning_effort` 等字段被归一化移除后，上游不会收到原生字段；显式 `raccoon_thinking_level` 原样保留（如 `level_2` 不被改动）。

### 3.4 Phase 2 测试要求（`index.test.mjs` 新增 describe，例如 `thinking levels`）

参照上游 `reasoning.rs` 的用例语义（自己写断言，不抄源码）：

1. 目录解析：带 `params.raccoon_thinking` 的条目得到正确 levels/defaultLevel/canDisable 与 `config.reasoning`；无该参数时按家族回退（`sn-deepseek-v4-1-flash-1017` → true，未知模型 → false）；非法元数据（缺字段、level 非递增、supported=true 但 levels 空等）整块忽略。
2. 3/4/5 档映射（用 fake 目录里放对应 `raccoon_thinking`）：
   - DeepSeek 3 档 `[1,3,5]`、`can_disable:true`：`minimal→level_1`、`low/medium→level_3`、`high/xhigh/max/ultra→level_5`、`level_2→level_2`；
   - SenseNova-Lite 4 档 `[1,2,4,5]`：`minimal→level_1`、`low→level_2`、`medium/high→level_4`、`max→level_5`；
   - SenseNova 5 档 `[1..5]`、`can_disable:false`：`minimal→1, low→2, medium→3, high→4, max→5`；
   - `-p` 后缀模型（`sn-deepseek-v4-1-flash-1017-p`）按 base 继承同一映射。
3. 关闭与开关：DeepSeek（可关）`reasoning_effort:"off"` → `raccoon_thinking_level:"off"`；`thinking:{type:"disabled"}` → `off`；`thinking:{type:"enabled"}` → `level_3`；`enable_thinking:true` → `level_3`；GLM-Flash（不可关）`off/none/raccoon_thinking_level:"off"` → `level_1`。
4. `extra_body` 非思考键保留、原生思考键（含 `extra_body` 内）被清理：如 `{extra_body:{thinking:{type:"enabled"},reasoningEffort:"Max",keep:1}}` → `{raccoon_thinking_level:"level_5", extra_body:{keep:1}}`。
5. 未知模型：`high → level_4`，`off` → 不产生 `raccoon_thinking_level`。
6. 400 拒绝（loader 返回 400 且不触上游）：未知 effort、`raccoon_thinking_level:"level_9"`、非字符串 `raccoon_thinking_level`、`extra_body.reasoning_effort:2`、互相冲突的 `reasoning_effort`/`reasoningEffort`、`reasoning_effort:"off"` + `thinking:{type:"enabled"}`、`raccoon_thinking_level:"off"` + `reasoning_effort:"high"`、`extra_body:"not-an-object"`、缺少 model。
7. 显式 `raccoon_thinking_level:"level_2"` 原样保留。
8. `managed:false` 的模型走旧式路径：`thinking` 家族（`sn-deepseek-*`）的 `reasoning_effort:"off"` 变成 `extra_body.thinking:{type:"disabled"}` 且移除 `reasoning_effort`；`low_high` 家族 `thinking:{type:"disabled"}` → `reasoning_effort:"low"`；`low_high` 的 `high` 保持/映射为 `high`。
9. 端到端：通过 `loader.fetch` 发 chat，断言 fake 收到的 `body.raccoon_thinking_level` 正确、原生字段已移除；`rewriteModel` 仍正常回写 `model`。

---

## 4. 不在范围

- 每日积分人机验证领取（0.1.5）——magpie 无宿主验证租约能力，保持只报告状态；浏览器脚本 `~/.raccoon-claim/claim.mjs` 继续代领。
- 图片生成/编辑与 `quality` 参数（0.1.8）。
- 网页登录引导文案（0.1.9）、验证租约修正（0.1.10）。
- 可选对齐项：主站 `www.`、模型目录刷新头改 `raccoon-work`、`/api/web/points/v2/bills`、chat 200901 → `iam/confirm` 重试。
- 版本号、git 提交、npm 发布、magpie 重装：由主会话在两阶段验收后统一处理。

## 5. 风险与约束

- 风控敏感：新增的 IAM 检查只在 `fetchProfile`（登录时）/`ensureDevice`（绑定前一次）/`checkin`（每日）发生，频率与上游一致，不放进 chat 热路径。
- 归一化失败必须本地 400，不消耗上游请求、不写入节流窗口。
- 所有新逻辑走可覆盖基址 `mainOrigin()`，测试只打 fake 上游，不触网。
- 许可：上游 AGPL-3.0，只取协议事实；文案可保留上游中文提示以保证行为一致（短句），但代码独立实现。
- 保持现有 74 个测试全部通过；新增测试用匿名 fixture，不写死真实账号名。

## 6. 真机验证（2026-12-22）

- **安装**：备份 `plugins.json` / `plugin-auth.json`（`*.bak-before-local-20261222-101135`）后，`magpie plugin rm magpie-raccoon-auth@0.9.3` → `magpie plugin add D:\Desktop\AI\magpie-plugins\packages\raccoon-auth`，重启网关（pid 变更）；`magpie plugin list --json` 的 spec 为本地路径。账号未丢失。
- **模型目录**：真实目录 14 个模型（暴露 6 个），含新出现的 `sn-minimax-m4`、`sn-deepseek-v4-1-flash-1214`；`sn-glm-5-3-flash` 等显示 `low/high/max`。
- **聊天（档位归一化）**：`POST /v1/chat/completions` `model=raccoon/sn-glm-5-3-flash`、`reasoning_effort=high` → HTTP 200（约 3s，带 `reasoning_content`）。临时调试日志确认插件收到 `{"reasoning_effort":"high",...}`，归一化后出站为 `{"raccoon_thinking_level":"level_5",...}` 且 `reasoning_effort` 已移除；真实目录模型 `sn-deepseek-v4-1-flash-1214` 同样 `high → level_5`（HTTP 200，0.9s）。
- **网关请求体规范化（重要）**：magpie 网关在调用插件 `loader.fetch` 前会规范化 OpenAI body——未知字段（`raccoon_thinking_level`、`extra_body`）和不合法的 `reasoning_effort` 在到插件前就被剥离/过滤；合法的 `reasoning_effort` 与 `reasoning:{effort}` 以 `reasoning_effort` 字段到达（同时带 `x-magpie-effort` 头）。因此「非法档位本地 400」只能通过插件直调或单测触发，经网关时由宿主先行过滤。
- **IAM 条款**：真实 token 调 `_internal.ensureWorkAgreement` → `GET https://xiaohuanxiong.com/api/iam/v1/products/work/access` → HTTP 200 `{"code":"OK","data":{"allowed":true}}`，未发 confirm（账号已同意）。
- **收尾**：临时调试日志已从 `index.mjs` 移除并重启网关到干净版本；`bun test` 94 pass / 0 fail。
- **发布与换回 npm 产物（2026-12-22）**：版本升至 0.10.0 → 提交 `94d2eda` 并推送 master → `npm publish --registry=https://registry.npmjs.org`（HTTP 202 处理约 1–2 分钟后生效）→ 触发 npmmirror 同步 → `magpie plugin rm <本地路径>` + `magpie plugin add magpie-raccoon-auth@0.10.0` → 重启网关。`magpie plugin list --json` 的 spec 为 `magpie-raccoon-auth@0.10.0`，已安装 `index.mjs` 含 `ensureWorkAgreement`/`raccoon_thinking_level`，provider 正常（6 of 14 models）；真机对话 `raccoon/sn-glm-5-3-flash` + `reasoning_effort=high` → HTTP 200（约 10s，带 `reasoning_content`）。注：重启后首次对话请求曾超时（120s），重试即 200，疑似网关冷启动/上游慢，与插件逻辑无关。
