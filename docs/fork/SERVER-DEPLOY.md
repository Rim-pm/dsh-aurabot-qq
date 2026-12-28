# Linux 服务器无头部署手册（Docker SnowLuma + Magpie + DSH & Aurabot）

> 本文档沉淀在无图形界面的 Ubuntu Linux 服务器上部署 **Docker QQ 网关（无头 Linux QQNT）+ Magpie + DSH (`web` profile) & Aurabot** 的脱敏标准流程，以及从本机 Windows 迁移数据与登录态时的关键注意点。

---

## 现行生产形态：统一容器栈（推荐）

> **现行说明（2026-12）**：生产环境已从早期的「宿主机 `systemd --user` 散装 + 单容器 SnowLuma」升级为**统一可移植 Docker Compose 容器栈**（运行态外置在 `/srv/txc-stack/`，零密钥入库，由独立控制面仓库统一编排与巡检）。下方第一至八节保留作为历史裸机 `systemd` 部署参考。

- **拓扑与网络隔离**：
  - 核心服务（`rimbot-dsh`、`snowluma`、`magpie` 以及配套的监控/通知/隧道组件）与 Tailscale Sidecar 共用同一个锚点容器网络命名空间，所有应用端口均不直接暴露公网；
  - 移动/桌面客户端统一经固定的 Tailnet 逻辑域名（HTTPS Serve）接入；可选叠加宿主机原生 WireGuard + 仅绑定私网接口的 Nginx HTTPS 反代作为内网秒连双通道；
  - 宿主机 `systemd` 仅负责底座层（Docker Engine、可选 WireGuard / Nginx 与只读脱敏状态导出），不再直接托管 `rimbot-dsh.service` 或 `magpie.service`。
- **两条标准发布流（均不动 SnowLuma 与 Magpie，QQ 全程不断线）**：
  1. **纯扩展改动（`extensions/<id>/*`）**：本机跑通 `npm run sync-ext -- <id>` 与 `npm run check` 并合入 `origin/main` 后，经控制面热同步至 `/srv/txc-stack/data/dsh/plugins-data/aurabot/modules/<id>/`（保持属主 `1000:1000`），仅重启 `rimbot-dsh` 容器。
  2. **内核 / 前端改动（`src/*`、`client/*`、`package.json`）**：走 PR + CI 合入 `origin/main` 后，在控制面仓更新 `rimbot-dsh` Dockerfile 的 `RIMBOT_COMMIT`，在本机按需唤醒 WSL2 构建镜像并以 `docker save | gzip` 二进制流直推云主机（不在小容量云盘上直接执行 `docker build`，日常无需保持 WSL2 常驻），最后仅重建 `rimbot-dsh` 容器。
- **控制面运维与可选内网模型桥接**：
  - 体检、启停、热备/加密整包迁移与免登控制台入口全部收敛在独立控制面脚本（零明文密钥接触）；
  - 若上游模型位于仅本机可达的校内/私网，可通过本机轻量桥接 + Tailnet HTTPS 暴露给容器栈，并在容器侧叠加**短超时（如 3s 建连）、半开熔断器（快速返回 OpenAI 兼容 `503`）以及 `/v1/models` 离线缓存**，确保本机休眠或离网时不会拖垮网关或清空模型列表。

---

## 一、分层架构与端口收敛

```text
[腾讯 QQ 服务器]
       ↕
[Docker 容器：Linux QQNT + Xvfb + noVNC + SnowLuma]
   ├── 127.0.0.1:6081  noVNC 网页远程桌面（仅扫码登录时通过 SSH 隧道打开）
   ├── 127.0.0.1:5099  SnowLuma WebUI（协议确认 + OneBot 端口/令牌管理）
   └── 127.0.0.1:3000 / 3001  OneBot v11 HTTP / 正向 WebSocket
       ↕
[宿主机 systemd --user：rimbot-dsh.service]
   └── 127.0.0.1:3080  DSH web + Aurabot（gateway = "onebot"）
       ↕
[宿主机 systemd --user：magpie.service]
   ├── 127.0.0.1:3425  Magpie 模型网关
   └── 127.0.0.1:3430  Magpie Web 管理页
```

### 端口与暴露边界

