// Aurabot 扩展：手机控制台（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/kit.mjs               —— Bearer 鉴权（独立密钥 / 联动复用）、反代感知限流、双宿主兼容路由封装
//   lib/core-routes.mjs       —— info/send + overview/self/memory/expression/platforms/system/logs + persona/use
//   lib/backup.mjs            —— 备份列表、全量/仅配置异步打包、云备份触发、WebDAV 列表与开关门禁流式下载
//   lib/thumb.mjs             —— 透明 WebP/PNG 缩略图生成与缓存
//   lib/stickers.mjs          —— 表情包分页、原图/缩略图、内容哈希乐观锁与改删传
//   lib/gallery.mjs           —— 画廊列表/原图与手机生图
//   lib/memory.mjs            —— 记忆分页、星图统计与人物总览
//   lib/little-notes-data.mjs —— 小本本数据读写与乐观锁辅助
//   lib/little-notes.mjs      —— 小本本 /little-notes/* 开放路由
//   lib/network.mjs           —— 组网拓扑透明代理（topology/ping/alias）
//   lib/usage.mjs             —— 消耗统计、预算护栏监控、峰谷状态与预算应急调节
//   lib/models.mjs            —— 全仓模型槽位单选、按会话例外与整套方案切换/撤销
//   lib/magpie.mjs            —— Magpie 回环额度监控、趋势历史、手动刷新与模型级启停
//   lib/registry.mjs          —— 扩展命名空间反转挂载与 OAS/Muse 休眠兜底

import { dirname } from 'node:path'
import { createMobileKit, isTrustedProxyEnabled } from './lib/kit.mjs'
import { mountCoreRoutes } from './lib/core-routes.mjs'
import { mountBackupRoutes } from './lib/backup.mjs'
import { mountStickerRoutes } from './lib/stickers.mjs'
import { mountGalleryRoutes } from './lib/gallery.mjs'
import { mountMemoryRoutes } from './lib/memory.mjs'
import { mountLittleNotesRoutes } from './lib/little-notes.mjs'
import { mountNetworkRoutes } from './lib/network.mjs'
import { mountUsageRoutes } from './lib/usage.mjs'
import { mountModelRoutes } from './lib/models.mjs'
import { DEFAULT_MAGPIE_GATEWAY_URL, mountMagpieRoutes } from './lib/magpie.mjs'
import { createNamespaceRegistry } from './lib/registry.mjs'

const BASE_PATH = '/aurabot/api/ext/mobile-console'

export const defaults = {
  token: '',
  tsTopoUrl: '',
  magpieGatewayUrl: DEFAULT_MAGPIE_GATEWAY_URL,
  magpieBin: '',
  allowBackupDownload: false,
}

