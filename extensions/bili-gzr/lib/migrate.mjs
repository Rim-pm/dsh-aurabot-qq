// 首次启动一次性无损迁移：
// 只读复制老 cfg.bili 与根数据目录（bili.json / bili-seen.json / bili-subs.json / bili-reports / bili-digest / bili-shots），
// 绝不删改旧配置或旧文件；任意单步失败只打 warn，不阻塞模块启动；完成后写 .migrated.json 保证幂等。

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanExamples } from './examples.mjs'
import { readJson, splitBiliCookie, writeJson } from './util.mjs'

const MIGRATED_MARKER = '.migrated.json'

const SETTINGS_KEYS = [
  'enabled', 'subsOnly', 'autoBrowse', 'offpeak',
  'intervalHours', 'maxRunsPerDay', 'perRun', 'keywords', 'minViews', 'maxAgeDays',
  'shareToOwner', 'like', 'maxLikesPerDay', 'maxFavsPerDay', 'favWorthFolderId', 'favOkFolderId',
  'dailyDigest', 'dailyDigestHour', 'transcribe', 'vision', 'visionFrames', 'browseModel',
  'ffmpegPath', 'shotChance', 'shotLibrary',
  'subIntervalMin', 'subGapSec', 'subMaxPerPoll', 'subForwardImages', 'subDigest',
  'aiFilter', 'aiFilterPrompt', 'aiFilterModel', 'aiFilterMinLevel', 'aiFilterVision',
  'aiFilterMaxChars', 'aiFilterTimeoutSec', 'aiFilterLink',
]

function isUnsetValue(curVal, defaultVal) {
  if (curVal === undefined || curVal === null) return true
  if (typeof curVal === 'string') return curVal === '' || (defaultVal !== undefined && curVal === defaultVal)
  if (typeof curVal === 'boolean' || typeof curVal === 'number') return defaultVal !== undefined ? curVal === defaultVal : false
  if (typeof curVal === 'object' && !Array.isArray(curVal)) {
    const provider = String(curVal.provider || '').trim()
    const model = String(curVal.model || '').trim()
    return !provider && !model
  }
  return false
}

function normalizeLegacySub(sub) {
  if (!sub || typeof sub !== 'object' || !sub.mid) return null
  return {
    mid: String(sub.mid),
    name: String(sub.name || ''),
    filters: Array.isArray(sub.filters) ? sub.filters.map((x) => String(x || '').trim()).filter(Boolean) : [],
    prompt: String(sub.prompt || '').trim().slice(0, 500),
    mode: sub.mode === 'raw' ? 'raw' : 'auto',
    minLevel: Math.max(0, Math.min(3, Math.round(Number(sub.minLevel) || 0))),
    examples: cleanExamples(sub.examples),
  }
}

function copyDirReadOnly(srcDir, dstDir, copied, warn) {
  if (!existsSync(srcDir)) return
  let entries = []
  try {
    entries = readdirSync(srcDir, { withFileTypes: true })
  } catch (err) {
    warn(`迁移目录读取失败 ${srcDir}：${err.message}`)
    return
  }
  mkdirSync(dstDir, { recursive: true })
  for (const entry of entries) {
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    try {
      if (entry.isDirectory()) {
        copyDirReadOnly(src, dst, copied, warn)
      } else if (entry.isFile() && !existsSync(dst)) {
        copyFileSync(src, dst)
        copied.push(dst)
      }
    } catch (err) {
      warn(`迁移文件失败 ${src}：${err.message}`)
    }
  }
}

function copyFileReadOnly(src, dst, copied, warn) {
  if (!existsSync(src) || existsSync(dst)) return
  try {
    mkdirSync(resolve(dst, '..'), { recursive: true })
    copyFileSync(src, dst)
    copied.push(dst)
  } catch (err) {
    warn(`迁移文件失败 ${src}：${err.message}`)
  }
}

/**
 * 执行一次性无损迁移。
 * @param {object} o
 * @param {(...parts:string[])=>string} o.dataDir api.dataDir
 * @param {string} [o.legacyRoot] 旧数据根目录（默认为 dataDir() 的上两级 plugins-data/aurabot/）
 * @param {()=>object} [o.getConfig] api.config
 * @param {()=>object} [o.getSettings] api.settings
 * @param {(patch:object)=>void} [o.saveSettings] api.saveSettings
 * @param {object} [o.defaults] 默认设置，用于识别未手动修改的字段
 * @param {object} [o.log] api.log
 */
