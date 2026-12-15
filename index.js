// dsh-zotero-reader — host half.
//
//   1. model-side zotero_* tools (read context/text, open the reader, write
//      markdown notes) -> talk to the Zotero plugin on 127.0.0.1:23119;
//   2. a loopback sidecar the Zotero plugin pushes questions into, and from
//      which it learns the authenticated dsh GUI URL to embed;
//   3. system-prompt guidance so the agent knows the Zotero tools exist.
//
// The browser half (client.js) turns `#session=<id>` / postMessage into a real
// uiWorkspace.openSession() call inside dsh's own web app.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { appendLog, createState, hostInfoPath, removeHostInfo, shotsDir, writeHostInfo } from './src/state.js'
import { createZoteroClient } from './src/zotero.js'
import { ensureBoundSession, guiBaseUrl, isArchived, isReusable, sessionUrl, sendPrompt } from './src/sessions.js'
import { buildQuestionMessage } from './src/message.js'
import { startSidecar } from './src/sidecar.js'
import { lastAssistantText } from './src/transcript.js'
import { createTools } from './src/tools.js'
import { GUIDANCE } from './src/guidance.js'

export const name = 'dsh-zotero-reader'

function packageVersion() {
  try {
    const file = fileURLToPath(new URL('./package.json', import.meta.url))
    return String(JSON.parse(fs.readFileSync(file, 'utf8')).version ?? '0.0.0')
  }
  catch {
    return '0.0.0'
  }
}