| 端口 | 组件 | 绑定地址 | 说明 |
|---|---|---|---|
| `22/tcp` | `sshd` | `0.0.0.0` / `[::]` | 默认公网管理入口（纯公钥认证、`PermitRootLogin no`、`ufw LIMIT`） |
| `3000` / `3001` | SnowLuma OneBot | `127.0.0.1` | 宿主机本机服务直连，不对外暴露 |
| `5099` / `6081` | SnowLuma WebUI / noVNC | `127.0.0.1` | 运维时通过 `ssh -L` 隧道访问 |
| `3425` / `3430` | Magpie 网关 / Web UI | `127.0.0.1` | 网关供 DSH 本机直连，Web UI 走隧道访问 |
| `3080` | DSH Web + Aurabot | `127.0.0.1` | 面板走隧道或通过 `tailscale serve` 仅限 tailnet 内网 HTTPS 访问 |
| `41641/udp` | `tailscaled`（可选） | `0.0.0.0` / `[::]` | Tailscale WireGuard P2P 直连打洞端口 |
| `3478/tcp` + `3478/udp` | `derper`（可选） | `0.0.0.0` / `[::]` | 私有 DERP TLS 中继与 STUN；`-http-port=-1` 禁用 80 |
| `40000/udp` | `tailscaled` Peer Relay（可选） | `0.0.0.0` / `[::]` | Tailscale UDP 中继端口（P2P 失败时优先于 TCP DERP 降级） |
| `18445` | `ts-topo`（可选） | `127.0.0.1` | 轻量 Tailscale 拓扑监控大屏，由 `tailscale serve` 经 `tailscale0:8445` 仅限内网 HTTPS 暴露 |

> **安全红线**：Docker 默认直接操作 `iptables` 绕过 `ufw`，因此 `docker-compose.yml` 中的端口映射**必须显式写成 `"127.0.0.1:<port>:<port>"`**，严禁写成 `"3000:3000"`。

---

## 二、服务器基线与常驻前提

1. **系统安全更新**（Ubuntu 24.04 LTS 示例，无交互且保留 SSH/UFW 既有配置）：
   ```bash
   sudo apt-get update && \
   sudo DEBIAN_FRONTEND=noninteractive apt-get -y \
     -o Dpkg::Options::="--force-confdef" \
     -o Dpkg::Options::="--force-confold" \
     dist-upgrade
   sudo DEBIAN_FRONTEND=noninteractive apt-get -y autoremove --purge
   sudo sshd -t && sudo ufw status
   ```
   若存在 `/var/run/reboot-required`，确认 `sshd -t` 与公钥配置无误后重启。

2. **开启用户级常驻（`linger`）**：
   ```bash
   sudo loginctl enable-linger <user>
   loginctl show-user <user> -p Linger   # 必须为 Linger=yes
   ```
   在非交互 SSH 会话中操作 `systemctl --user` 时，需先导出总线环境变量：
   ```bash
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"
   export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
   ```

3. **Node.js ≥ `24.9.0` 与 `pnpm`**：
   `@deepseek-ai/dsh@0.2.2-rc.5` 要求 `node >= 24.9.0`。安装 Node.js 24 LTS（校验官方 `SHASUMS256.txt`）后，将 `node`、`npm`、`npx`、`corepack`、`pnpm`、`pnpx`、`dsh` 统一软链到 `/usr/local/bin/`。
   > **npm 11 注意**：全局安装 `@deepseek-ai/dsh` 时 npm 11 默认跳过原生安装脚本，需显式放行：
   > `sudo env "PATH=/usr/local/bin:$PATH" npm install -g --allow-scripts=pnpm,@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs pnpm @deepseek-ai/dsh@0.2.2-rc.5`

---

## 三、Docker + SnowLuma（无头 QQNT）

1. **网关选型**：
   - **SnowLuma Docker**（如 `roozen/snowluma:v2.4.3`）：内置 Linux QQNT + Xvfb + noVNC + SnowLuma，原生支持 Aurabot 全套动作（包含 QQ 空间日记/互动与改资料扩展动作）。
   - **NapCat Docker**（`mlikiowa/napcat-docker`）：基础收发消息、图片、语音、表情包开箱即用，但不原生提供 SnowLuma 的 QQ 空间扩展动作。

