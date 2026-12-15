# 手机端备份管理方案设计（方案 B）

> 状态：定稿契约（服务端已落在 `extensions/mobile-console`，App 端待后续在 `RimBotAppStart` 接入）  
> 基路径：`/aurabot/api/ext/mobile-console`

---

## 一、设计目标与安全边界

手机端从原先「只触发一次后台完整备份」升级为完整的**方案 B 备份管理能力**：
1. **打包可选范围**：支持「完整备份（全量数据 + 媒体 + DSH 会话）」与「仅配置与记忆备份（`configOnly: true`，不含画作、表情、B 站截图、抖音媒体等大目录）」。
2. **云端备份联动**：手机端只读查看云备份配置摘要（脱敏，不含任何令牌/密码）与最近推送进度，支持一键将最新或指定备份推往已配置的 Gitee 私有仓 / WebDAV，或直接「先打包再推送」。
3. **本机列表与受控流式下载**：可查看服务器 `backups/` 目录已有备份清单，并在**显式开启下载开关**后流式下载 `.zip` 到手机系统目录。

### 安全红线（必须同时满足）

- **只增不删、不接高风险写**：
  - 不开放恢复接口（`stageRestore` / `applyPendingRestore`）、不开放删除备份、不开放修改或读取云备份凭证（`token` / `password`）。
  - 云备份账号配置与恢复操作仍保留在电脑 Web 面板。
- **下载默认关闭**：
  - `mobile-console` 扩展设置新增 `allowBackupDownload`（默认 `false`）。开关关闭时 `GET /backup/download` 一律返回 HTTP `403`。
- **路径穿越与符号链接防护**：
  - 下载文件名严格校验正则 `^aurabot-(?:backup|config|archive)-[A-Za-z0-9_-]{4,48}\.zip$`（拒绝 `..`、`incoming.zip` 及任意非标准文件名）。
  - 通过 `lstatSync`（拒绝符号链接）与 `realpathSync` 校验文件必须真实落在 `dataRoot/backups/` 内。
- **流式传输与 HTTP 语义**：
  - 大包下载采用 `fs.createReadStream` 逐块流式响应，不把整包读入内存；支持 `HEAD` 与单段 `Range`（`206` / `416`）。
  - `binary: true` 路由触发鉴权失败（`401`）、开关关闭（`403`）或限流（`429`）时返回真实非 2xx HTTP 状态码，避免手机下载器把报错 JSON 当作 `.zip` 落盘。
- **凭证彻底脱敏**：
  - `remote.target` 剥离 URL 内嵌账密并经 `redactTokens` 处理；所有后台失败文案先遮蔽 `token` / `webdav.password` 后再写入状态与日志。

---

## 二、扩展设置与现有接口兼容

### 1. 新增扩展设置项

| 设置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `allowBackupDownload` | `switch`（boolean） | `false` | 开启后允许手机端通过 `GET /ext/mobile-console/backup/download` 流式下载服务端备份包 |

### 2. 对已有接口的向后兼容

- `GET /ext/mobile-console/system`：保留 `backup: { last, count, running, done, total }`，新增可选字段 `configOnly?: boolean` 与 `error?: string`（经过脱敏），旧版 App 无需改动即可继续工作。
- `POST /ext/mobile-console/backup/create`：继续支持无 body、无 `Content-Type` 的空 POST（默认 `configOnly: false`）。

---

## 三、服务端接口契约（5 条）

所有接口均需通过 `mobile-console` 的 `Authorization: Bearer <token>` 鉴权，停用扩展时由宿主管理面闸拦截并返回 HTTP `403`。

### 1. `GET /backups` — 备份总览与本地列表

- **限流**：随只读接口（无额外限制）
- **响应**：
  ```json
  {
    "ok": true,
    "downloadEnabled": false,
    "job": {
      "running": false,
      "configOnly": false,
      "done": 12,
      "total": 12,
      "startedAt": 1797317000000,
      "finishedAt": 1797317002000,
      "result": { "name": "aurabot-backup-20261215-1540.zip", "files": 12, "bytes": 102400, "configOnly": false },
      "error": ""
    },
    "items": [
      {
        "name": "aurabot-backup-20261215-1540.zip",
        "kind": "full",
        "bytes": 102400,
        "at": 1797317002000,
        "downloadable": false
      }
    ],
    "count": 1,
    "remote": {
      "configured": true,
      "enabled": true,
      "provider": "webdav",
      "target": "https://dav.example.com/dav/aurabot-backups/",
      "time": "03:30",
      "keep": 7,
      "configOnly": false,
      "nextAt": "2026-12-16T03:30:00.000Z"
    },
    "pushJob": {
      "running": false,
      "stage": "",
      "pack": false,
      "configOnly": false,
      "sourceName": "",
      "done": 0,
      "total": 0,
      "ok": true,
      "startedAt": 1797317100000,
      "finishedAt": 1797317105000,
      "message": "已上传 ...",
      "error": ""
    }
  }
  ```
- **字段说明**：
  - `items[].kind`：`'full' | 'config' | 'archive'`（按 `aurabot-config-*` / `aurabot-archive-*` / 其余推断）。
  - `items[].downloadable`：仅当 `downloadEnabled === true` 且文件名满足下载白名单时为 `true`。
  - `job` / `pushJob` 未执行过时为 `null`。

### 2. `POST /backup/create` — 异步触发本地打包

