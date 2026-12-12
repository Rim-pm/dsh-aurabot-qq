# Open App（`/open/app/*`）接口架构规范（已归档）

> ⚠️ **已归档（2026-12）**：第一阶段核内 `src/open-app/` 底座与 `api.openRoute` 已在 `feat/mobile-console-ext` 中彻底解耦并迁出为独立扩展 `extensions/mobile-console`。
> 现行架构契约见 [MOBILE-CONSOLE-ARCHITECTURE.md](../MOBILE-CONSOLE-ARCHITECTURE.md)。

> 原状态：现行契约（第一阶段重构基准）
> 适用范围：RimBot 手机 App 远端接口（`/aurabot/api/open/app/*`）

## 一、背景与目标

此前手机 App 接口在快速联调过程中演化出了四种互不统一的写法：
1. 核心聚合接口与部分写接口直接堆在 `src/host.js` 尾部；
2. `stickers` / `imagegen` / `memory` 在模块内部各自手写 `appAuthed`、`APP_401` 与 IP 滑窗限流；
3. 自研扩展 `oas-notify` 被拆成「扩展本体 + `src/features/oas-app.js` 旁路数据层 + `src/host.js` 路由/风控胶水」三层；
4. 社区模块 `little-notes` 的宿主适配器曾散落在 `src/features/little-notes-open.js` 与 `src/host.js` 中（现已统一收拢至 `src/open-app/adapters/`）。

本规范确立两条核心原则：
- **最小化核心补丁面**：`src/host.js` 只保留 `mountOpenApp(...)` 1 行挂载与前缀兜底，不再堆砌具体 App 业务路由。
- **统一协议底座，谁拥有数据谁拥有路由**：鉴权、写校验、限流全部收口到底座；自有模块/扩展的 App 路由由模块自身注册。

---

## 二、四层唯一归属规则

以后新增或修改任何 `/open/app/*` 接口，必须严格按以下归属放置：

| 归属类别 | 适用对象 | 唯一放置位置 | 注册方式 |
|---|---|---|---|
| **宿主核心聚合 / 全局写操作** | `overview`、`self`、`memory`、`expression`、`platforms`、`system`、`logs`、`persona/use`、`backup/create` | `src/open-app/core.js`（由 `src/open-app/index.js` 统一挂载） | `kit.open(...)` / `kit.openWrite(...)` |
| **内置模块** | `stickers`、`imagegen`、`memory` 等 `BUILTINS` 模块 | 各内置模块内部（`src/modules/<id>/index.js`） | `api.openRoute(subpath, handler, opts)` |
| **自研扩展** | `oas-notify` 及后续在 `extensions/` 自研的扩展 | 扩展自身目录内（`extensions/<id>/`） | 扩展声明 `openNamespace`，调用 `api.openRoute(subpath, handler, opts)` |
| **第三方无源码社区模块** | 仅限不改上游源码的外部模块（当前唯一特例：`little-notes`） | `src/open-app/adapters/<module-id>.js` | `mountLittleNotesAdapter(kit, deps)` |

**明确禁止**：
- 禁止再在 `src/host.js` 直接追加 `/app/*` 路由；
- 禁止在 `src/features/` 或 `src/host.js` 为仓库内自研扩展建立旁路数据层（扩展数据只能由扩展自己读写与提供接口）。

---

## 三、统一基础设施 `src/open-app/kit.js` 契约

`src/open-app/kit.js` 是全项目唯一的 `/open/app/*` 协议底座，通过 `createOpenAppKit({ getBridge, getConfig, readBody, send, route })` 创建。

### 1. 关键生命周期约束
- `core.bridge` 在 `createModules(...)` 之后才创建并赋值，因此底座必须通过惰性函数 `getBridge()` 访问 `bridge`，**严禁在初始化时解构或缓存 `bridge` 实例**。

### 2. 提供能力
- `authorized(req)`：统一调用 `getBridge()?.authorized?.(req) === true`。
- `allow(bucket, req, max)`：全局唯一的基于客户端 IP 的 60 秒滑窗限流器，返回 `{ ok: true }` 或 `{ ok: false, retryAfter }`。
- `guard(handler, opts)`：包装任意路由 handler，统一执行鉴权、方法/JSON 校验与限流。
- `open(path, handler, opts)` / `openWrite(path, handler, opts)`：供 `src/open-app/` 与 `/open/*` 挂载宿主路由（自动带 `{ skipHostCheck: true }`）。

