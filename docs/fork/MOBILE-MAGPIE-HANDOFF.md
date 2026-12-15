# 手机端 `/magpie` 二级页服务端接入交接文档

> 状态：定稿上线（PR #39 已通过 CI 并合入 `main`，生产服务器已部署并完成脱敏端到端实测）  
> 适用扩展：`extensions/mobile-console`（基路径 `/aurabot/api/ext/mobile-console`）  
> 关联契约：[MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md)

---

## 一、服务端状态（已上线并完成实测）

- **PR**：[#39](https://github.com/Rim-pm/dsh-aurabot-qq/pull/39)（分支 `feat/mobile-console-magpie` → `Rim-pm/dsh-aurabot-qq:main`，`PR Check` 全绿通过）
- **合入 `main` 提交**：`f7078930`（Merge commit；功能提交 `33557924`）
- **部署结果**：已通过 `npm run deploy` 单向发布到生产服务器（`9707fbf -> f707893`），`rimbot-dsh.service` 与 `magpie.service` 均为 `active`，OneBot QQ 网关全程 `connected`
- **生产脱敏实测摘要**：
  - 未带 Bearer 访问 `GET /magpie/overview` → 返回 `{ ok: false, code: 401 }`；
  - 带 Bearer 访问 `GET /magpie/overview` → 返回 `ok: true, available: true, gatewayOnline: true, version: '0.1.6343', cliReady: true`（`providerCount: 1`、`accountCount: 2`、`enabledModelCount: 25`、`totalModelCount: 103`、主用槽位标注 `trae-cn/deepseek-v4.1-flash` 被 5 个模块槽位引用），全响应体零密钥/凭据/3430 Web 管理面泄露；
  - 带 Bearer 访问 `GET /magpie/history?range=24h|7d` → 正常返回 `2` 条合并时间序列及 `hour` / `day` 消耗桶，确认扩展环形快照 `magpie-history.json` 正常落盘；
  - 带 Bearer 调用 `POST /magpie/quota/refresh` → 返回 `HTTP 200, ok: true, cooldownSec: 30`；
  - 带 Bearer 访问 `GET /overview` → 向后兼容附带 `magpie` 轻量摘要；
  - 槽位保护与安全往返开关实测：尝试直接停用在用模型 `trae-cn/deepseek-v4.1-flash` 被拦截（`code: 400, reason: 'model_in_use', canForce: true`）；使用未被引用的测试模型 `trae-cn/minimax-m2` 完成 `OFF -> ON -> OFF` 往返切换，`prevEnabled` 与 `rev` 均准确恢复，线上 25 个在用模型与 `magpie.service` 零受影响。

---

## 二、安全边界与能力清单

1. **已开放能力**：
   - 实时查看本机 Magpie 网关连通态、Provider / 账号脱敏额度窗口（剩余百分比、已用/上限/余量、重置时间与倒计时、冷却/限流/停用状态）、全量模型目录及启停状态、Aurabot 槽位引用标注。
   - 按 `24h` / `7d` / `30d` 拉取额度变化时间序列（融合 Magpie `quota-history` 与扩展轻量环形快照 `magpie-history.json`）及网关消耗分桶（`hour` / `day`）。
   - 带限流的手动触发刷新额度（`6 次/分/IP`，上游 Magpie 本身另有每卡 30 秒防风控缓存）。
   - 仅模型级启停开关（通过 `execFile` 数组传参执行 `magpie provider models <provider> <+|->model`，即时热生效，不重启 `magpie.service`）。
2. **明确不做**：
   - 不做 Provider 级开关、不做 `magpie.service` 进程启停/重启、不透传 `127.0.0.1:3430` Web 管理面。
   - 不读取也不下发 `plugin-auth.json`、`logins.json`、`caller-keys.json`、`trae-session-salt`、`MAGPIE_GATEWAY_KEY`、API Key、Cookie 或未打码邮箱。

---

## 三、完整路由总表（前缀 `/aurabot/api/ext/mobile-console`）

所有 `/magpie/*` 路由均走 `mobile-console` Bearer 鉴权；`mobile-console` 扩展本身停用时由宿主管理面闸直接拦截并返回 **HTTP `403`**。`magpieGatewayUrl` 留空或非本机回环地址时，先验 Bearer，再返回 `{ ok: false, moduleOff: true, message }`。

| 方法 | 路径 | Query / Body | 限流（按客户端 IP） | 常见错误码与降级语义 |
|---|---|---|---|---|
| `GET` | `/overview` | 无（向后兼容新增可选 `magpie?` 摘要） | 无 | 网关未启用测试态或未配置时可省略 `magpie`；在线/离线见 `magpie.available` |
| `GET` | `/magpie/overview` | 无 | `60/分` | `401` 未鉴权；`moduleOff: true` 未配/非回环；网关离线无缓存回 `200 { ok: true, available: false, reason: 'not_installed' \| 'gateway_timeout' }`；离线有磁盘只读缓存回 `degraded: true` |
| `GET` | `/magpie/history` | `?range=24h\|7d\|30d&provider=`（默认 `7d`） | `30/分` | `401` 未鉴权；`400` 非法 `range` 或非法 `provider`；`moduleOff: true`；离线有本地环形缓存时回 `degraded: true` |
| `POST` | `/magpie/quota/refresh` | `Content-Type: application/json`，Body `{ provider?: string }`（可传 `{}`） | `6/分` | `401` 未鉴权；`400` 非 JSON 或非法 `provider`；`429` 触发限流（带 `retryAfter`）；`502`/`504` 网关离线/超时 |
| `POST` | `/magpie/model/toggle` | `Content-Type: application/json`，Body `{ modelId \| (provider+model), enabled, rev?, requestId?, force? }` | `20/分` | `401`；`400` 非法参数/注入字符/`core_slot_in_use`/`model_in_use`/同 `requestId` 改参；`404` 模型不在目录；`409` `rev` 冲突；`429` 限流；`502` 离线或 CLI 失败 |

---

## 四、可直接落盘的 TypeScript 契约（`src/api/contracts/magpie.ts`）

```ts
// RimBotAppStart: src/api/contracts/magpie.ts
// 对应后端：extensions/mobile-console/lib/magpie.mjs 与 core-routes.mjs (/overview)

export type MagpieHealthStatus =
  | 'ok'
  | 'low'
  | 'exhausted'
  | 'cooldown'
  | 'error'
  | 'off'
  | 'unknown'

export type MagpieOfflineReason =
  | 'not_installed'
  | 'gateway_offline'
  | 'gateway_timeout'

/** GET /ext/mobile-console/overview 可选轻量摘要（仅在告警/低额度时供总览页顶部 Notice 消费） */
export interface MagpieOverviewBadge {
  available: boolean
  healthy: boolean
  gatewayOnline: boolean
  accountCount: number
  lowQuotaCount: number
  cooldownAccountCount: number
  minRemainingPct: number | null
  enabledModelCount: number
  totalModelCount: number
  fetchedAt: number | null
}

export interface MagpieSlotRef {
  slotId: string
  label: string
}

export interface MagpieUsageMetrics {
  calls: number
  errors: number
  credits: number | null
  costUSD: number | null
}

export interface MagpieQuotaWindow {
  name: string
  usedPct: number | null
  remainingPct: number | null
  usedAmount: number | null
  remainingAmount: number | null
  limitAmount: number | null
  unit: string | null
  resetsAt: string | null
  resetInSec: number | null
  runsOutAt: string | null
  runsOut: number | null
  free: boolean | null
  holdsWhy: string | null
  spendWhy: string | null
  cooldown: boolean
  exhausted: boolean
  error: string | null
}

export interface MagpieAccountQuota {
  id: string
  provider: string
  providerName: string
  accountLabel: string
  kind: string | null
  plan: string | null
  on: boolean
  isLastServed: boolean
  readAt: string | null
  lastServedAt: string | null
  status: MagpieHealthStatus
  statusReason: string | null
  minRemainingPct: number | null
  windows: MagpieQuotaWindow[]
  usage7d: MagpieUsageMetrics | null
}

export interface MagpieProviderSummary {
  id: string
  name: string
  kind: string | null
  signedIn: boolean | null
  accountCount: number
  enabledModelCount: number
  totalModelCount: number
  minRemainingPct: number | null
  status: MagpieHealthStatus
}

export interface MagpieModelItem {
  modelId: string
  provider: string
  model: string
  displayName: string
  enabled: boolean
  free: boolean | null
  rate: number | null
  rateWas: number | null
  reasoning: boolean | null
  reasoningLevels: string[]
  vision: boolean | null
  contextLength: number | null
  maxOutputTokens: number | null
  fast: boolean
  inUse: boolean
  canDisable: boolean
  disableReason: string | null
  referencedBySlots: MagpieSlotRef[]
  usage7d: MagpieUsageMetrics | null
}

export interface MagpieOverviewResponse {
  ok: true
  available: boolean
  gatewayOnline: boolean
  degraded: boolean
  reason: MagpieOfflineReason | null
  version: string | null
  startedAt: string | null
  fetchedAt: number
  rev: string
  cliReady: boolean
  summary: {
    providerCount: number
    accountCount: number
    healthyAccountCount: number
    cooldownAccountCount: number
    lowQuotaCount: number
    minRemainingPct: number | null
    enabledModelCount: number
    totalModelCount: number
    todayCredits: number | null
    todayCalls: number | null
  }
  providers: MagpieProviderSummary[]
  accounts: MagpieAccountQuota[]
  models: MagpieModelItem[]
}

export type MagpieHistoryRange = '24h' | '7d' | '30d'

export interface MagpieHistoryPoint {
  at: string
  remainingPct: number
  usedPct: number
  resetsAt: string | null
  source?: 'magpie' | 'local-ring'
}

export interface MagpieQuotaSeries {
  id: string
  provider: string
  accountLabel: string
  windowName: string
  source: 'magpie' | 'local-ring' | 'merged'
  baseline: Omit<MagpieHistoryPoint, 'source'> | null
  points: MagpieHistoryPoint[]
  summary: {
    latestRemainingPct: number | null
    startRemainingPct: number | null
    deltaPct: number | null
    minRemainingPct: number | null
    maxRemainingPct: number | null
    pointCount: number
    resetCount: number
  }
}

export interface MagpieConsumptionBucket {
  time: string
  label: string
  calls: number
  errors: number
  credits: number | null
  costUSD: number | null
}

export interface MagpieHistoryResponse {
  ok: true
  available: boolean
  gatewayOnline: boolean
  degraded: boolean
  range: MagpieHistoryRange
  provider: string | null
  since: string
  until: string
  samplingNote: string
  series: MagpieQuotaSeries[]
  consumption: {
    scope: 'gateway'
    period: 'today' | '7d' | '30d'
    bucket: 'hour' | 'day'
    totals: {
      calls: number
      errors: number
      credits: number | null
      costUSD: number | null
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
    }
    buckets: MagpieConsumptionBucket[]
    byModel: Array<MagpieUsageMetrics & {
      modelId: string
      provider: string
      model: string
    }>
  } | null
}

export interface MagpieQuotaRefreshRequest {
  provider?: string
}

export interface MagpieQuotaRefreshResponse extends MagpieOverviewResponse {
  refreshedAt: number
  cooldownSec: number
}

export interface MagpieModelToggleRequest {
  modelId?: string
  provider?: string
  model?: string
  enabled: boolean
  rev?: string
  requestId?: string
  force?: boolean
}

export interface MagpieModelToggleResponse {
  ok: true
  modelId: string
  provider: string
  model: string
  enabled: boolean
  prevEnabled: boolean
  changed: boolean
  rev: string
  referencedBySlots: MagpieSlotRef[]
  message: string
  idempotentReplay?: boolean
}

export interface MagpieErrorResponse {
  ok: false
  code?: number
  moduleOff?: boolean
  reason?: 'core_slot_in_use' | 'model_in_use' | string
  canForce?: boolean
  referencedBySlots?: MagpieSlotRef[]
  rev?: string
  retryAfter?: number
  message: string
}
```

---

## 五、字段口径与 App 接入防坑指南

1. **缺字段统一用 `null` 不用 `0`**：
   - 未返回的 `remainingPct`、`usedAmount`、`limitAmount`、`remainingAmount`、`resetInSec`、`rate`、`todayCredits` 均为 `null`。UI 必须展示 `——`，严禁把 `null` 格式化成 `0%` 或 `0 积分`。
   - **特别注意金额语义**：上游 Magpie 的 `windows[].amount` 是**已用量**，本接口已换算并清晰拆分为 `usedAmount`（已用）、`limitAmount`（上限）、`remainingAmount`（`max(0, limit - usedAmount)`），App 直接读 `remainingAmount` 与 `remainingPct` 即可，勿自行用 `amount` 当剩余值。
2. **重置时间与倒计时**：
   - `resetsAt` 为 RFC3339/ISO-8601 字符串（多为 UTC `...Z`），`resetInSec` 为服务端按采样时刻算好的非负秒数。UI 建议以 `resetsAt` 结合本地时钟实时倒计时，或直接展示 `resetInSec`（为 `null` 时显示 `未知`）。
3. **哪些模型允许关 / 禁止关（保护机制）**：
   - **未引用模型（`inUse === false`，`canDisable === true`）**：可直接停用 / 启用。
   - **核心槽位引用模型（`reason === 'core_slot_in_use'`，`canForce === false`）**：当前被 `chat.global`（全局聊天模型）或 `budget.fallback`（预算兜底模型）引用，服务端**硬禁止**直接停用（即使传 `force: true` 也会返回 `400`），避免主对话或熔断降级直接瘫痪；需先在 `/models` 页切换槽位。
   - **功能模块 / 会话例外引用模型（`reason === 'model_in_use'`，`canForce === true`）**：如被 `stickers.caption`、`personaLook.vision`、`purpose.scoring`、`biliGzr.*` 或私聊/群聊例外引用，默认停用会返回 `400` 并附带 `referencedBySlots`。App 应置灰或弹窗二次确认，用户确认后再带 `force: true` 提交。
   - **重新启用（`enabled: true`）**：全部目录模型均无条件允许启用。
4. **开关生效延迟与撤销（5 秒 `Snackbar`）**：
   - `magpie provider models <provider> <+|->model` 直接更新配置并热通知运行中的 `magpie.service`，`/v1/models` 毫秒级即时生效、不重启进程；但不会改写 DSH 静态 `cordis.patch.yml` 清单，因此停用正在被某个 DSH 槽位使用的模型后，若仍发起调用会由 Magpie 网关拒绝。
   - 切换成功返回 `prevEnabled` 与最新 `rev`。App 弹出 5 秒可撤销 `Snackbar`，点击撤销时回传 `enabled: prevEnabled` 与本次返回的 `rev`（附新 `requestId`）即可原子还原。
   - `rev` 仅对全量 `[modelId, enabled]` 哈希生成，**不受额度百分比波动影响**，因此轮询刷新额度不会误触发 `409`。
5. **历史曲线采样间隔与空点语义**：
   - Magpie 原生 `quota-history.json`（保留 45 天）仅在读数发生变化时记录点位；本扩展另在 `modules-data/mobile-console/magpie-history.json` 维护按 ≥5 分钟节流（或变动 ≥0.05%）的轻量环形快照。
   - 当某账号在 `24h` 窗口内几乎未使用时，`points` 可能只有很少点甚至只有 1 个当前观测点；请务必读取 `series[].baseline`（窗口起点之前最近一次已知读数）作为阶梯折线（step-after）左端起点。**空点代表读数未变或无新采样，绝不代表额度跌为 `0`！**
   - `consumption` 柱状图来自 `/v1/magpie/usage`：`range=24h` 对应今日按小时（`period: 'today', bucket: 'hour'`，24 个小时桶）；`7d` / `30d` 对应按天（`bucket: 'day'`）。`consumption.scope` 固定为 `'gateway'`（整条网关维度），`consumption.byModel` 会按 `provider` 参数过滤。
6. **手动刷新防风控**：
   - `POST /magpie/quota/refresh` 在 `mobile-console` 侧按 IP 限流 **6 次/分**（超限返回 `code: 429` 与 `retryAfter`），且上游 Magpie 每张卡自带 **30 秒** 冷却缓存（`cooldownSec: 30`）。建议 App 点击刷新后按钮进入 30 秒冷却提示，避免无效触发限流。

---

## 六、最坏数据 Mock 夹具建议（`scratch/mock-panel.cjs` 与 Web 走查）

建议在 App 侧 Mock 与 Web 走查至少覆盖以下 5 组边界态：

1. **最坏混合场景（多账号告警 + 冷却 + 高费率模型 + 受保护核心模型）**：
   - 账号 A：`status: 'ok'`，`remainingPct: 63.51`，`usedAmount: 1249.01`，`limitAmount: 3423`，`remainingAmount: 2173.99`，`isLastServed: true`，`holdsWhy: 'span'`；
   - 账号 B：`status: 'low'`，`remainingPct: 12.4`，`usedAmount: null`，`limitAmount: null`，`remainingAmount: null`，`resetsAt: null`，`resetInSec: null`（验证 `null` 不渲染 `0`）；
   - 账号 C：`status: 'cooldown'`，`remainingPct: 0`，`cooldown: true`，`exhausted: true`，`statusReason: 'rate_limit'`，`windows[0].error: '429 rate limited'`；
   - 模型列表：包含 `inUse: true, canDisable: false` 的核心/模块模型（含超长 `displayName`、小数 `rate: 0.2` / `rateWas: 0.4`、`rate: null`、`free: true`、`fast: true`）及已停用 `enabled: false` 模型。
2. **历史稀疏与跨重置阶跃**：
   - `series[0]` 仅有 `baseline`（`68.0`）+ `points` 中 1 个跳变重置点（`100.0`，`resetCount: 1`）+ 1 个消耗点（`96.5`），验证阶梯图不会从 `0` 拉线，且 `deltaPct` 为负/正均能正确渲染。
3. **扩展未配置 / 网关离线两态**：
   - `moduleOff: true`（隐藏或引导配置回环地址）；
   - `ok: true, available: false, gatewayOnline: false, degraded: true, reason: 'gateway_offline'`（展示「Magpie 网关离线」顶部 Notice，保留只读快照，禁用切换与刷新按钮）。
4. **开关冲突与保护拒绝**：
   - 触发 `409`（返回新 `rev` 提示刷新重试）；
   - 触发 `400 reason: 'core_slot_in_use'`（弹窗提示先去模型页换槽位）与 `400 reason: 'model_in_use', canForce: true`（二次确认后带 `force: true` 重试）。
5. **限流 `429`**：
   - `POST /magpie/quota/refresh` 连续点击第 7 次返回 `{ ok: false, code: 429, retryAfter: 45, message: '刷新额度太频繁，请稍后再试' }`，验证倒计时提示与缓存快照保活不白屏。
