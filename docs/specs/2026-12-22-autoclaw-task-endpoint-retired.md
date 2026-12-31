# AutoClaw 两地区：旧任务接口下线（404）的降级修复 + 新手任务（identity-tasks）接入

- 日期：2026-12-22
- 仓库：`magpie-plugins`，包 `packages/autoclaw-cn-auth`（0.8.0 → 0.9.0）
- 参考：agent2api beta 分支 `wasm/autoclaw{,-intl}/src/{checkin,campaigns}.rs`（0548451，2026-12-21）
- 状态：**已实施（0.9.0，2026-12-22）**

## 1. 背景与根因

2026-12-18 起上游下线了旧客户端任务接口：

| 接口 | 现状（2026-12-22 实测，插件同款指纹） |
|---|---|
| `GET /autoclaw-proxy/proxy/autoclaw-task-list` | **HTTP 404** `404 page not found`（两地区一致） |
| `POST /autoclaw-proxy/proxy/autoclaw-task-complete` | **HTTP 404**（同上） |
| `GET /asset-operation/api/v1/checkin/card` | 200 正常（签到卡未受影响） |
| `GET /agent-assetmgr/api/v1/identity-tasks?biz_app_id=autoclaw&client_version=2.2.0&os=win` | 200，`{code:0, data:{all_tasks_completed, tasks:[…]}}` |
| `POST /agent-assetmgr/api/v1/identity-tasks/complete` | 200 信封 + 业务码（400001 参数问题） |

后果：`checkin()` 的任务段把 404 当普通失败抛出 → magpie 台账连续 5 天 `failed：AutoClaw 接口返回 HTTP 404`，每日签到的任务积分段（+200）消失，签到卡（+300）照常。流水实证（185 账号）：12-17 前每天 200+300，12-18 后只有 `autoclaw_checkin_daily +300`。

桌面端 2.5.3 的 `main.cjs` 已无 `autoclaw-task-*` 字符串——官方客户端同步迁走，只保留签到卡。**上游没有为「每日签到 200」提供替代领取入口**（agent2api beta 同样没有：它的 `run_daily_task` 对 404/410 返回 `TaskPart::Inactive`，实际入账也只有卡 300）。

### 1.1 agent2api beta 的新增量

`wasm/autoclaw{,-intl}/src/campaigns.rs` 新增「新手任务」（identity-tasks）查询与按项领取：

- 查询：`GET {host}/agent-assetmgr/api/v1/identity-tasks?biz_app_id=autoclaw&client_version=2.2.0&os=win`，走通用 `client::get`（即插件的 `userapiHeaders` 同族签名头，无需 UA 特化）。
- 响应：`data.tasks[]`，元素字段 `task_category`（或 `category`/`id` 兜底）、`status`、`title`（或 `task_name`/`name`）、`reward_points`、`description`、`desc`、`status_description`、`point_description`。
- 状态语义：`status == "claim"` 才可领；`completed | claimed | done` 已领；其余（`todo` 等）未达成。
- 领取：`POST {host}/agent-assetmgr/api/v1/identity-tasks/complete`，body：

```js
{ biz_app_id: "autoclaw", client_version: "2.2.0", os: "win",
  source_id: "autoclaw", device_id: <账号 device_id>, task_category: <category> }
```

- 领取后回查列表确认（`handle_task_reply` 的 verify 回调），800ms 后复核一次。
- 业务码：401 → auth；`(200..300) && code==0` 成功（`data.already_completed`）；4xx（非 408/429）或 `code != 0` → 拒绝。
- 本机六个账号（两地区）实测 `tasks:[]` 全空——当前无人有可领新手任务，但接口对全部账号可读。

### 1.2 magpie 插件受影响面

| 函数 | 行为 | 需改 |
|---|---|---|
| `checkin()` 任务段（`callTaskList` + `press`） | 404 → 抛 `AutoClaw 接口返回 HTTP 404` → `signin.kind: failed` | **是**：404/410 → 任务段 `inactive`（消息「签到任务接口已下线」） |
| `checkin()` 其余段（活动奖励、签到卡、credit 核对） | 正常 | 否 |
| `usage()` 窗口的 task-list 行 | `callTaskList` 失败时已按 null 处理（现状 404 → `!res.ok → null`）→ 每日签到行显示「任务列表不可用」路径 | 检查：404 时的窗口文案（见 §3.3） |
| 新手任务 | 无 | **新增**（对齐 agent2api） |

## 2. 设计

### 2.1 任务段 404/410 降级（`checkin()`）

`callTaskList` 与 `press`（`userapiRequest("POST", TASK_COMPLETE_PATH, …)`）目前把非 2xx 一律当失败。改为：

- `callTaskList`：HTTP 404/410 → 返回哨兵值 `RETIRED`（区别于 `null`=不可解析），调用方据此跳过任务段，消息「签到任务接口已下线」，`signin.kind` 不再 failed。
- `press`：HTTP 404/410 → `{ kind: "retired" }`（列表可读但提交接口下线的兜底；列表已 RETIRED 时不会走到这里）。
- 任务段结果合并：`retired` 的 rank 介于 `failed` 与 `inactive` 之间不合适——直接映射 `inactive`，但消息保留「签到任务接口已下线」段，outcome 合并规则不变（card 决定整体）。
- 401/403 语义**不变**（先于 404 判定，quota/banned 仍抛 `signIn: kept`）。

### 2.2 新手任务段（`checkin()`，任务列表之后）

对齐 agent2api beta 的语义，但**不引入**它的手动 campaigns 面板（magpie 的 checkin 契约是自动签到）：