export function migrateLegacy({ dataDir, legacyRoot, getConfig, getSettings, saveSettings, defaults = {}, log } = {}) {
  const marker = dataDir('.migrated.json')
  if (existsSync(marker)) return { migrated: false, reason: 'already' }

  const warn = (msg) => log?.warn?.(msg)
  const root = legacyRoot || resolve(dataDir(), '../..')
  const copied = []
  const settingsPatch = {}

  // 1. 迁老 cfg.bili 配置（只填尚未自定义的项，不覆盖用户已填值）
  try {
    const legacyBili = getConfig?.()?.bili
    if (legacyBili && typeof legacyBili === 'object') {
      const cur = (typeof getSettings === 'function' ? getSettings() : {}) || {}
      for (const key of SETTINGS_KEYS) {
        if (!(key in legacyBili) || legacyBili[key] === undefined) continue
        if (!isUnsetValue(cur[key], defaults[key])) continue
        if (key === 'keywords') {
          const val = Array.isArray(legacyBili.keywords)
            ? legacyBili.keywords.map((x) => String(x || '').trim()).filter(Boolean).join('\n')
            : String(legacyBili.keywords || '')
          if (val) settingsPatch.keywords = val
        } else if (key === 'browseModel' || key === 'aiFilterModel') {
          const m = legacyBili[key]
          if (m && typeof m === 'object' && (m.provider || m.model)) {
            settingsPatch[key] = { provider: String(m.provider || ''), model: String(m.model || '') }
          }
        } else if (key === 'aiFilterLink' && typeof legacyBili.aiFilterLink === 'boolean') {
          settingsPatch.aiFilterLink = legacyBili.aiFilterLink ? 'always' : 'long'
        } else if (key === 'aiFilterMaxChars' && legacyBili.aiFilterMaxChars === 800) {
          continue
        } else {
          settingsPatch[key] = legacyBili[key]
        }
      }

      const ck = splitBiliCookie(legacyBili)
      if (!cur.sessdata && ck.sessdata) settingsPatch.sessdata = ck.sessdata
      if (!cur.biliJct && ck.biliJct) settingsPatch.biliJct = ck.biliJct

      if (Object.keys(settingsPatch).length && typeof saveSettings === 'function') {
        saveSettings(settingsPatch)
      }

      // 订阅列表迁入独立 subs.json
      const subsFile = dataDir('subs.json')
      if (Array.isArray(legacyBili.subs) && legacyBili.subs.length && !existsSync(subsFile)) {
        const items = legacyBili.subs.map(normalizeLegacySub).filter(Boolean)
        if (items.length) {
          writeJson(subsFile, { version: 1, items })
          copied.push(subsFile)
        }
      }

      // 设备指纹迁入独立 device.json
      const deviceFile = dataDir('device.json')
      if ((ck.buvid3 || ck.buvid4 || ck.dedeUserId) && !existsSync(deviceFile)) {
        writeJson(deviceFile, {
          buvid3: ck.buvid3 || '',
          buvid4: ck.buvid4 || '',
          dedeUserId: ck.dedeUserId || '',
        })
        copied.push(deviceFile)
      }
    }
  } catch (err) {
    warn(`迁移老 cfg.bili 失败：${err.message}`)
  }

  // 2. 迁老数据文件与目录（只读复制；先查根数据目录，再补充查可能存在的 modules-data/bili-observer/）
  const obsDir = join(root, 'modules-data', 'bili-observer')
  const filePairs = [
    [join(root, 'bili.json'), dataDir('state.json')],
    [join(root, 'bili-seen.json'), dataDir('seen.json')],
    [join(root, 'bili-subs.json'), dataDir('subs-state.json')],
    [join(obsDir, 'bili.json'), dataDir('state.json')],
    [join(obsDir, 'bili-seen.json'), dataDir('seen.json')],
    [join(obsDir, 'bili-subs.json'), dataDir('subs-state.json')],
    [join(obsDir, 'state.json'), dataDir('state.json')],
    [join(obsDir, 'seen.json'), dataDir('seen.json')],
    [join(obsDir, 'subs-state.json'), dataDir('subs-state.json')],
  ]
  for (const [src, dst] of filePairs) copyFileReadOnly(src, dst, copied, warn)

  const dirPairs = [
    [join(root, 'bili-reports'), dataDir('reports')],
    [join(root, 'bili-digest'), dataDir('digest')],
    [join(root, 'bili-shots'), dataDir('shots')],
    [join(obsDir, 'bili-reports'), dataDir('reports')],
    [join(obsDir, 'bili-digest'), dataDir('digest')],
    [join(obsDir, 'bili-shots'), dataDir('shots')],
  ]
  for (const [src, dst] of dirPairs) copyDirReadOnly(src, dst, copied, warn)

  // 3. 写入幂等标记
  try {
    writeJson(marker, {
      version: 1,
      at: Date.now(),
      copiedCount: copied.length,
      settingsKeys: Object.keys(settingsPatch),
    })
  } catch (err) {
    warn(`写入迁移标记 ${MIGRATED_MARKER} 失败：${err.message}`)
  }

  return { migrated: true, copied, settingsKeys: Object.keys(settingsPatch) }
}
