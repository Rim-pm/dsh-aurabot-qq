# 手机端组网拓扑可视化（方案 A · 同心星轨雷达）定稿设计

> 日期：2026-12-14
> 状态：定稿（阶段 1a–4 全链路已落地：RimBot 代理、`mobile-console` 透传单测、Cloudflare Worker `/health` 与服务器 `/opt/ts-topo` 双层实测通过，`RimBotAppStart v0.11.0` 已发布出包）
> 关联：[MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md)、[MOBILE-APP-CONSOLE.md](MOBILE-APP-CONSOLE.md)、[SERVER-DEPLOY.md](SERVER-DEPLOY.md)、[INSTANCE-STATUS-DESIGN.md](INSTANCE-STATUS-DESIGN.md)

---

## 一、导航与信息架构重构（`RimBotAppStart`）

将原「记忆」与「表达」合并为一个一级 Tab，释放第 4 位一级槽位给「组网」，保持「系统」永远在末位：

| 顺位 | Tab 标签 | 图标（iOS / Android） | 职责与合并方式 |
|---|---|---|---|
| 1 | **总览** | `house` / `home` | 此刻的她、心情、今日动态 |
| 2 | **记忆** | `bookmark` / `bookmark` | **合并原「记忆 + 表达」**：页头下方用 `Segmented` 切换 `记忆 \| 表达`，两子视图各自保活筛选与滚动位置；原有 `/stickers`、`/little-notes`、`/memory-detail` 二级路由保持不变 |
| 3 | **OAS** | `gamecontroller` / `sports_esports` | 自动化实例观测与受控启停 |
| 4 | **组网** *(新增，已定稿 `hub`)* | `point.3.connected.trianglepath.dotted` / `hub` | Tailscale 同心星轨拓扑、四级链路诊断、按需声呐测速、中文别名管理 |
| 5 | **系统** | `gearshape` / `settings` | 全局连接、外观、渠道、工具、数据（含可选「组网独立直连地址」兜底配置） |

### 1.1 图标映射规范（已核验 `expo-symbols` Material 清单）

经交互原型对比，底栏「组网」Tab 图标最终定稿为 **拓扑节点（`hub` / `point.3.connected.trianglepath.dotted`）**；设备类型与屏内操作图标均对齐 `RimBotAppStart/src/ui/icon.tsx` 的双端映射并已通过 `expo-symbols` Android Material 清单校验：

| 用途 | iOS（SF Symbols） | Android / Web（Material Symbols） |
|---|---|---|
| 底栏「组网」Tab | `point.3.connected.trianglepath.dotted` | `hub` |
| 手机（Android / iOS） | `iphone` | `smartphone` |
| 平板 | `ipad` | `tablet_mac` |
| 笔记本（macOS） | `laptopcomputer` | `laptop_mac` |
| 台式机 / Windows 工作站 | `desktopcomputer` | `desktop_windows` |
| 服务器 / Linux 宿主机 | `server.rack` | `dns` |
| 声呐测速 | `antenna.radiowaves.left.and.right` | `sensors` |
| 全屏 / 退出全屏 | `arrow.up.left.and.arrow.down.right` / `arrow.down.right.and.arrow.up.left` | `open_in_full` / `close_fullscreen` |
| Endpoint 明文显隐 | `eye` / `eye.slash` | `visibility` / `visibility_off` |

---

## 二、方案 A：同心星轨雷达 UI/UX 规格

### 1. 核心空间编码（用距离表达链路健康）

将 Tailscale 四级降级链路直接映射为同心圆轨道半径，避免自由拓扑图在竖屏手机上的节点遮挡与字叠字：