- **限流**：`max: 3/分`，`json: false`（可空 POST，也可传 JSON body）
- **请求体（可选）**：`{ "configOnly"?: boolean }`（默认 `false`）
- **互斥规则**：
  - `backupJob?.running` → `{ ok: false, message: '上一个备份还在打包' }`
  - `pushJob?.running` → `{ ok: false, message: '正在推送云备份，等这轮推完再打包' }`
- **成功响应**：
  `{ ok: true, configOnly: false, message: '开始打包了' }` 或 `{ ok: true, configOnly: true, message: '开始打包仅配置备份了' }`

### 3. `POST /backup/push` — 触发云备份推送

- **限流**：`max: 2/分`，`json: false`
- **请求体（可选）**：
  ```json
  {
    "pack": false,
    "configOnly": false,
    "name": "aurabot-backup-20261215-1540.zip"
  }
  ```
- **行为与校验**：
  - 互斥检查：打包中或推送中均拒绝。
  - 云配置校验：未填完整 Gitee（`owner/repo/token`）或 WebDAV（`url/username/password`）时返回 `{ ok: false, code: 400, message: ... }`。
  - **Gitee 边界**：当前内核 `pushBackupGitee` 仅支持推送本地最新的 `aurabot-backup-*.zip` 完整备份：
    - 传 `configOnly: true` → 返回 `code: 400` 提示「Gitee 云备份目前只支持完整备份，仅配置备份请使用 WebDAV」。
    - `!pack` 且显式指定 `name` 不是最新一份完整备份 → 返回 `code: 400` 提示原因。
  - **WebDAV**：支持 `pack: true` 时按 `configOnly`（未传则沿用面板 `remote.webdav.configOnly`）现场打包再上传；`!pack` 时若指定 `name` 则上传该文件（必须在 `backups/` 下且符合 `^aurabot-(?:backup|config)-\d{8}-\d{4}\.zip$`），未指定则自动找最新匹配的完整包或仅配置包。
- **成功响应**：立刻返回 `{ ok: true, pack, configOnly, sourceName, message }`；实际打包（`stage: 'packing'`）与上传（`stage: 'pushing'`）在后台串行执行，状态通过 `GET /backups` 的 `pushJob` 轮询获取。

### 4. `GET /backup/remote/list` — 查看云端备份列表（仅 WebDAV）

- **限流**：`max: 6/分`
- **行为**：仅当云备份 `provider === 'webdav'` 且配置完整时调用 `listWebdavBackups`；若当前是 Gitee 则返回 `{ ok: false, code: 400, message: '目前仅 WebDAV 支持查看远端备份列表（Gitee 请前往私有仓库查看）' }`。
- **成功响应**：`{ ok: true, provider: 'webdav', files: string[] }`。

### 5. `GET /backup/download?name=<filename>` — 受控流式下载

- **方法**：仅支持 `GET` / `HEAD`（其余返回 HTTP `405`）
- **限流**：`max: 6/分`，`binary: true`（超限返回真实 HTTP `429`）
- **开关门禁**：`allowBackupDownload !== true` 时返回 HTTP `403` JSON（`{ ok: false, code: 403, message: '手机下载备份已关闭（可在面板「模块 → 手机控制台」开启）' }`）
- **错误码**：
  - `401`：未鉴权
  - `403`：开关未开启（或扩展未启用）
  - `400`：文件名缺失或不在白名单内
  - `404`：文件不存在或非普通文件
  - `416`：请求 `Range` 越界或格式不合法（返回 `content-range: bytes */<size>`）
- **成功响应头**：
  - `200 OK` 或 `206 Partial Content`
  - `Content-Type: application/zip`
  - `Content-Disposition: attachment; filename="<name>"`
  - `Content-Length` / `Accept-Ranges: bytes` / `Content-Range`（206 时）
  - `Cache-Control: no-store`
  - `X-Content-Type-Options: nosniff`
  - `ETag`

---

## 四、后续 App 端接入规划（`RimBotAppStart`，下阶段实施）

1. **系统页入口升级**：
   - 将系统页「创建备份」行升级为进入「备份管理」二级页（保留快速触发或状态摘要，行副标题显示上次时间或当前打包/推送进度）。
2. **备份管理二级页设计**：
   - **新建备份区**：提供范围切换（「完整备份」vs「仅配置与记忆」），确认后触发 `POST /backup/create` 并轮询 `GET /backups` 展示实时进度 `done/total` 与失败原因。
   - **云端备份区**：只读展示云端目标（Gitee / WebDAV）、定时策略与上次推送结果；支持「打包并推云端」或对本地包点击「推到云端」；WebDAV 模式下可展开查看远端已有文件列表。
   - **服务器备份列表与下载**：展示每个 `.zip` 的类型标签、大小与生成时间；当 `downloadEnabled === true` 时提供「下载到手机」按钮，若关闭则明确提示「请先到电脑面板 → 模块 → 手机控制台开启允许下载」。
3. **手机端可见存储落盘**：
   - 使用 `expo-file-system` 先流式下载到 App 临时缓存（附带 Bearer 头，校验响应非 JSON 错误），下载完成后：
     - Android：通过 `StorageAccessFramework` 引导用户授权/保存进系统公共 `Download/RimBot/` 目录（手机自带「文件管理」直接可见）。
     - 兜底/iOS：调用系统分享面板（`expo-sharing`）保存到「文件」或转发。