export const settingFields = [
  {
    key: 'token',
    label: '独立访问密钥（可选）',
    type: 'password',
    hint: '留空则复用面板「扩展 → 联动」的 Bearer 密钥；填写后本扩展可脱离联动开关独立鉴权',
  },
  {
    key: 'tsTopoUrl',
    label: '组网拓扑服务地址（可选）',
    type: 'text',
    hint: '留空则关闭组网透明代理；仅允许本机回环地址，例如 http://127.0.0.1:18445',
  },
  {
    key: 'magpieGatewayUrl',
    label: 'Magpie 网关地址（可选）',
    type: 'text',
    hint: '默认 http://127.0.0.1:3425；留空则关闭 Magpie 额度监控，仅允许本机回环地址',
  },
  {
    key: 'magpieBin',
    label: 'Magpie CLI 路径（可选）',
    type: 'text',
    hint: '留空自动探测 PATH 或 ~/.local/bin/magpie；用于执行模型级启停开关',
  },
  {
    key: 'allowBackupDownload',
    label: '允许手机端下载备份包',
    type: 'switch',
    hint: '默认关闭；备份包内含聊天记录与账号凭证，仅在需要将 zip 存到手机本地时临时开启',
  },
]

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'mobile-console',
  name: '手机控制台',
  version: '1.0.0',
  api: 1,
  description: '面向手机 App 与远端客户端的开放接口网关：聚合总览、记忆、表情包、图库、小本本、系统备份及扩展反向挂载',
  navGroup: 'market',
  panel: 'panel.js',
  defaults,
  settings: settingFields,

  setup(api, opts = {}) {
    const startedAt = opts.startedAt || Date.now()
    const settings = () => ({ ...defaults, ...(api.settings?.() || {}) })
    const getConfig = () => api.config?.() || {}
    const dataRoot = opts.dataRoot || dirname(dirname(api.dataDir()))
    const modulesDataRoot = opts.modulesDataRoot || dirname(api.dataDir())

    const kit = createMobileKit({ api, settings, getConfig })
    const usageCtrl = mountUsageRoutes(kit, api, {
      dataRoot,
      usageLib: opts.usageLib,
      budgetLib: opts.budgetLib,
      fxLib: opts.fxLib,
      offpeakLib: opts.offpeakLib,
      now: opts.now,
    })
    const modelCtrl = mountModelRoutes(kit, api, {
      dataRoot,
      usageCtrl,
      now: opts.now,
    })
    const magpieCtrl = mountMagpieRoutes(kit, api, {
      dataRoot,
      settings,
      getConfig,
      fetchImpl: opts.fetchImpl,
      execFileImpl: opts.execFileImpl,
      magpieDir: opts.magpieDir,
      magpieBin: opts.magpieBin,
      gatewayKey: opts.gatewayKey,
      now: opts.now,
    })
    const backupCtrl = mountBackupRoutes(kit, api, {
      dataRoot,
      settings,
      backupLib: opts.backupLib,
      backupPushLib: opts.backupPushLib,
      now: opts.now,
    })
    mountCoreRoutes(kit, api, {
      startedAt,
      getBudgetSummary: usageCtrl.getBudgetSummary,
      getBackupSummary: backupCtrl.getSystemSummary,
      getMagpieSummary: magpieCtrl.getSummary,
    })
    mountStickerRoutes(kit, api, { dataRoot })
    mountGalleryRoutes(kit, api, { dataRoot, paintings: opts.paintings })
    mountMemoryRoutes(kit, api, { modulesDataRoot, dataRoot })
    mountLittleNotesRoutes(kit, api, { modulesDataRoot, dataRoot })
    const networkCtrl = mountNetworkRoutes(kit, api, {
      settings,
      getConfig,
      fetchImpl: opts.fetchImpl,
      now: opts.now,
    })
    const registry = createNamespaceRegistry(kit, api, { dataRoot })

    const status = () => {
      const cfg = getConfig()
      const customToken = String(settings().token || '').trim()
      return {
        ok: true,
        basePath: BASE_PATH,
        authMode: customToken ? 'custom' : 'bridge',
        bridgeHttp: Boolean(cfg.bridge?.http),
        trustedProxy: isTrustedProxyEnabled(cfg.security?.trustedProxy),
        allowBackupDownload: backupCtrl.getDownloadEnabled(),
        backupJob: backupCtrl.getBackupJob(),
        backupPushJob: backupCtrl.getPushJob(),
        networkState: networkCtrl.getState(),
        magpieState: magpieCtrl.getState(),
        presetsCount: modelCtrl.presetsCount(),
        modules: {
          stickers: Boolean(api.has?.('stickers')),
          memory: Boolean(api.has?.('memory')),
          imagegen: Boolean(api.has?.('imagegen')),
          littleNotes: Boolean(api.has?.('little-notes')),
          oasNotify: Boolean(api.has?.('oas-notify')),
          museNotify: Boolean(api.has?.('muse-notify')),
          douyinSave: Boolean(api.has?.('douyin-save')),
          agyConsole: Boolean(api.has?.('agy-console')),
          network: networkCtrl.isConfigured(),
          magpie: magpieCtrl.isConfigured(),
          usage: true,
          models: true,
        },
        namespaces: registry.listNamespaces(),
      }
    }

    // 面板自检接口：不加 access: 'open'，按管理面仅本机放行。
    api.route('/panel-status', async () => status())

    return {
      basePath: BASE_PATH,
      registerNamespace: registry.registerNamespace,
      unregisterNamespace: registry.unregisterNamespace,
      listNamespaces: registry.listNamespaces,
      status,
    }
  },
}