| 轨道 / 元素 | 对应链路层级 | 线型与视觉编码 | 映射色槽（`tokens.ts`） |
|---|---|---|---|
| **圆心节点** | 生产服务器中枢 | 2800ms 呼吸环（接 `useLoopSlot`，在线才呼吸）；环外左右对称两条细弧分别指示 `Peer Relay (:40000/udp)` 与 `Private DERP (:3478)` 服务健康态 | 呼吸环 `c.ok` / 异常 `c.err`；服务弧 `c.sea` / `c.dim` |
| **内轨（R1）** | `p2p` · P2P 直连 | 实线直连圆心 | `c.ok` |
| **中轨（R2）** | `peer-relay` · 私有 Peer Relay (UDP) | 均匀虚线连圆心 | `c.sea` |
| **外轨（R3）** | `private-derp` / `public-derp` | 私有 DERP 用短虚线；官方 DERP 用点线 + 外圈预警环，一眼看出被「甩出外圈」 | 私有 `c.warn`；官方 `c.err` |
| **最外暗星** | `offline` · 离线节点 | 静止小点，无连线 | `c.dim`（低不透明度） |
| **本机标识** | 当前握在手里的手机 | 节点外加双层细环 + `本机` 微角标（服务端按访问源 IP 自动识别 `viewerNodeId`） | `c.deep` / `c.sea` |

- **双主题自动适配**：不引入任何硬编码十六进制色值，全面消费 `RimBotAppStart/src/theme/tokens.ts` 的 4 套配色（海图浅/深、琳茶席/夜塔），同步覆盖顶部 180dp `Starfield` 星云光晕与星点。
- **减弱动效（`useReduceMotion`）**：开启时关闭圆心呼吸与声呐扩散动效，改为静态实环。

### 2. 竖屏联动与信息流

1. **首屏展开态**：
   - 顶部页头：`组网` 标题 + 右侧「全屏星盘」按钮与「刷新」按钮。
   - 上半屏 Hero 星轨舞台（约占首屏 44% 高度，~280–310dp）：展示圆心与四轨设备分布。
2. **上滑吸顶折叠态**：
   - 向下浏览设备列表（上滑约 180dp 后），星轨舞台平滑淡出收拢，顶部固定浮现紧凑的 **「本机路径胶囊条」**：`● 本机 → 中枢 · P2P 18ms · 4/5  [↻]`。
3. **下半屏设备分组列表**（去卡片化 V5 排版）：
   - **本机与中枢**：置顶高亮当前手机与服务器中枢。
   - **在线设备**：展示中文别名、设备类型图标、链路标签（直连 / UDP 中继 / 私有 DERP / 官方 DERP）、等宽数字 RTT（未测过显示 `——`，不用 `0` 冒充），右侧带独立小 `Ping` 按钮。
   - **中枢外联**（可选分段，位于在线设备下方、离线设备折叠栏上方）：仅当服务端返回非空 `egress` 数组时渲染；**不进星轨轨道、不占吸顶条、不做独立详情抽屉**。复用 `cloud` 图标、6dp 状态圆点 `Pill`（`正常` / `异常` / `不可达` / `未测` / `未知`）、次行展示 `中枢 → <provider>`（命中 `colo` 时拼 `· 经 <colo>`，异常时拼脱敏 `error`）、右侧等宽数字延迟（`null` 显示 `——`）与单条 `Ping` 按钮。
   - **离线设备**：默认折叠沉底，展开后仅显示最后在线时间。

### 3. 四项核心交互

1. **声呐波纹测速 + 单节点 Ping**：
   - 点击星轨圆心（或吸顶条刷新按钮）→ 轻触觉反馈（`expo-haptics`）→ 圆心向外荡出渐变声呐波纹，触发一次按需 `POST /network/ping`（`mode: 'all'`）；各节点返回 RTT 时滚动更新数字（`CountNumber`）。
   - 闲置时零主动 Ping，延续 `ts-topo` 闲置 0 CPU 的边界。
2. **节点详情抽屉（`BottomSheet`）**：
   - 点击星轨节点或列表行均高亮对应连线，并拉起底部抽屉：
     - **中文别名编辑**：就地修改别名写回 `aliases.json`（`POST /network/alias`），并弹出 5 秒可撤销 `Snackbar`（撤销时回写 `prevAlias`）。
     - **路由链路详情**：展示 `本机 ──(方式/RTT)──▶ 中继 ──▶ 中枢`、OS/版本、上次活跃时间与收发流量。
     - **网络字段脱敏**：Tailscale IP 支持一键复制；公网 Endpoint（`curAddr`）**默认打码脱敏**（如 `112.*.*.45:41641`），点按右侧眼睛图标临时展开明文，抽屉关闭自动恢复遮罩。
     - **操作按钮**：`立即测速 (Ping)`。