2. **部署目录（`/opt/rimbot/qq-gateway/`）**：
   - `.env`（`chmod 600`，存 8 位随机字母数字 `VNC_PASSWD=<8位密码>`，避免 x11vnc 8 字符截断）。
   - `docker-compose.yml`（所有端口锁在 `127.0.0.1`，不映射 `5900`）：
     ```yaml
     services:
       snowluma:
         image: ${SNOWLUMA_IMAGE:-roozen/snowluma:v2.4.3}
         container_name: snowluma
         restart: unless-stopped
         shm_size: 512m
         ulimits:
           nofile:
             soft: 65536
             hard: 1048576
         cap_add:
           - SYS_PTRACE
         security_opt:
           - seccomp=unconfined
         environment:
           TZ: Asia/Shanghai
           VNC_PASSWD: ${VNC_PASSWD}
           SNOWLUMA_UID: "1000"
           SNOWLUMA_GID: "1000"
           SNOWLUMA_WEBUI_HOST: "0.0.0.0"
           SNOWLUMA_WEBUI_PORT: "5099"
           SNOWLUMA_LOG_LEVEL: info
           SNOWLUMA_SCREEN: "1280x800x24"
           SNOWLUMA_HOOK_AUTOLOAD: "1"
           SNOWLUMA_QQ_FLAGS: "--disable-gpu --disable-software-rasterizer --disable-gpu-compositing"
         ports:
           - "127.0.0.1:6081:6081"
           - "127.0.0.1:5099:5099"
           - "127.0.0.1:3000:3000"
           - "127.0.0.1:3001:3001"
         volumes:
           - /opt/rimbot/qq-gateway/data/snowluma:/app/snowluma-data
           - /opt/rimbot/qq-gateway/data/qq-config:/app/.config
           - /opt/rimbot/qq-gateway/data/qq-local:/app/.local/share
     ```

3. **登录与协议要点**：
   - **必须由本人**打开 WebUI（`5099`）查看一次初始随机密码、立即改密并阅读勾选 SnowLuma EULA/隐私协议。
   - 在 WebUI 为该机器人 QQ 号启用 **HTTP Server（`3000`）** 与 **正向 WebSocket Server（`3001`）**，容器内监听地址填 **`0.0.0.0`**（否则容器外的宿主机 Aurabot 连不进去；宿主机层已由 Docker 锁在 `127.0.0.1`）。
   - 打开 noVNC（`6081`）扫码登录机器人小号后，即可关闭 noVNC 页面与 SSH 隧道；QQ 与 SnowLuma 会在后台持续挂机。扫码前记得先退出原机器上的同号 QQ，防止互踢。

---

## 四、Magpie 无头部署与单 Provider 迁移

1. **安装与注册用户级服务**：
   ```bash
   curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
   magpie daemon install --web   # 注意不要加 --lan；装完 Node.js 后重跑一次以刷新服务 PATH
   ```
   - 国内安装插件时可将插件源设为镜像：`magpie plugin registry https://registry.npmmirror.com`。
   - 若首次装插件拉取 Bun 运行时因直连 GitHub 超时，可从国内镜像下载对应版本的 `bun-linux-x64.zip` 并用官方 `SHASUMS256.txt` 校验 SHA-256 后解压为 `~/.config/magpie/runtimes/bun/<version>/magpie-bun`。

2. **精准迁移单个订阅登录态（以 `trae-cn` 为例）**：
   - 社区认证插件（如 `@magpie-community/opencode-trae-auth`）的登录态按 provider 键独立保存在 `~/.config/magpie/plugin-auth.json`（及对应的盐文件如 `trae-session-salt`）。
   - 可先暂停服务器 `magpie daemon stop`，仅抽取源机 `plugin-auth.json` 中所需键及盐文件（按原始字节传输，防止 PowerShell 管道追加 `\r\n`），以 `600` 权限合并写入服务器后再 `magpie daemon start`。
   - **防止双端互踢**：正式切换后，**本机只备份并从本地 `plugin-auth.json` 移除该键**（或关闭 provider），不要执行会向远端发送吊销请求的 `logout`，避免把服务器刚迁过去的同一份 `refresh` 令牌作废。

3. **对接 DSH**：
   ```bash
   magpie provider models <provider> +<model>      # 如按需暴露特定模型
   magpie gateway-key add dsh                     # 生成密钥写入 ~/.dsh/.env (MAGPIE_GATEWAY_KEY=..., 0600)
   magpie agent config dsh --gateway http://127.0.0.1:3425 --key-env MAGPIE_GATEWAY_KEY --model <provider>/<model> --json
   ```
   将生成的 `cordis.patch.yml` 与 `settings.yaml` 写入 `~/.dsh/profiles/web/` 与 `~/.dsh/`。

---

## 五、DSH (`web` profile) + Aurabot 恢复与上线

1. **部署仓库与扩展**：
   - 将仓库同步到 `/opt/rimbot/app`（直连 GitHub 不稳时可用 `git bundle` 经 SSH 传过去再设 `origin`/`upstream`）。
   - 初始化 `web` profile、链接插件并同步扩展：
     ```bash
     dsh --profile web --dump-config >/dev/null
     dsh plugin --profile web add /opt/rimbot/app
     cd /opt/rimbot/app
     for f in extensions/*/scripts/install.mjs; do node "$f"; done
     npm run sync-ext:check
     ```