export const Config = Schema.object({
  zoteroBaseUrl: Schema.string().default('').volatile(),
  zoteroTokenPath: Schema.string().default('').volatile(),
  guiUrl: Schema.string().default('').volatile(),
  writeEnabled: Schema.boolean().default(true).volatile(),
  // How much Zotero context rides along with every question.
  promptMeta: Schema.union(['once', 'always', 'off']).default('once').volatile(),
  promptPageText: Schema.union(['auto', 'always', 'off']).default('auto').volatile(),
  promptContextChars: Schema.number().default(160).volatile(),
})

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const version = packageVersion()
  const read = (key, fallback) => {
    try {
      const value = config?.[key]?.get?.()
      return value === undefined || value === null || value === '' ? fallback : value
    }
    catch {
      return fallback
    }
  }
  const settings = {
    zoteroBaseUrl: () => String(read('zoteroBaseUrl', '')),
    zoteroTokenPath: () => String(read('zoteroTokenPath', '')),
    guiUrl: () => String(read('guiUrl', '')),
    writeEnabled: () => read('writeEnabled', true) !== false,
    promptMeta: () => String(read('promptMeta', 'once')),
    promptPageText: () => String(read('promptPageText', 'auto')),
    promptContextChars: () => Number(read('promptContextChars', 160)) || 160,
  }

  const zoteroClient = createZoteroClient({ setting: (key, fallback) => settings[key]?.() ?? fallback, logger })
  const state = createState(logger)

  let sidecar = null
  let published = false

  const guiUrl = () => {
    const manual = settings.guiUrl()
    if (manual) return manual
    // guiBaseUrl() asks the host for an authenticated copy of the URL, so the
    // published host.json carries the launch token the Zotero pane needs.
    return guiBaseUrl(ctx)
  }

  const publishHostInfo = () => {
    if (!sidecar) return
    let gui = null
    try {
      const url = guiUrl()
      const parsed = new URL(url)
      gui = { url, port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)), authenticated: parsed.search.length > 1 }
    }
    catch (error) {
      const detail = `host.json gui url unresolved (${error?.message ?? error}); publishing sidecar only`
      logger.warn?.(`dsh-zotero-reader: ${detail}`)
      appendLog(detail)
    }
    published = writeHostInfo({
      version,
      pid: process.pid,
      gui,
      sidecar: { url: sidecar.url, port: sidecar.port, token: sidecar.token },
    }, logger)
  }

  const ensureSession = (payload) => ensureBoundSession(ctx, state, {
    itemKey: String(payload.itemKey ?? '').toUpperCase(),
    attachmentKey: payload.attachmentKey ? String(payload.attachmentKey).toUpperCase() : undefined,
    title: payload.title ? String(payload.title) : undefined,
  })

  const handlers = {
    /** Field diagnostics: what this plugin instance can actually see. */
    async debug() {
      const webServer = ctx.get?.('webServer') ?? ctx.webServer
      const connection = ctx.get?.('connection') ?? ctx.connection
      const attempt = (fn) => {
        try { return { ok: true, value: fn() } }
        catch (error) { return { ok: false, error: String(error?.message ?? error) } }
      }
      const scheme = String(webServer?.protocol ?? 'http:').replace(/:+$/, '')
      const base = webServer?.port ? `${scheme}://127.0.0.1:${webServer.port}` : null
      return {
        version,
        pid: process.pid,
        guiUrl: attempt(() => guiUrl()),
        hostInfo: attempt(() => hostInfoPath()),
        webServer: webServer ? { port: webServer.port, protocol: webServer.protocol } : null,
        connection: connection
          ? {
              authenticatedUrl: typeof connection.authenticatedUrl === 'function'
                ? attempt(() => String(connection.authenticatedUrl(base ?? 'http://127.0.0.1:48010')))
                : 'missing',
              keys: Object.keys(connection).slice(0, 30),
            }
          : null,
        toolsRegistered: registered,
        toolProblems: toolProblems.slice(0, 10),
        env: {
          DSH_HOME: process.env.DSH_HOME ?? null,
          DSH_WEB_BASE: process.env.DSH_WEB_BASE ?? null,
          DSH_PROFILE: process.env.DSH_PROFILE ?? null,
        },
      }
    },
    async state() {
      const zotero = await zoteroClient.snapshot({ force: true }).catch((error) => ({
        connected: false,
        detail: String(error?.message ?? error),
      }))
      return {
        version,
        name: 'dsh-zotero-reader',
        gui: { url: guiUrl() },
        zotero,
      }
    },
    async session(payload) {
      const itemKey = String(payload.itemKey ?? '').toUpperCase()
      const binding = itemKey ? state.binding(itemKey) : null
      if (!binding) return { sessionId: null }
      return {
        sessionId: binding.sessionId,
        alive: await isReusable(ctx, binding.sessionId),
        archived: isArchived(ctx, binding.sessionId),
        url: sessionUrl(ctx, binding.sessionId),
      }
    },
    async open(payload) {
      const itemKey = String(payload.itemKey ?? '').toUpperCase()
      if (payload.fresh && itemKey) {
        // Recovery path: the bound conversation is gone or corrupt, start over.
        state.unbind(itemKey)
        logger.info?.(`dsh-zotero-reader: dropped stale binding for ${itemKey}`)
      }
      const session = await ensureSession(payload)
      return {
        sessionId: session.sessionId,
        created: session.created,
        archivedOld: session.archivedOld === true,
        url: sessionUrl(ctx, session.sessionId),
      }
    },
    async ask(payload) {
      const question = String(payload.question ?? '').trim()
      const session = await ensureSession(payload)
      const images = Array.isArray(payload.images) ? payload.images.map(String) : []
      // Screenshots travel as data URLs; store them so the agent can `read` them.
      if (payload.screenshot?.dataUrl) {
        try {
          const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/s.exec(String(payload.screenshot.dataUrl))
          if (match) {
            const extension = match[1] === 'jpeg' ? 'jpg' : match[1]
            const name = String(payload.screenshot.name ?? '').replace(/[^\w.-]+/g, '-') || `zotero-shot-${Date.now()}.${extension}`
            const target = path.join(shotsDir(), name.endsWith(`.${extension}`) ? name : `${name}.${extension}`)
            fs.writeFileSync(target, Buffer.from(match[2], 'base64'))
            images.push(target)
          }
        }
        catch (error) {
          logger.warn?.(`dsh-zotero-reader: screenshot save failed: ${error?.message ?? error}`)
        }
      }
      let item = payload.item ?? null
      let readerData = payload.reader ?? null
      // Headless callers (tools, curl) send no context; ask Zotero for it so the
      // prompt still carries title / page / selection.
      if (!item) {
        try {
          const live = await zoteroClient.request('context', { itemKey: payload.itemKey ?? '' }, { timeoutMs: 20000 })
          item = live?.item ?? null
          readerData = readerData ?? live?.reader ?? null
        }
        catch (error) {
          logger.warn?.(`dsh-zotero-reader: context lookup failed: ${error?.message ?? error}`)
        }
      }
      const firstInSession = !state.hasIntro(session.sessionId)
      const text = buildQuestionMessage({
        item,
        attachmentKey: payload.attachmentKey ?? null,
        reader: readerData,
        question,
        images,
        kind: String(payload.kind ?? 'selection'),
        options: {
          meta: settings.promptMeta(),
          pageText: settings.promptPageText(),
          contextChars: settings.promptContextChars(),
          firstInSession,
        },
      })
      if (payload.dryRun) return { sessionId: session.sessionId, message: text, images, dryRun: true, firstInSession }
      let target = session
      try {
        await sendPrompt(ctx, target.sessionId, text)
      }
      catch (error) {
        const message = String(error?.message ?? error)
        if (!/unknown session|sessions\.retain/.test(message)) throw error
        // The bound conversation vanished (or is corrupt): rebind to a new one.
        logger.warn?.(`dsh-zotero-reader: prompt on ${target.sessionId} failed (${message}); creating a fresh session`)
        const itemKey = String(payload.itemKey ?? '').toUpperCase()
        if (itemKey) state.unbind(itemKey)
        target = await ensureSession(payload)
        await sendPrompt(ctx, target.sessionId, text)
      }
      state.markIntro(target.sessionId)
      return {
        sessionId: target.sessionId,
        created: target.created,
        archivedOld: target.archivedOld === true,
        url: sessionUrl(ctx, target.sessionId),
        chars: text.length,
        images,
      }
    },
    /** Last assistant reply in a bound conversation, as markdown. */
    async 'last-answer'(payload) {
      let sessionId = String(payload.sessionId ?? '').trim()
      if (!sessionId) {
        const itemKey = String(payload.itemKey ?? '').toUpperCase()
        sessionId = itemKey ? state.binding(itemKey)?.sessionId ?? '' : ''
      }
      if (!sessionId) throw new Error('没有会话：请先在侧栏提问，或传入 itemKey')
      const text = lastAssistantText(sessionId)
      if (!text) throw new Error('这段对话里还没有回答')
      return { sessionId, markdown: text, chars: text.length }
    },
  }

  startSidecar({ handlers, logger }).then((server) => {
    sidecar = server
    publishHostInfo()
    const timer = setInterval(publishHostInfo, 30_000)
    if (typeof timer.unref === 'function') timer.unref()
    ctx.effect(() => () => {
      clearInterval(timer)
      if (published) removeHostInfo({ sidecarPort: server.port })
      server.close().catch(() => {})
    }, 'dsh-zotero-reader: sidecar')
  }).catch((error) => {
    logger.error?.(`dsh-zotero-reader: sidecar failed to start: ${error?.stack ?? error}`)
  })

  // The GUI URL depends on webServer + connection, so republish once both exist.
  ctx.inject(['webServer'], (scoped) => {
    publishHostInfo()
    scoped.effect(() => () => { if (sidecar && published) removeHostInfo({ sidecarPort: sidecar.port }) }, 'dsh-zotero-reader: host info cleanup')
  })
  ctx.inject(['connection'], () => {
    publishHostInfo()
  })

  // --- model-side tools --------------------------------------------------------
  const definitions = () => createTools({ zoteroClient, settings, version })
  const toolProblems = []
  let registered = false
  const register = (tools) => {
    if (registered || typeof tools?.register !== 'function') return
    registered = true
    const disposers = []
    for (const definition of definitions()) {
      try {
        disposers.push(tools.register(definition))
      }
      catch (error) {
        const message = String(error?.message ?? error)
        toolProblems.push(`${definition?.name}: ${message}`)
        logger.warn?.(`dsh-zotero-reader: tool ${definition?.name} registration failed: ${message}`)
      }
    }
    logger.info?.(`dsh-zotero-reader ${version}: ${disposers.length} zotero_* tools registered`)
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* already gone */ }
      }
    }, 'dsh-zotero-reader: agent tools')
  }
  const toolsService = ctx.get?.('tools')
  if (toolsService) register(toolsService)
  if (!registered) ctx.inject(['tools'], (scoped) => register(scoped.tools))

  // --- guidance ----------------------------------------------------------------
  const addGuidance = (systemPrompt) => {
    if (typeof systemPrompt?.section !== 'function') return
    const dispose = systemPrompt.section({
      name: 'dsh-zotero-reader:guidance',
      order: 4800,
      text: () => GUIDANCE,
    })
    ctx.effect(() => dispose, 'dsh-zotero-reader: guidance section')
  }
  const systemPrompt = ctx.get?.('systemPrompt')
  if (typeof systemPrompt?.section === 'function') addGuidance(systemPrompt)
  else ctx.inject(['systemPrompt'], (scoped) => addGuidance(scoped.systemPrompt))

  logger.info?.(`dsh-zotero-reader ${version} loaded`)
}