3. **横屏 / 全屏星盘模式**：
   - 支持点击右上角「全屏」按钮或旋转手机至横屏自动展开（不影响其余 4 个 Tab 竖屏使用）。
   - 支持双指捏合缩放、单指拖拽平移、双击居中复位；右侧停靠半透明信息浮卡。
   - **双节点路由高亮**：点选节点 A 后再轻点节点 B，画布淡化其余节点，高亮 A 与 B 各自经中枢/中继的关联链路与估算端到端延迟。
4. **刷新与缓存策略**：
   - 仅当停留在「组网」Tab 且 App 在前台时，每 15 秒轮询一次 `topology`；切 Tab 或退后台立即停止轮询。
   - 接入 `useCachedQuery` 磁盘缓存：断网打开仍展示上次快照并在顶部提示离线 `Notice`，绝不白屏。

---

## 三、双通道数据架构与故障域隔离

```text
手机 App ──▶ [主通道] /aurabot/api/ext/mobile-console/network/* (Bearer 鉴权)
         │                 └─▶ 本机回环透明代理 http://127.0.0.1:18445/api/* (ts-topo)
         │
         └──▶ [应急兜底] 系统设置可选配独立直连地址 https://<tailnet-host>:8445/api/*
                         (当主通道超时/502/进程离线时自动切换并展示柔和提示条)
```

- **主通道零配置**：通过 `extensions/mobile-console` 透明代理复用现有地址与 Bearer 密钥；扩展停用时由宿主管理面闸拦截回 `403`，配置未填或地址非回环时鉴权后回 `{ ok: false, moduleOff: true }`。
- **SSRF 防护**：`mobile-console` 侧的 `tsTopoUrl` 强制校验仅允许 `http:` / `https:` 且主机名必须为本机回环地址（`127.0.0.1`、`localhost`、`::1`）。
- **窄网关原则**：`mobile-console` 仅做鉴权、限流、2 秒缓震与输入合法性校验，对 `ts-topo` 返回的拓扑 JSON 不裁剪、不重塑字段。

---

## 四、统一 JSON 接口契约

> 主通道前缀：`/aurabot/api/ext/mobile-console/network/*`（映射上游 `ts-topo` `/api/*`）。

### 1. `GET /network/topology`（限流 30 次/分/IP，2 秒按 `viewerIp` 缓震）

响应示例：

```jsonc
{
  "ok": true,
  "ts": 1797173880000,
  "viewerNodeId": "node-phone",
  "hub": {
    "id": "node-hub",
    "hostName": "prod-server",
    "alias": "生产服务器",
    "tailscaleIp": "100.64.0.1",
    "online": true,
    "peerRelay": { "enabled": true, "healthy": true, "port": 40000 },
    "privateDerp": { "enabled": true, "healthy": true, "regionId": 901, "port": 3478 }
  },
  "summary": { "online": 4, "total": 5 },
  "peers": [
    {
      "id": "node-phone",
      "hostName": "mobile-client",
      "alias": "我的手机",
      "os": "android",
      "online": true,
      "isViewer": true,
      "lastSeen": 1797173880000,
      "tailscaleIp": "100.64.0.2",
      "linkTier": "p2p",            // p2p | peer-relay | private-derp | public-derp | offline
      "relayLabel": null,           // 例如 "Peer Relay" | "私有 DERP (901)" | "Tokyo (tok)"
      "curAddr": "112.x.x.45:41641",
      "rttMs": 18,                  // 未测过为 null
      "rxBytes": 12451840,
      "txBytes": 9830400
    }
  ],
  "egress": [                     // 可选：中枢外联探测列表；未配置或老服务端省略/为 []
    {
      "id": "egress:gemini-cf",   // 固定格式 ^egress:[a-z0-9-]{1,32}$
      "label": "Gemini 中转",
      "provider": "Cloudflare Worker",
      "status": "ok",             // idle | ok | degraded | unreachable
      "rttMs": 68,                // idle / unreachable 时为 null，绝不用 0 冒充
      "colo": "HKG",              // CF 边缘机房代码，未知为 null
      "httpStatus": 200,          // 未收到 HTTP 响应时为 null
      "checkedAt": 1797173880000, // 尚未探测时为 null
      "error": null               // 脱敏简短说明，不得包含域名、路径或密钥
    }
  ]
}
```