2. **从 Windows 备份安全恢复**：
   - 先停掉服务器 DSH 服务，调用 `src/core/backup.js` 的 `stageRestore` 与 `applyPendingRestore` 完成恢复。
   - **跨平台路径绕过**：若备份来自 Windows 且带 `dsh-sessions`，恢复前需把暂存清单 `.restore-pending.json` 里的 `workspaceDir` 改为 POSIX 路径（如 `/home/<user>/Aurabot/qq-chats`），详见 [PITFALLS.md](PITFALLS.md)。
   - **启动前改写 `config.json` 为安全预备态**（`chmod 600`）：
     - `enabled: false`、`dryRun: true`
     - `gateway: "onebot"`、`workspaceDir: ""`
     - `snowluma.autoStart: false`、`autoAttach: false`、`dir: ""`、`webuiPassword: ""`
     - `snowluma.httpUrl: "http://127.0.0.1:3000"`、`wsUrl: "ws://127.0.0.1:3001"` 及对应的 `httpToken` / `wsToken`
     - `ext.market.registryUrl: "https://raw.giteeusercontent.com/aureth-labs/dsh-aurabot-qq-mods/raw/registry/index.json"`（国内环境建议切至内置 Gitee 官方镜像）
   - 若备份里有社区市场模块且服务器直连 GitHub 超时，可从原机 `~/.dsh/plugins-data/aurabot/modules/` 同步纯 JS 模块目录过去（排除 `.aurabot-cache`）并清理 `.restore-modules.json`。

3. **注册用户级守护服务（`~/.config/systemd/user/rimbot-dsh.service`）**：
   ```ini
   [Unit]
   Description=RimBot DSH Web Server (Aurabot)
   After=network-online.target magpie.service
   Wants=magpie.service

   [Service]
   UMask=0077
   Type=simple
   WorkingDirectory=/opt/rimbot/app
   Environment=PATH=/usr/local/bin:/home/<user>/.local/bin:/usr/bin:/bin
   Environment=HOME=/home/<user>
   EnvironmentFile=-/home/<user>/.dsh/.env
   ExecStart=/usr/local/bin/dsh --profile web --host 127.0.0.1 --port 3080 --no-open
   Restart=on-failure
   RestartSec=5

   [Install]
   WantedBy=default.target
   ```
   > 建议显式配置 `UMask=0077`，防止 Aurabot 运行期重写 `config.json` 时权限回退为 `664`。

4. **本地向量运行时备注**：
   `package.json` 中的 `onnxruntime-node` 为 `optionalDependencies`；在 npm 11 下若未自动落盘，Aurabot 会自动回退为关键词检索（不影响启动与聊天）。如需恢复离线语义检索，推荐将 CPU 版 `onnxruntime-node` 装在父目录 `/opt/rimbot/node_modules`（利用 Node 向上逐级解析规则，既不污染 `/opt/rimbot/app` 的 git 工作区，也能跨 `npm run deploy` 保留），或在面板切换在线 Embedding：
   ```bash
   printf '{"name":"rimbot-runtime","private":true,"allowScripts":{"onnxruntime-node":true}}\n' > /opt/rimbot/package.json
   ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm --prefix /opt/rimbot install --registry=https://registry.npmmirror.com onnxruntime-node@1.20.1
   ```
   > 设 `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` 可跳过几百 MB 的 CUDA GPU 二进制下载，仅保留 Linux CPU 运行时。

5. **海外模型 API 定向接入（以 Google AI Studio + Cloudflare Worker 自定义域为例）**：
   - 国内服务器直连 `generativelanguage.googleapis.com` 与 `*.workers.dev` 均会超时；**严禁**为省事在宿主机开启全局代理或 Tailscale Exit Node（否则 Docker 里的 QQ / SnowLuma 也会走海外 IP 触发异地风控），应仅针对模型 `baseURL` 做定向中转。
   - 推荐将轻量 Cloudflare Worker 绑定到自有子域名 `https://<custom-domain>/<secret-prefix>/...`（Worker 内剥离 `cf-*` / `x-forwarded-*` 等来源头，建议配 `SECRET_PREFIX` Secret 防公网扫描并开启 Smart Placement）。建议在 Worker 转发 Google 之前拦截 `GET`/`HEAD /<secret-prefix>/health`，直接回 `200`（`Cache-Control: no-store`，载荷 `{ ok: true, colo: request.cf?.colo ?? null, ts }`），供组网大屏 `ts-topo` 做 0 token 的外联延迟探测。
   - `GEMINI_API_KEY` 写入 `~/.dsh/.env`（`chmod 600`）；在 `~/.dsh/profiles/web/cordis.patch.yml`（`chmod 600`）中注册 `gemini` 提供方时，**务必使用原生 `api: google-generative-ai` 与 `baseURL: https://<custom-domain>/<secret-prefix>/v1beta`**（不要用 `openai-completions`，否则 DSH 默认附带的 `store` 字段会被 Google 拒收，详见 [PITFALLS.md](PITFALLS.md)）。
   - 修改后先执行 `dsh --profile web --dump-config >/dev/null` 静默校验配置，再重启 `rimbot-dsh.service` 并通过面板「模型 → 测速」（`/aurabot/api/model/ping`）验证连通性与记账。