### 3. `opts` 参数约定
- `write`（boolean，默认 `false`）：为 `true` 时要求请求方法为 `POST`。
- `json`（boolean，默认当 `write === true` 时为 `true`）：校验 `Content-Type` 为 `application/json`。
- `max`（number，默认 `10`）：每分钟每 IP 最大请求次数（仅限流，建议配合 `bucket`）。
- `bucket`（string）：限流桶标识；模块侧默认带模块前缀以免互相撞桶。
- `binary`（boolean，默认 `false`）：为 `true` 时（用于 `/sticker/image`、`/sticker/thumb`、`/gallery/image` 等二进制图片接口），未鉴权直接返回 HTTP `401` 空响应体，避免 App 图裂逻辑误解析 JSON。
- `rateMessage`（string，默认 `'操作太频繁，请稍后再试'`）：允许特定路由覆盖（例如 `imagegen` 保留 `'画得太频繁，请稍后再试'`）。

### 4. 统一错误包（兼容性锁定）
- **未鉴权（JSON）**：HTTP `200` + `{ ok: false, code: 401, message: cfg.bridge?.http ? '密钥不对（请求头 Authorization: Bearer 密钥）' : '开放接口没打开（面板「扩展」→ 联动）' }`
- **未鉴权（Binary）**：HTTP `401` 空响应体 `''`
- **方法或 Content-Type 错误**：`{ ok: false, code: 400, message: '需要 POST 请求' | '需要 POST JSON 请求' }`
- **触发限流**：`{ ok: false, code: 429, message: rateMessage, retryAfter }`

---

## 四、模块 API `api.openRoute` 与命名空间安全边界

在 `src/core/modules.js` 中为模块 `api` 提供一等公民接口 `api.openRoute(subpath, handler, opts = {})`：

1. **底层挂载**：自动挂入 `routes` 表，固定 `access: 'open'`（跳过管理面本机闸与 Host 白名单，由 `kit.guard` 执行 Bearer 鉴权与限流），并通过 `track(...)` 绑定模块生命周期——模块 `stop()` / 热重载时自动注销，不留僵尸路由。
2. **路径与命名空间隔离**：
   - **内置模块**（`routesAtRoot(id)` 为真）：允许将 `subpath` 挂载到 `/aurabot/api/open/app/<subpath>`，完整保留现有 `/open/app/stickers`、`/open/app/gallery`、`/open/app/memories` 等既定 URL。
   - **用户扩展**（`routesAtRoot(id)` 为假）：强制要求模块定义声明 `openNamespace`（或默认取合规的模块 `id`），格式必须匹配 `/^[a-z0-9-]+$/`。
   - **保留字与防抢占保护**：用户扩展的 `openNamespace` 严禁占用核心与内置模块保留前缀（`overview`、`self`、`memory`、`memories`、`expression`、`platforms`、`system`、`logs`、`persona`、`backup`、`stickers`、`sticker`、`gallery`、`image`、`little-notes`），也不允许跨命名空间注册或覆盖其他模块的 `/open/app/*` 路径；最终路径强制生成为 `/aurabot/api/open/app/<openNamespace>/<subpath>`。

---

## 五、模块停用 / 未安装降级（`moduleOff` 通用兜底）

当客户端请求 `/aurabot/api/open/app/<ns>/<rest>` 而对应模块未启用、未安装或加载失败时，模块本身不在 `live` 表中。若不做兜底，请求会落入管理面 `moduleRouteBlocked` 返回 `403` 或返回不带鉴权的 `moduleOff`。

为此，在 `src/host.js` 前缀路由进入 `moduleRouteBlocked` 之前，先由 `openApp.handleFallback(path, req, res)` 接管匹配的命名空间请求：
1. **必须先校验 Bearer 鉴权**：未授权直接返回统一 `code: 401`（绝不向未认证远端暴露模块启用状态，也不返回管理面 `403`）。
2. **鉴权通过且模块未运行**：
   - 若路径为 `/aurabot/api/open/app/<ns>/overview`：返回 HTTP `200` + `{ ok: true, moduleOff: true, reason, ... }`（已知扩展如 `oas` 可带精简默认态与 `instances: []`, `counts: {}`, `seq`, `updatedAt`）。
   - 其余子路径：返回 `{ ok: false, moduleOff: true, message: reason }`。

---

## 六、兼容性红线

第一阶段属于**纯结构重构**：
- 所有既有 `/open/app/*` 的 URL、HTTP 状态码、请求参数、响应 JSON 结构、错误 `code` 与关键提示语义必须保持 100% 等价；
- 手机 App 客户端无需做任何改动。