- **`egress` 字段约束与安全边界**：
  - `id` 强制前缀 `egress:`（`^egress:[a-z0-9-]{1,32}$`），与 Tailscale 节点 ID 隔离。
  - `status` 四分法：`idle`（服务刚启动尚未测过，`rttMs: null`）、`ok`（HTTP 2xx）、`degraded`（HTTP 非 2xx，附 `httpStatus` 与脱敏 `error`）、`unreachable`（DNS / TCP / TLS 失败或超时，`rttMs: null`）。
  - 探测目标 URL、自定义域名与路径前缀**仅保存在服务器本地**，接口载荷绝不下发 `url`、域名或敏感路径。

### 2. `POST /network/ping`（限流 10 次/分/IP）

- 请求体：`{ "mode": "single" | "all", "targetId"?: "<node-id>", "id"?: "<node-id>" }`（`mode` 缺省为 `"single"`；为 `"single"` 时 `targetId` 必填，服务端与代理兼容接收 `id` 别名以适配 `RimBotAppStart v0.10.0+`）。
- 成功响应：
  - `mode: "all"`：服务端**并发**执行全网 `tailscale ping` 与全部 `egress` 探针探测，返回 `{ "ok": true, "ts": 1797173890000, "results": [{ "id": "node-phone", "linkTier": "p2p", "via": "112.x.x.45:41641", "rttMs": 16, "ok": true }], "egressResults": [{ "id": "egress:gemini-cf", "label": "Gemini 中转", "provider": "Cloudflare Worker", "status": "ok", "rttMs": 68, "colo": "HKG", "httpStatus": 200, "checkedAt": 1797173890000, "error": null }] }`；`egressResults` 在未配置外联时可省略或为 `[]`。
  - `mode: "single"` 且 `targetId` 命中服务器 `egress:*` 白名单：**仅探测该外联探针**（不触发 Tailscale ping），返回 `{ "ok": true, "ts": 1797173890000, "results": [], "egressResults": [item] }`；未命中 `egress:*` 时按原逻辑测 Tailscale 节点（`egressResults` 可省略或为 `[]`）。
  - 成功后失效服务端 2 秒 topology 缓存。

### 3. `POST /network/alias`（限流 20 次/分/IP）

- 请求体：`{ "id": "<node-id>", "alias": "<中文别名，trim 后 ≤ 40 字，空串表示清除>" }`。
- 成功响应：`{ "ok": true, "id": "node-phone", "alias": "主力手机", "prevAlias": "我的手机" }`；成功后失效服务端 2 秒 topology 缓存。

---

## 五、服务器 `/opt/ts-topo` 升级对齐清单（脱离本仓部署）

服务器独立服务 `/opt/ts-topo/server.mjs`（监听 `127.0.0.1:18445` 并经 `tailscale serve` 在 `8445` 对内网暴露）需对齐以下接口与行为，以同时兼容 RimBot 透明代理与 App `:8445` 兜底直连：

1. **`GET /api/topology`**：
   - 从 `x-viewer-ip`（代理透传）或连接 `socket.remoteAddress` 提取访问源 IP，匹配 `tailscale status --json` 中节点的 `TailscaleIPs`，返回 `viewerNodeId` 与对应节点 `isViewer: true`。
   - 四级 `linkTier` 判定规则（基于 `Peer` 的 `Online`、`CurAddr`、`Relay` 与 `PeerRelay` 字段）：
     - `!Online` → `offline`；
     - 存在 `CurAddr` 且无活跃中继 → `p2p`；
     - 经由私有 UDP Peer Relay（端口 `40000` 或匹配配置的中继端点）→ `peer-relay`；
     - `Relay` 命中私有 DERP Region（如 `901`）→ `private-derp`；
     - 其余活跃 `Relay` → `public-derp`。
   - 输出字段需与第四章 `/network/topology` 载荷逐键一致，使 `mobile-console` 代理与 `:8445` 直连返回同构 JSON。