---

## 六、日常运维与聚合 SSH 隧道

为避免与本机 Windows 上可能正在运行的 `3080` / `3430` / `5099` / `6081` 端口冲突，建议使用高位本地端口建立聚合转发：

```powershell
ssh -N -L 23080:127.0.0.1:3080 -L 23430:127.0.0.1:3430 -L 25099:127.0.0.1:5099 -L 26081:127.0.0.1:6081 <server>
```

- **获取当前 DSH Web 登录链接**（每次重启服务会刷新 token，打开时把 `3080` 改为 `23080`）：
  ```powershell
  ssh <server> 'journalctl --user -u rimbot-dsh.service -n 10 --no-pager | grep "dsh web:"'
  ```
- **获取 Magpie Web 管理链接**（打开时把 `3430` 改为 `23430`）：
  ```powershell
  ssh <server> '~/.local/bin/magpie daemon web'
  ```
- **上线切换顺序**：先在 `dryRun: true` 下打开总开关，确认日志显示 `QQ 网关：connected` 并用私聊试运行验证一轮模型回复；确认正常后关掉试运行，再停用原机器上的同号 QQ 与共享登录态。

---

## 七、代码持续发布与按需 SSH 反向代理

> 核心分工：**本机 = 唯一开发/测试/发版工作站；服务器 `/opt/rimbot/app` = 只读生产部署目录**。由于服务器直连 GitHub 不稳，持续发布采用「本机推 GitHub `origin` + 本机通过 SSH 增量推到服务器」的单向流水线，重启时只重启宿主机 `rimbot-dsh.service`，不动 Docker SnowLuma 与 Magpie，QQ 全程不断线。

### 1. 本机部署配置（`.local/rimbot.json`，已 gitignore）

> **容器栈防误触提醒**：统一容器栈宿主请在 `.local/rimbot.json` 的 `deploy` 段设置 `"mode": "container-stack"`（会自动拦截误执行旧 `npm run deploy`，不影响 `npm run server:proxy`），并将 `remotePort` 对齐为容器栈宿主机回环桥接端口 `13080`（如需使用归档拉取脚本）。

在本机工作区 `.local/rimbot.json` 填写目标服务器别名与端口参数（严禁写进已跟踪文件）：

```json
{
  "host": "<本机离线预览绑定地址>",
  "deploy": {
    "sshHost": "<server>",
    "appDir": "/opt/rimbot/app",
    "service": "rimbot-dsh.service",
    "branch": "main",
    "remoteRef": "refs/remotes/deploy/main",
    "tunnelLocalPort": 23080,
    "remotePort": 3080,
    "proxy": {
      "localPort": "<localPort>",
      "remotePort": "<remotePort>"
    }
  }
}
```

### 2. 日常单向发版与回滚（`npm run deploy`）

1. **查看远端只读状态**：
   ```powershell
   npm run deploy -- --status
   ```
   输出远端 `HEAD`、回滚锚点 `refs/deploy/prev`、工作区脏文件数、`npm run sync-ext:check` 结果、`rimbot-dsh.service` 状态及自动改写好的本地隧道面板 URL。
2. **发前演练（不写盘不重启）**：
   ```powershell
   npm run deploy -- --dry-run
   ```
3. **正式发布**（先在本地跑过 `npm run check` 并推到 GitHub `origin/main`）：
   ```powershell
   npm run deploy
   ```
   脚本自动完成：检查本机工作区干净 & 提交已推 `origin/main` & 本地 `lint` → 通过 SSH 增量推送到服务器 `refs/remotes/deploy/main` → 远端校验 `/opt/rimbot/app` 无未提交修改并写入 `refs/deploy/prev` → 切换提交并执行 `npm run sync-ext && npm run sync-ext:check` → 重启 `rimbot-dsh.service` 并轮询日志确认 `active` 与新面板 token 链接。
4. **一键秒级回滚**：
   ```powershell
   npm run deploy -- --rollback
   ```
   将远端切回上一次部署前自动记录的 `refs/deploy/prev`（或加 `--ref <sha>` 指定提交），重新同步扩展并重启服务。

### 3. 按需 SSH 反向代理（`npm run server:proxy`）

当服务器需要临时访问受限站点（如手动触发 `npm` / `curl` / `magpie` 插件拉取）时，可用 SSH `-R` 把本机代理端口临时反向映射到服务器 `127.0.0.1`：