```
任务列表 RETIRED 或读完之后：
  GET identity-tasks（10s 超时，失败/null → 跳过该段，不阻断）
  tasks[] 中 status=="claim" 的项逐个：
    POST identity-tasks/complete（六字段 body，device_id 取账号记录）
    → code==0：回查 identity-tasks 确认该项变为 completed/claimed/done
      → 已完成：credit += reward_points，消息「新手任务 {title} +N」
      → 未完成（800ms 后复核一次仍 claim）：不计 credit，消息「新手任务 {title}：领取结果未确认」
    → code!=0（非 auth）：消息「新手任务 {title}：{msg}」，不重试
  其余项（completed/claim 之外）不触碰
```

- 鉴权失效（401 / 410000 / 400000）与任务段一致：直接抛 expired。
- 幂等：上游按 category 天然幂等（`already_completed`），不需要本地幂等键；magpie 的 30 分钟轮询重试由上游幂等兜住。
- `credit` 计入 `outcome: claimed` 的合计（与签到卡同样进 `applyCreditCheck` 的到账核对链）。
- `checkin()` 顺序保持：活动段 → 卡段 → （dayNotTurned 提前返回不变）→ 任务段（新增降级）→ 新手任务段（新）→ 合并。

### 2.3 `usage()` 的新手任务窗口

不新增窗口（避免噪声；本机全部账号 tasks:[]）。仅当 `callTaskList` 返回 RETIRED 时「每日签到」行文案改为 `任务接口已下线（+300 签到卡）` 口径——现状是行内显示「任务列表不可用」，语义不够准确。

### 2.4 不做

- 不删 `TASK_LIST_PATH`/`TASK_COMPLETE_PATH` 常量与 401/403 分支（上游可能恢复；agent2api beta 也保留双链路）。
- 不做手动活动面板/兑换码（`campaigns.rs` 的 `preview/claim/redeem`），magpie 契约无对应入口。
- 不动 `promotion`（登录活跃）与签到卡链路。
- 不动 intl 的裸数组解析（identity-tasks 两地区都是 `{code,data}` 信封，实测一致）。

## 3. 改动清单

| 文件 | 改动 |
|---|---|
| `index.mjs` | `IDENTITY_TASKS_PATH`/`IDENTITY_COMPLETE_PATH`/`NEWBIE_CLIENT_VERSION` 常量；`callTaskList` 返回 `RETIRED` 哨兵；`press` 的 `retired` kind；`callIdentityTasks`/`claimNewbieTask` 新函数；`checkin()` 接入降级与新手任务段；`_internal` 导出新函数 |
| `fake.mjs` | `taskListMode` 增加 `retired`（404）；identity-tasks 路由（可配置 `newbieTasks` 数组、`newbieCompleteCode`）；complete 校验六字段 body、翻状态、记录 `identityCalls`/`identityCompleteCalls` |
| `index.test.mjs` | 新用例（§4），既有用例全绿 |
| `intl.test.mjs` | intl 实例的 retired 降级 + 新手任务用例 |
| `README.md` | 12-18 接口下线说明、404 降级语义、新手任务链路 |
| `package.json` | 0.8.0 → 0.9.0 |

## 4. 测试用例（fake-only）

1. task-list 404：`signin.kind` 为 `inactive`（不再是 failed），消息含「签到任务接口已下线」；签到卡照常领/已领；credit 只含卡。
2. task-list 200 + task-complete 404（列表可读、提交下线）：`press` 返回 retired → 任务段 inactive，消息含下线文案。
3. 任务段 retired + 卡 claimed：整体 `outcome: claimed`，credit = 卡金额。
4. 任务段 retired + 卡 done：整体 `done`。
5. 任务段正常（fake 未开 retired）：行为与现状完全一致（回归，既有用例覆盖）。
6. 新手任务：fake 配一个 `status:"claim"` 项 → checkin 调 complete → 回查翻为 completed → 消息含「新手任务 … +N」，credit 计入。
7. 新手任务 complete 后复核仍 claim：不计 credit，消息含「领取结果未确认」。
8. 新手任务 `code!=0`：消息含上游 msg，不重试（`identityCompleteCalls == 1`）。
9. 新手任务全空（`tasks:[]`）：不发 complete，消息无新手任务段。
10. 新手任务查询失败（5xx）：跳过该段，签到其余部分不受影响。
11. 新手任务鉴权失效（401/410000）：抛 expired。
12. 新手任务「已领」项（completed）：不触碰 complete。
13. intl 实例：同 1/6 两条（retired 降级 + 新手任务领取）。
14. usage：task-list retired 时每日签到行文案含「已下线」。
15. 既有 212 用例全绿。

## 5. 验收标准

- `bun test` 全绿（≥ 225 用例），fake-only、零外网、状态文件隔离。
- 真机（本机六账号两地区）：checkin 消息含「签到任务接口已下线；签到卡…」，outcome 不再 failed；identity-tasks 查询 200。
- 404 降级不掩盖 401/403 的既有语义（测试用例 5 + 既有 quota/banned 用例）。
- README 与实现一致。

## 6. 风险

- `identity-tasks/complete` 的 body 六字段来自 agent2api beta 源码；本机账号 tasks:[] 无法实测「真领取成功」路径——首次真实命中时以回查确认为准（拿不到确认就不计 credit，不会虚报）。实测 400001 已验证字段名不匹配时的错误形态（预期：有任务可领时字段被接受）。
- 上游若恢复旧接口，降级分支自然失效回到旧链路（404 判定是运行时的，无版本耦合）。
- 新手任务的 `reward_points` 与到账金额可能不一致（对齐 credit 核对链兜底）。
