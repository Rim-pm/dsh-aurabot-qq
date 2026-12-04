// 内置模块：表情包。偷表情、回复时按情绪配一张、她自己整理表情库。
// 导出的就是表情库（createStickerStore 的返回值），聊天中枢发表情、偷表情都找它。

import { readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { createStickerStore, stickerPath, MAX_STICKER_BYTES, PANEL_UPLOAD_MAX_BYTES, THUMB_WIDTHS, thumbCachePath, thumbCacheFile, buildStickerThumb, libraryRev } from '../../features/stickers.js'
import { defineTool, int, str } from '../../tools/tools.js'
import { fetchImage, segmentBytes, formatBytes } from '../../core/net.js'
import { findSharp, findFfmpeg, ffmpegSupportsWebp } from '../../core/img.js'
import { resolvePainting } from '../../features/paintings.js'
import { imageSize } from '../../chat/inbound.js'

export default {
  id: 'stickers',
  name: '表情包',
  version: '1.0.0',
  description: '偷表情、回复时按情绪配表情、她自己改名删图；关掉后不发也不收表情',
  tab: 'stickers',
  files: ['features/stickers.js'],
  setup(api) {
    const { hub, onebot, http } = api.core
    const store = createStickerStore({ dsh: api.dsh, getConfig: api.config, onebot, log: api.log })

    api.tool(({ chat, level, sessionId }) => {
      if (chat.kind === 'system') return []
      const current = chat.chatId
      const tools = [
        // 表情包关着就不挂「发表情」（整理表情库的工具照样留着）
        ...(api.config().stickers.enabled ? [defineTool({
          name: 'qq_send_sticker',
          description: '在当前 QQ 聊天里发一张表情包。name 写表情的名字或情绪（如「委屈」「开心」「早晚安」），会在表情库里模糊匹配。一般直接在回复里写 <sticker:名字> 就行，这个工具用于回复之外单独补发。',
          properties: { name: str('表情名字或情绪关键词') },
          required: ['name'],
          execute: async ({ name }) => {
            const ok = await hub.sendSticker(current, String(name || ''))
            return ok ? { ok: true, message: '发了' } : { ok: false, message: '表情库里没找到合适的' }
          },
        })] : []),
        defineTool({
          name: 'qq_list_stickers',
          description: '看看表情库里有哪些表情（名字和标签），挑表情前可以先看。非主人只能看到数量，名字和标签只给主人看。',
          properties: { query: str('可选，按名字/标签筛选') },
          execute: async ({ query }) => {
            const items = store.library().items
            if (!hub.turnSendersAllOwner(sessionId)) return { ok: true, count: items.length, message: `表情库里有 ${items.length} 张表情；名字和标签只给主人看` }
            const q = String(query || '').trim()
            const hit = (q ? items.filter((i) => (i.name || '').includes(q) || (i.tags || []).some((t) => t.includes(q))) : items).slice(-60)
            return { ok: true, count: items.length, message: hit.length ? hit.map((i) => `${i.name || '未命名'}${i.tags?.length ? '（' + i.tags.join('/') + '）' : ''}`).join('、') : '没有符合的表情', items: hit.map((i) => ({ name: i.name, tags: i.tags })) }
          },
        }),
        defineTool({
          name: 'qq_edit_sticker',
          description: '整理表情库：给一张表情改名字、改标签，或者删掉。名字不贴切、别人建议改名、标签不对的时候用；不喜欢、重复、发不出去的表情可以删。sticker 写现在的名字或标签（模糊匹配）。',
          properties: {
            sticker: str('要改的那张表情现在的名字或标签'),
            new_name: str('新名字（12 字以内，不改就不填）'),
            tags: { type: 'array', items: { type: 'string' }, description: '新标签（情绪 / 用途，比如 开心、委屈、嘲讽；不改就不填）' },
            delete: { type: 'boolean', description: 'true = 删掉这张表情' },
          },
          required: ['sticker'],
          execute: async ({ sticker, new_name, tags, delete: del }) => {
            const item = store.match(String(sticker || ''))
            if (!item) return { ok: false, message: '表情库里没找到这张' }
            const label = item.name || item.md5.slice(0, 8)
            if (del) {
              // 删表情一律要主人单独发话：同轮混进别人就不能借主人的在场删库
              if (!hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '删表情要主人发话' }
              const r = await store.remove(item.md5)
              return r.ok ? { ok: true, message: `删掉了「${label}」` } : { ok: false, message: r.reason || '没删成' }
            }
            if (!new_name && !(Array.isArray(tags) && tags.length)) return { ok: false, message: '要说改成什么' }
            const r = store.rename(item.md5, new_name ? String(new_name).trim().slice(0, 12) : undefined, Array.isArray(tags) && tags.length ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 5) : undefined)
            return r.ok ? { ok: true, message: `改好了：「${label}」→「${r.item.name}」${r.item.tags?.length ? '（' + r.item.tags.join('/') + '）' : ''}` } : { ok: false, message: '没改成' }
          },
        }),
      ]
      // 「她挑」模式：聊天里刚收到的表情，喜欢就凭编号收下；也能收自己刚画的图
      // （「只听主人的」下，别人在场时不能自己收，得等主人发话）
      tools.push(defineTool({
        name: 'qq_collect_sticker',
        description: '悄悄把聊天里刚出现的表情收进自己的表情库（喜欢才收，不喜欢就别调）。index 从 1 开始；name 是你给它起的名字。收表情是你自己的小习惯，通常不用跟对方说你收没收到。主人让你收哪张，你收哪张（「只听主人的」模式下：主人私聊里可以自己挑着收；群里这一轮只有主人说话时也能自己收，有别人在场就要等主人发话）。传 painting（画作编号，如 #1）时，收的是你自己刚画的那张图，不是聊天里的表情。',
        properties: {
          index: int('第几张表情（从 1 开始，默认 1）'),
          latest_image: { type: 'boolean', description: '仅当对方明确要求收藏一张以普通图片发来的表情时设为 true，选最近一张图片（近方形且最长边不超过 1024 像素），与 index、painting 二选一' },
          name: str('给它起的名字（≤12 字）'),
          tags: { type: 'array', items: { type: 'string' }, description: '标签，如 开心/委屈' },
          painting: str('画作编号（如 #1）：收你自己刚画的图时填，和 index 二选一'),
        },
        required: [],
        execute: async ({ index, name, tags, painting, latest_image }) => {
          // 收自己的画：不受「只听主人的」限制（这是她自己画的，不是别人的表情）
          if (painting) {
            const p = resolvePainting(current, painting)
            if (!p) return { ok: false, message: `找不到画作 ${painting}（可能是编号过期了，先让我画一张？）` }
            let buf
            try {
              buf = readFileSync(p.path)
            } catch (error) {
              return { ok: false, message: '这张画的文件读不到了：' + error.message }
            }
            const r = await store.addFromBuffer(buf, {
              name: String(name || '').trim().slice(0, 12),
              tags: Array.isArray(tags) ? tags.slice(0, 3) : [],
              from: 'painting',
            })
            if (!r.ok) return { ok: false, message: r.reason || '没存成' }
            if (r.existed) return { ok: true, message: `库里已经有这张了（叫「${r.item.name || '未命名'}」）` }
            return { ok: true, message: `收进库了：「${r.item.name || '未命名'}」（${p.prompt ? '画的是' + p.prompt : '自己画的'}）` }
          }
          if (!api.config().stickers.collect) return { ok: false, message: '偷表情关着' }
          const mode = (api.config().stickers.collectMode || 'auto')
          if (mode === 'owner' && !hub.turnSendersAllOwner(sessionId)) {
            return { ok: false, message: '现在是「只听主人的」模式：这一轮有别人在，得主人让我收才行' }
          }
          if (latest_image && !(current.startsWith('group:') ? api.config().stickers.fromGroups : api.config().stickers.fromPrivate)) {
            return { ok: false, message: '没有开启从这个会话收表情' }
          }
          const photo = latest_image ? hub.recentMedia(current).at(-1) : null
          const seg = latest_image
            ? (photo?.seg.type === 'image' && !photo.sticker ? photo.seg : null)
            : hub.stickerOf(current, index || 1)
          if (!seg) return { ok: false, message: '这张表情已经拿不到了（超过 30 分钟，或者这一轮里没有这张）' }
          let buf
          try {
            buf = await segmentBytes(seg, onebot, { maxBytes: MAX_STICKER_BYTES })
          } catch (error) {
            return { ok: false, message: '这张表情下载失败了：' + error.message }
          }
          if (latest_image) {
            const { width, height } = imageSize(buf)
            const ratio = width / height
            if (!(ratio >= 0.75 && ratio <= 4 / 3) || Math.max(width, height) > 1024) {
              return { ok: false, message: '普通图片需要近方形且最长边不超过 1024 像素才能作为表情收藏' }
            }
          }
          const r = await store.addFromBuffer(buf, {
            name: String(name || '').trim().slice(0, 12),
            tags: Array.isArray(tags) ? tags.slice(0, 3) : [],
            from: current,
          })
          if (!r.ok) return { ok: false, message: r.reason || '没存成' }
          if (r.existed) return { ok: true, message: `库里已经有这张了（叫「${r.item.name || '未命名'}」）` }
          return { ok: true, message: `收进库了：「${r.item.name || '未命名'}」` }
        },
      }))
      // 主人让她存表情：存这个聊天里刚发来的那张（她看得见图，但拿不到图片地址，所以由插件去找）；
      // 传 painting（画作编号）时存的是她自己刚画的那张
      tools.push(defineTool({
        name: 'qq_save_sticker',
        description: '把这个聊天里刚发来的那张表情包 / 图片收进你的表情库（同时收藏到 QQ）。主人说「存一下这个表情」「导入这个表情」「收藏这张」时用。传 painting（画作编号，如 #1）时，存的是你自己刚画的那张图。name 是不超过 12 个字的备注，可以不填（会自动看图起名）。',
        properties: {
          name: str('备注（≤12 字，可不填）'),
          tags: { type: 'array', items: { type: 'string' }, description: '标签，如 开心/委屈（可不填）' },
          painting: str('画作编号（如 #1）：存你自己刚画的图时填'),
        },
        execute: async ({ name, tags, painting }) => {
          if (!hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能让我存表情' }
          let buf
          if (painting) {
            const p = resolvePainting(current, painting)
            if (!p) return { ok: false, message: `找不到画作 ${painting}（编号可能过期了，先让我画一张？）` }
            try {
              buf = readFileSync(p.path)
            } catch (error) {
              return { ok: false, message: '这张画的文件读不到了：' + error.message }
            }
          } else {
            const media = hub.recentMedia(current)
            // 优先主人自己发的，其次这个聊天里最近的
            const pick = media.filter((x) => x.userId === String(api.config().ownerQQ)).at(-1) || media.at(-1)
            if (!pick) return { ok: false, message: '最近半小时这个聊天里没有人发表情或图片，先把那张发过来' }
            // 下载失败要说清是哪一步、多大：以前这里没 try，异常直接冒到工具层，
            // 模型只看到三个字「太大了」，只能让主人换一张反复试（#332）
            try {
              buf = await segmentBytes(pick.seg, api.core.onebot, { maxBytes: MAX_STICKER_BYTES })
            } catch (error) {
              return { ok: false, message: '这张表情下载失败了：' + error.message }
            }
          }
          const r = await store.addFromBuffer(buf, { name: String(name || '').slice(0, 12), tags: Array.isArray(tags) ? tags.slice(0, 3) : [], from: 'tool' })
          if (!r.ok) return { ok: false, message: r.reason || '没存成' }
          if (r.existed) return { ok: true, message: `库里已经有这张了（叫「${r.item.name || '未命名'}」）` }
          return { ok: true, message: `存好了${r.item.name ? '「' + r.item.name + '」' : ''}` }
        },
      }))
      tools.push(defineTool({
        name: 'qq_import_qq_stickers',
        description: '把你 QQ「我喜欢的」收藏里已有的表情全部导进表情库（已经有的跳过），之后就能用 <sticker:名字> 发它们。主人让你「导入收藏的表情」「同步一下 QQ 表情」时用。',
        execute: async () => {
          if (!hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能让我导入收藏的表情' }
          return store.importFromQQ()
        },
      }))
      // 主人私聊（完整权限）才能往库里加图
      if (level === 'full') tools.push(defineTool({
        name: 'qq_add_sticker',
        description: '把一张图片收进表情库并收藏到 QQ。source 是本地图片路径或图片网址；name 是不超过 12 个字的备注。',
        properties: { source: str('本地路径或 http(s) 地址'), name: str('备注（≤12 字）'), tags: { type: 'array', items: { type: 'string' }, description: '标签，如 开心/委屈' } },
        required: ['source'],
        execute: async ({ source, name, tags }) => {
          let buf
          try {
            buf = await fetchImage(String(source), { maxBytes: MAX_STICKER_BYTES })
          } catch (error) {
            return { ok: false, message: '这张图取不下来：' + error.message }
          }
          const r = await store.addFromBuffer(buf, { name: name || '', tags: Array.isArray(tags) ? tags.slice(0, 3) : [], from: 'tool' })
          return r.ok ? { ok: true, message: r.existed ? '库里已经有这张了' : `收好了「${r.item.name || '未命名'}」` } : { ok: false, message: r.reason }
        },
      }))
      return tools
    })

    // 面板与手机 App 共用同一份取数逻辑，避免两处口径不一致。
    const stickerPage = (req) => {
      const q = http.query(req)
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(q.limit) || 40)))
      const offset = Math.max(0, Math.trunc(Number(q.offset) || 0))
      const lib = store.library()
      const rev = libraryRev(lib)
      const all = lib.items.slice().reverse()
      // 每条都带上库级 rev：App 写回时原样带回，服务端据此判断有没有被面板改过。
      const items = all.slice(offset, offset + limit).map((it) => ({ ...it, rev }))
      return { ok: true, items, total: all.length, hasMore: offset + limit < all.length, rev }
    }
    const stickerType = (it) => {
      const ext = it.file.split('.').pop()
      return ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
    }
    const etagMatches = (header, etag) => String(header || '').split(',').some((part) => {
      const tag = part.trim().replace(/^W\//, '')
      return tag === '*' || tag === etag
    })
    const stickerImage = (req, res, cache = false) => {
      const it = store.library().items.find((i) => i.md5 === http.query(req).md5)
      if (!it || !existsSync(stickerPath(it))) return http.send(res, 404, '')
      const type = stickerType(it)
      if (!cache) return http.send(res, 200, readFileSync(stickerPath(it)), type)
      // URL 里带 md5，内容永不变：给足一年 + immutable，客户端和中间层都不会再整批重下。
      const etag = `"${it.md5}"`
      res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
      res.setHeader?.('etag', etag)
      if (etagMatches(req.headers?.['if-none-match'], etag)) {
        res.statusCode = 304
        res.end?.()
        return
      }
      res.statusCode = 200
      res.setHeader?.('content-type', type)
      res.end?.(readFileSync(stickerPath(it)))
    }
    api.route('/stickers', async (req) => stickerPage(req))
    api.route('/sticker/image', async (req, res) => stickerImage(req, res))

    // 手机 App 远端只读：access:'open' 的语义是「模块自己验凭据」，宿主不再按本机闸拦。
    // 只新增，不改旧面板路由——面板同源调用不带 Bearer，旧路由继续只许本机。
    const appAuthed = (req) => api.core.bridge?.authorized?.(req) === true
    const APP_401 = { ok: false, code: 401, message: '密钥不对（请求头 Authorization: Bearer 密钥）' }
    const APP_RATE = { ok: false, code: 429, message: '操作太频繁，请稍后再试' }
    const APP_UPLOAD_MAX_BYTES = 8 * 1024 * 1024
    // rev 缺失 = 不校验（兼容旧客户端）；传了就必须是数字，非法值按冲突处理。
    const revOf = (b) => (b && b.rev !== undefined && b.rev !== null && b.rev !== '' ? Number(b.rev) : undefined)
    const APP_CONFLICT = (r) => ({ ok: false, code: 409, message: '表情已被别处修改', item: r.item, conflicts: r.conflicts, rev: r.rev })

    // 写接口限流按 IP 滑窗：改名/删除 30 次/分，上传单独 5 次/分。
    const appHits = new Map()
    const appAllow = (bucket, req, max) => {
      const key = bucket + ':' + String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'local')
      const now = Date.now()
      const list = (appHits.get(key) || []).filter((t) => now - t < 60_000)
      if (list.length >= max) { appHits.set(key, list); return false }
      list.push(now)
      appHits.set(key, list)
      return true
    }

    // 缩略图转码只做一次：thumbs/ 命中后就是纯读文件；同一张并发请求也共用一次转码。
    let sharpPromise = null
    const getSharp = () => sharpPromise || (sharpPromise = findSharp())
    const thumbInflight = new Map()
    const loadThumb = async (it, w) => {
      const cached = thumbCachePath(it.md5, w)
      const sharp = await getSharp()
      const ffmpeg = sharp ? '' : findFfmpeg(api.config().bili?.ffmpegPath || '')
      const canWebp = Boolean(sharp) || (ffmpeg ? await ffmpegSupportsWebp(ffmpeg) : false)
      // 旧版本留下的 PNG 缓存：宿主现在能出 WebP 就重新生成一次，否则会永远命中旧 PNG。
      if (cached && !(cached.type === 'image/png' && canWebp)) {
        try { return { buf: readFileSync(cached.path), type: cached.type } } catch (error) {}
      }
      const key = `${it.md5}-${w}`
      if (thumbInflight.has(key)) return thumbInflight.get(key)
      const job = (async () => {
        let src
        try { src = readFileSync(stickerPath(it)) } catch (error) { return null }
        const out = await buildStickerThumb(src, w, { sharp, ffmpeg, webp: canWebp })
        // 宿主既没有 sharp 也没有 ffmpeg：只能回退原图，且绝不能按缩略图 URL 缓存大原图。
        if (!out) {
          // 升级重生成失败时，旧的 PNG 还能用，别退成原图。
          if (cached) {
            try { return { buf: readFileSync(cached.path), type: cached.type } } catch (error) {}
          }
          return { buf: src, type: stickerType(it), fallback: true }
        }
        const file = thumbCacheFile(it.md5, w, out.ext)
        try {
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, out.buf)
          if (out.ext === 'webp' && cached?.type === 'image/png') unlinkSync(cached.path)
        } catch (error) { api.log.warn('缩略图落盘失败：', error.message) }
        return { buf: out.buf, type: out.type }
      })().finally(() => thumbInflight.delete(key))
      thumbInflight.set(key, job)
      return job
    }

    api.route('/open/app/stickers', async (req) => {
      if (!appAuthed(req)) return APP_401
      return stickerPage(req)
    }, { access: 'open' })
    api.route('/open/app/sticker/image', async (req, res) => {
      // 图片失败 App 只表现为图裂；这里用 HTTP 401 空体，与 JSON 的 {ok:false,code:401} 语义一致。
      if (!appAuthed(req)) return http.send(res, 401, '')
      return stickerImage(req, res, true)
    }, { access: 'open' })
    api.route('/open/app/sticker/thumb', async (req, res) => {
      if (!appAuthed(req)) return http.send(res, 401, '')
      const q = http.query(req)
      const md5 = String(q.md5 || '')
      const it = store.library().items.find((i) => i.md5 === md5)
      if (!it || !existsSync(stickerPath(it))) return http.send(res, 404, '')
      const w = THUMB_WIDTHS.includes(Number(q.w)) ? Number(q.w) : 160
      const etag = `"${md5}-${w}"`
      // 缩略图是 md5 + 宽度的确定产物，缓存文件被清了也能放心回 304。
      if (etagMatches(req.headers?.['if-none-match'], etag)) {
        res.statusCode = 304
        res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
        res.setHeader?.('etag', etag)
        res.end?.()
        return
      }
      const out = await loadThumb(it, w)
      if (!out) return http.send(res, 404, '')
      res.statusCode = 200
      res.setHeader?.('content-type', out.type)
      if (out.fallback) {
        res.setHeader?.('cache-control', 'no-store')
      } else {
        res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
        res.setHeader?.('etag', etag)
      }
      res.end?.(out.buf)
    }, { access: 'open' })

    // App 编辑接口：只挂在 /open/app/* 下，旧面板路由不改；Bearer 头不是浏览器自动带的，不需要 CSRF 例外。
    const appWrite = (path, handler, { upload = false } = {}) => api.route(path, async (req) => {
      if (!appAuthed(req)) return APP_401
      if (!appAllow(upload ? 'upload' : 'write', req, upload ? 5 : 30)) return APP_RATE
      return handler(req)
    }, { access: 'open' })

    appWrite('/open/app/sticker/rename', async (req) => {
      const b = await http.body(req)
      const md5 = String(b?.md5 || '').trim()
      if (!md5) return { ok: false, code: 400, message: '缺少 md5' }
      if (b.name !== undefined && typeof b.name !== 'string') return { ok: false, code: 400, message: 'name 要是字符串' }
      if (b.tags !== undefined && !Array.isArray(b.tags)) return { ok: false, code: 400, message: 'tags 要是数组' }
      if (b.name === undefined && b.tags === undefined) return { ok: false, code: 400, message: '要说改成什么' }
      const r = store.rename(md5, b.name, b.tags, { rev: revOf(b) })
      if (r.conflict) return APP_CONFLICT(r)
      if (!r.ok) return { ok: false, code: 404, message: '表情不存在' }
      api.log.info('手机端改名 %s → %s', md5.slice(0, 8), r.item.name || '')
      return { ok: true, item: r.item, rev: r.rev }
    })
    appWrite('/open/app/sticker/delete', async (req) => {
      const b = await http.body(req)
      const md5 = String(b?.md5 || '').trim()
      if (!md5) return { ok: false, code: 400, message: '缺少 md5' }
      // 默认只删本地库；只有 App 二次确认后才允许连机器人号 QQ 收藏一起删。
      const fromQQ = b.fromQQ === true
      const r = await store.remove(md5, { fromQQ, rev: revOf(b) })
      if (r.conflict) return APP_CONFLICT(r)
      if (r.ok) api.log.info('手机端删除表情 %s（QQ 收藏%s）', md5.slice(0, 8), fromQQ ? '一起删' : '保留')
      // 对不存在的 md5 也回 ok：客户端重试安全。
      return { ok: true, rev: r.rev }
    })
    appWrite('/open/app/sticker/delete-batch', async (req) => {
      const b = await http.body(req)
      const list = Array.isArray(b?.md5s) ? b.md5s.map((x) => String(x || '').trim()).filter(Boolean) : []
      if (!list.length) return { ok: false, code: 400, message: '没选表情' }
      const fromQQ = b.fromQQ === true
      const r = await store.removeMany(list, { fromQQ, rev: revOf(b) })
      if (r.conflict) return APP_CONFLICT(r)
      if (!r.ok) return { ok: true, removed: 0, message: r.message }
      api.log.info('手机端批量删除表情 %s 张（QQ 收藏%s）', r.removed, fromQQ ? '一起删' : '保留')
      return { ok: true, removed: r.removed, rev: r.rev }
    })
    appWrite('/open/app/sticker/upload', async (req) => {
      const b = await http.body(req)
      const buf = Buffer.from(String(b?.data || '').replace(/^data:[^,]+,/, ''), 'base64')
      if (!buf.length) return { ok: false, code: 400, message: '图片是空的' }
      // 手机上传同样是 JSON + base64（体积 ×1.33、整份在内存里），单独卡 8MB。
      if (buf.length > APP_UPLOAD_MAX_BYTES) {
        return { ok: false, code: 413, message: `图片太大：${formatBytes(buf.length)}，手机上传最多 ${formatBytes(APP_UPLOAD_MAX_BYTES)}` }
      }
      // 手机上传默认只落本地库、不写机器人号 QQ 收藏：删除默认 fromQQ:false，
      // 两者不对称会留下「App 里删了、QQ 收藏里还在」的不可见残留（第四轮交接）。
      // 显式传 toQQ:true 才同步收藏；面板手动上传仍走旧路由、默认 true。
      const toQQ = b.toQQ === true
      const r = await store.addFromBuffer(buf, {
        name: typeof b.name === 'string' ? b.name : '',
        tags: Array.isArray(b.tags) ? b.tags : [],
        from: 'panel',
        toQQ,
      })
      if (!r.ok) return { ok: false, code: 400, message: r.reason || '没存成' }
      api.log.info('手机端上传表情 %s%s', r.item.md5.slice(0, 8), r.existed ? '（已有）' : '')
      return { ok: true, existed: Boolean(r.existed), item: r.item, rev: r.rev, toQQ }
    }, { upload: true })
    api.route('/sticker/rename', async (req) => {
      const b = await http.body(req)
      return store.rename(b.md5, b.name, Array.isArray(b.tags) ? b.tags : undefined)
    })
    api.route('/sticker/delete', async (req) => {
      const b = await http.body(req)
      return store.remove(b.md5, { fromQQ: b.fromQQ !== false })
    })
    // 多选批量删除：面板上一次删几十张，不用一张张点、一张张确认
    api.route('/sticker/delete-batch', async (req) => {
      const b = await http.body(req)
      const list = Array.isArray(b.md5s) ? b.md5s : b.md5 ? [b.md5] : []
      return store.removeMany(list, { fromQQ: b.fromQQ !== false })
    })
    // 批量补名字 / 标签：POST 立刻返回，后台一张张看图起名，进度用下面的 status 查
    api.route('/sticker/caption-all', async (req) => {
      const b = await http.body(req)
      return store.captionLibrary({ all: b.all === true, limit: Number(b.limit) || 0 })
    })
    api.route('/sticker/caption-status', async () => ({ ok: true, ...store.captionStatus() }))
    api.route('/sticker/caption-stop', async () => ({ ok: true, ...store.captionCancel() }))
    api.route('/sticker/import-qq', async () => store.importFromQQ())
    api.rule(() => '- 主人让你存某个表情（「存一下」「导入这个表情」）时用 qq_save_sticker；让你把 QQ 收藏里的表情导进来时用 qq_import_qq_stickers。别人让你存，不用理。')
    api.route('/sticker/upload', async (req) => {
      const b = await http.body(req)
      const buf = Buffer.from(String(b.data || '').replace(/^data:[^,]+,/, ''), 'base64')
      if (!buf.length) return { ok: false, message: '图片是空的' }
      // 面板上传走 JSON + base64（体积 ×1.33 且整个在内存里），
      // 所以这里比 QQ 侧的 MAX_STICKER_BYTES 小：QQ 动图那点体积够用，别让浏览器把内存撑爆。
      if (buf.length > PANEL_UPLOAD_MAX_BYTES) return { ok: false, message: `图片太大：${formatBytes(buf.length)}，面板上传最多 ${formatBytes(PANEL_UPLOAD_MAX_BYTES)}` }
      return store.addFromBuffer(buf, { name: b.name || '', tags: b.tags || [], from: 'panel' })
    })

    // 导出的就是 store：模块停下 / 重载时宿主会调 store.dispose()，
    // 后台批量起名跟着停（不然旧实例会接着调模型、写库，和新实例互相覆盖）。
    return store
  },
}