- **工作原理**：SSH 守护进程在本机发起连接后，由本机客户端连向本机的 `127.0.0.1:<localPort>`，因此**本机代理软件无需开启 Allow LAN（允许局域网）**。
- **一次性命令模式**（推荐，命令结束隧道立即销毁）：
  ```powershell
  npm run server:proxy -- curl -sSI https://github.com
  ```
- **交互式隧道模式**（需要开第二个 SSH 会话手动调试时用，按 `Ctrl+C` 即断开）：
  ```powershell
  npm run server:proxy
  ```
  等价原生命令：`ssh -o ExitOnForwardFailure=yes -R 127.0.0.1:<remotePort>:127.0.0.1:<localPort> -N <server>`。
- **三条安全与可用性红线**：
  1. 远端只绑 `127.0.0.1:<remotePort>`，禁止开启 `GatewayPorts` 暴露给公网。
  2. 只对当前命令或当前临时 shell 会话设置 `HTTP_PROXY`/`HTTPS_PROXY`，严禁写入服务器全局 `/etc/environment`、`.bashrc` 或 `systemd` 服务环境。
  3. 常驻业务与常规代码发布不得依赖本机代理。

### 4. 异地长期归档（`extensions/archive` `both` 模式 + 按需 SSH 隧道拉取）

推荐在服务器开启 `ext.archive.mode = "both"`、`autoRun = true`（如每日 `03:45` 自动在服务器本地保留 GFS 快照），并配置随机 `syncToken`。家用电脑端按需通过临时 `ssh -L` 隧道运行 `extensions/archive/scripts/pull.mjs` 增量拉取异地副本：

```powershell
# 1. 开启临时本地转发（建议换用高位端口），2. 增量拉取到本地归档目录，拉完关闭隧道
ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:3080 <server>
node extensions/archive/scripts/pull.mjs pull --url http://127.0.0.1:<localPort> --token <syncToken> --dir <archiveDir>
```

> 服务端 `/ext/archive/sync/object` 限流每分钟 **600 次**；首次冷拉若服务器有效文件数超过 600 触发 `HTTP 429` 跳过部分文件，等待 1 分钟后再跑一次即可自动复用已落盘对象并补齐完整快照。

---

## 八、Tailscale 异地组网、私有 DERP 与拓扑监控（可选增强）

> 若希望手机、笔记本、家用台式机与服务器直接内网互通，并用 HTTPS 免隧道打开 RimBot 面板，可在不改动 Docker 端口映射与 `/opt/rimbot/app` 的前提下叠加以下三层增强。

### 1. Tailscale 节点接入与内网 HTTPS 面板（`tailscale serve`）

1. **通过官方 APT 源安装并启停服务**（Ubuntu 24.04 `noble` 示例）：
   ```bash
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list | sudo tee /etc/apt/sources.list.d/tailscale.list >/dev/null
   sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y tailscale
   sudo systemctl enable --now tailscaled
   ```
   *(若服务器拉取官方源或访问控制面较慢，可临时借用本机 `npm run server:proxy` 完成装包与首次登录。)*

2. **UFW 与云防火墙最小放行**（不执行 `ufw reload`，不碰 Docker 规则）：
   ```bash
   sudo ufw allow in on tailscale0 comment 'Tailscale mesh'
   sudo ufw allow 41641/udp comment 'Tailscale WireGuard'
   ```
   - 在云主机控制台安全组同步放行 **`41641/udp`**，通常即可把海外 DERP 中继（~400ms）压到 P2P 直连（~10–40ms）。

3. **加入 Tailnet 并开启免隧道 HTTPS 面板**：
   ```bash
   sudo tailscale up --hostname=<node-name> --accept-routes=false
   sudo tailscale set --operator=<user>
   ```
   - 在 Tailscale 控制台 **DNS** 页面启用 **HTTPS Certificates**，并在 **Machines** 页面对服务器节点开启 **Disable key expiry**（防止 180 天后密钥过期掉线）。
   - 将本机 `127.0.0.1:3080` 映射为仅限 tailnet 内网的 HTTPS 入口（**严禁开 `tailscale funnel`**）：
     ```bash
     tailscale serve --bg http://127.0.0.1:3080
     tailscale serve status
     ```
   - **Windows 代理绕过注意**：若本机浏览器开启了系统代理，需在绕过列表中加入 `*.ts.net`（纯 IP 访问可补 `100.*`），避免访问 `*.ts.net` 被代理软件发往外部节点导致 TLS 握手失败。

### 2. 无域名自建私有 DERP 中继（`derper` + `sha256-raw` 指纹固定）