2. **`POST /api/ping`**：
   - 接收 `{ mode: 'single' | 'all', targetId? }`，按需执行 `tailscale ping --c=1`（控制并发与超时，闲置不轮询），刷新对应节点的 `linkTier`、`via` 与 `rttMs` 后返回 `{ ok: true, ts, results }`。
3. **`POST /api/alias`**：
   - 接收 `{ id, alias }`，校验 `id` 合法且 `alias`（trim 后）≤ 40 字符，原子写回 `/opt/ts-topo/aliases.json`（先写临时文件再 `rename`），并返回 `{ ok: true, id, alias, prevAlias }` 供 App 5 秒撤销。
4. **`:8445` 直连兜底一致性**：
   - `/api/topology`、`/api/ping`、`/api/alias` 在 `:8445`（`tailscale0` 内网 HTTPS）下直接向 App 开放同一套 JSON 契约（含可选 `egress` / `egressResults`）；当 `mobile-console` 不可达时 App 无缝降级直连该组路径。
5. **中枢外联探针（`/opt/ts-topo/egress.json`，可选）**：
   - 本地配置文件 `/opt/ts-topo/egress.json`（`chmod 600`，不入仓）存放 `[{ id, label, provider, url, method, timeoutMs }]`；文件不存在或为空数组时 `GET /api/topology` 返回 `egress: []`，兼容老端与零配置场景。
   - **零 SSRF 白名单**：`POST /api/ping` 只接受已配置在 `egress.json` 中的 `egress:*` ID，严禁接收外部传入 URL。
   - **轻量 HTTPS 探测与状态映射**：单条固定 `4000ms` 超时（`redirect: 'manual'` / `cache: 'no-store'`）；`colo` 优先读取响应 JSON 中的 `colo` 字段，其次从响应头 `cf-ray` 末尾 `-XXX` 提取；2xx 映射为 `ok`，非 2xx 映射为 `degraded`，网络错或超时映射为 `unreachable`（`rttMs: null`），异常 `error` 仅保留脱敏短语。
   - **闲置 0 请求**：外联状态缓存在内存（启动初态为 `idle`、`rttMs: null`），仅在用户手动触发 `POST /api/ping` 时刷新，`GET /api/topology` 只读内存缓存，绝不后台定时请求外部域名。

---

## 六、分阶段施工路线图

| 阶段 | 范围 | 交付内容 | 状态 |
|---|---|---|---|
| **阶段 1a** | RimBot 仓 | 定稿文档落盘；`extensions/mobile-console` 新增 `/network/*` 透明代理、面板状态、单测与真实 HTTP 回环 E2E 测试 | ✅ 已完成 |
| **阶段 1b** | 服务器 `ts-topo` | 升级服务器 `/opt/ts-topo/server.mjs` 提供上述 3 条 JSON 接口与 `x-viewer-ip` 识别（含 `single` 模式 `id` / `targetId` 兼容） | ✅ 已上线 |
| **阶段 2** | `RimBotAppStart` 仓 | 整合「记忆 + 表达」Tab 顶部分段；新增「组网」Tab（`hub` 图标、双通道客户端、星轨 SVG + 上滑吸顶折叠、声呐波纹测速、分组列表、`BottomSheet` 详情/脱敏/别名撤销） | ✅ 已完成（v0.10.0） |
| **阶段 3** | `RimBotAppStart` 仓 | 横屏/全屏星盘手势缩放与双节点路由高亮；四套配色对比度、`useReduceMotion` 与断网兜底 | ✅ 已完成（v0.10.0，真机体验待反馈） |
| **阶段 4** | 跨端协同（中枢外联） | RimBot 契约修订与 `mobile-console` 透传回归单测完成（`4635c4e7`）；Cloudflare Worker `/health` 与服务器 `/opt/ts-topo/egress.json` 上线并通过双层实测；`RimBotAppStart v0.11.0` 已接入「中枢外联 · N」分段并出包 | ✅ 已完成（Worker + `/opt/ts-topo` 上线实测，App v0.11.0 已发布） |