当手机 4G/5G 或受限公司网络无法打洞时，自建国内 DERP 可避免走海外官方中继；使用自签 IP 证书 + `sha256-raw` 指纹固定**无需域名与备案**，复用 `3478/tcp`（TLS）与 `3478/udp`（STUN），并用 `-http-port=-1` 禁用 80 端口。

1. **临时容器编译官方 `derper` 并清理构建镜像**：
   ```bash
   docker run --rm --memory=1g -v /usr/local/bin:/out \
     -e GOMAXPROCS=2 -e CGO_ENABLED=0 -e GOPROXY=https://goproxy.cn,direct -e GOTOOLCHAIN=auto \
     golang:alpine sh -c 'GOBIN=/out go install tailscale.com/cmd/derper@latest'
   sudo chmod 755 /usr/local/bin/derper
   docker rmi golang:alpine
   ```

2. **生成 10 年期自签 IP 证书并提取 `sha256-raw` 指纹**：
   ```bash
   export SERVER_PUBLIC_IP="<服务器公网IP>"
   sudo mkdir -p /etc/derper && sudo chmod 700 /etc/derper
   sudo openssl req -x509 -newkey rsa:4096 -sha256 -days 3650 -nodes \
     -keyout "/etc/derper/${SERVER_PUBLIC_IP}.key" \
     -out "/etc/derper/${SERVER_PUBLIC_IP}.crt" \
     -subj "/CN=${SERVER_PUBLIC_IP}" \
     -addext "subjectAltName=IP:${SERVER_PUBLIC_IP}"
   sudo chmod 600 "/etc/derper/${SERVER_PUBLIC_IP}.key"
   sudo openssl x509 -in "/etc/derper/${SERVER_PUBLIC_IP}.crt" -outform der | sha256sum
   ```

3. **放行端口并注册 `derper.service`（开启 `-verify-clients` 防白嫖）**：
   ```bash
   sudo ufw allow 3478/tcp comment 'Tailscale DERP HTTPS'
   sudo ufw allow 3478/udp comment 'Tailscale DERP STUN'
   ```
   *(云主机安全组需同时放行 `3478/tcp` 与 `3478/udp`。)*

   `/etc/systemd/system/derper.service` 核心配置（`MemoryMax=160M`）：
   ```ini
   [Unit]
   Description=Tailscale Private DERP Relay (derper)
   After=network-online.target tailscaled.service
   Wants=tailscaled.service

   [Service]
   Type=simple
   ExecStart=/usr/local/bin/derper -hostname=<SERVER_PUBLIC_IP> -certmode=manual -certdir=/etc/derper -a=:3478 -http-port=-1 -stun -stun-port=3478 -verify-clients
   Restart=on-failure
   RestartSec=5
   MemoryMax=160M

   [Install]
   WantedBy=multi-user.target
   ```

4. **配置 Tailscale ACL `derpMap` 与验证**：
   在 Tailscale 控制台 **Access Controls** 顶层添加（设 `"OmitDefaultRegions": false` 保留官方节点兜底）：
   ```json
   "derpMap": {
     "OmitDefaultRegions": false,
     "Regions": {
       "901": {
         "RegionID": 901,
         "RegionCode": "<region-code>",
         "RegionName": "<Region Name>",
         "Nodes": [
           {
             "Name": "901a",
             "RegionID": 901,
             "HostName": "<SERVER_PUBLIC_IP>",
             "IPv4": "<SERVER_PUBLIC_IP>",
             "DERPPort": 3478,
             "STUNPort": 3478,
             "CertName": "sha256-raw:<64位小写hex指纹>"
           }
         ]
       }
     }
   }
   ```
   验证：`tailscale debug derp 901`（应同时看到 DERP TLS 建连成功与 IPv4 STUN 返回）及 `tailscale netcheck`。

### 3. UDP 级 Peer Relay 与网卡 GRO 优化

> 私有 `derper` 走 TCP-over-TLS（`3478/tcp`），在移动弱网或丢包场景下容易出现队头阻塞；Tailscale v1.86+ 起原生支持 **Peer Relays**（纯 UDP 中继）。开启后可形成 **「P2P 直连 → 私有 Peer Relay (UDP) → 私有 DERP (TCP) → 官方 DERP」** 四级降级链路。

1. **放行 `40000/udp` 并开启 Peer Relay**（不执行 `ufw reload`，避免影响 Docker iptables；云主机控制面板安全组同步放行 `40000/udp`）：
   ```bash
   sudo ufw allow 40000/udp comment 'Tailscale Peer Relay'
   tailscale set --relay-server-port=40000 --relay-server-static-endpoints=<SERVER_PUBLIC_IP>:40000
   ```
   *(云服务器通常位于 1:1 NAT 后，显式配置 `--relay-server-static-endpoints` 可直接向对端通告公网固定端口。)*

2. **在 Tailscale 控制台配置 ACL `grants` 授权**：
   在 **Access Controls** 中添加（注意**必须保留默认 `"ip": ["*"]` 全通放行规则**，若仅写 `grants` 而删掉 `acls` 且不补 `"ip": ["*"]`，Tailscale 会生成空目标端口过滤规则导致 `tailscale ping` 通但所有 TCP/UDP 业务流量被 `no rules matched` 丢弃）：
   ```json
   "grants": [
     {
       "src": ["*"],
       "dst": ["*"],
       "ip": ["*"]
     },
     {
       "src": ["autogroup:member"],
       "dst": ["<relay-tailscale-ip-or-tag>"],
       "app": {
         "tailscale.com/cap/relay": []
       }
     }
   ]
   ```
   > **注意**：开启 Peer Relay 之前若原本依赖 Tailscale 默认的 `acls` 全通规则，切勿在迁移或新增 `grants` 时删掉所有 `"ip": ["*"]` 规则；出现 `tailscale ping` 正常但 `tailscale serve`（`443`/`8445`）超时的现象时，优先用 `journalctl -u tailscaled` 检查是否有 `Drop: TCP{...} no rules matched` 日志。

3. **开启并持久化网卡 `rx-udp-gro-forwarding`（改善 UDP 转发吞吐）**：
   写入 `/etc/networkd-dispatcher/routable.d/50-tailscale`（`chmod 0755`）：
   ```sh
   #!/bin/sh
   NETDEV=$(ip route show default | awk '{print $5; exit}')
   [ -n "$NETDEV" ] && /usr/sbin/ethtool -K "$NETDEV" rx-udp-gro-forwarding on rx-gro-list off
   ```
   立即生效：`sudo /etc/networkd-dispatcher/routable.d/50-tailscale`。

4. **验证**：
   - 服务器端：`sudo ss -lunp | grep :40000` 确认 `tailscaled` 已监听 `40000/udp`，`ethtool -k <eth0> | grep -E "rx-udp-gro-forwarding|rx-gro-list"` 确认分别为 `on` / `off`。
   - 客户端：`tailscale ping <目标节点>` 在无法 P2P 打洞的受限网络下应显示 `via peer-relay(...)`。

### 4. 轻量拓扑监控大屏（`/opt/ts-topo` + `ts-topo.service`）

- **部署形态**：独立放在 `/opt/ts-topo`（不进入 `/opt/rimbot/app`，**不参与 `npm run deploy`**），零外部 npm 依赖，纯 Node.js ESM 后端（`/opt/ts-topo/server.mjs`）+ 单文件 HTML/SVG 前端（`/opt/ts-topo/public/index.html`），设备中文别名落盘 `/opt/ts-topo/aliases.json`；可选的中枢外联探针配置落盘 `/opt/ts-topo/egress.json`（`chmod 600`，仅服务器本地保存、严禁入仓，向组网接口输出脱敏的 `egress` 延迟与 CF 机房代码，契约见 [NETWORK-TOPOLOGY-MOBILE.md](NETWORK-TOPOLOGY-MOBILE.md)）。
- **资源边界**：仅监听 `127.0.0.1:18445`，由用户级 `~/.config/systemd/user/ts-topo.service` 托管（`MemoryMax=64M`），仅在页面打开时按需调用 `tailscale status --json` 与 `tailscale ping`，无人打开时不轮询（闲置 CPU 为 0）。
- **独立内网端口暴露**（与 `443 -> 3080` RimBot 面板共存）：
  ```bash
  tailscale serve --bg --https=8445 http://127.0.0.1:18445
  tailscale serve status
  ```
- **反向代理信任配置**：通过 `tailscale serve`（本机回环 `127.0.0.1` 反代）暴露 RimBot 时，在面板将 `security.trustedProxy` 设为 `127.0.0.1, ::1`，让 `mobile-console` 从 `X-Forwarded-For` 提取客户端真实 Tailscale IP（用于识别 `viewerNodeId` /「本机」标识及按 IP 独立限流）。
- **日常运维与换机备份**：
  - 排查命令：`systemctl --user status ts-topo.service`、`sudo systemctl status derper.service`、`tailscale serve status`。
  - 重装或迁移服务器前，除 RimBot 自身数据外，记得一并备份 `~/.dsh/.env`、`~/.dsh/profiles/web/cordis.patch.yml`、`/etc/derper`（自签证书）与 `/opt/ts-topo`（大屏源码、设备别名 `aliases.json` 与外联探针配置 `egress.json`）。
