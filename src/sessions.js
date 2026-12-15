// Session management for the Zotero reader bridge.
//
// One conversation per Zotero item, living in a dedicated workspace
// (`<dsh home>/dsh-zotero-reader/workspace`) so the sidebar never mixes paper
// talk with the user's other work. Every open/ask flow reuses the item's bound
// session when it is still alive.

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { workspaceDir } from './state.js'

export async function ensureWorkspace(ctx) {
  fs.mkdirSync(workspaceDir(), { recursive: true })
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new Error('dsh 的 workspace 服务不可用，无法创建 Zotero 会话')
  const known = await registry.resolveByPath(workspaceDir())
  if (known) return known.id
  const created = await registry.create(workspaceDir(), 'Zotero')
  return created.id
}

async function presetName(ctx) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) return undefined
  try {
    const list = await presets.list()
    return list.some((preset) => preset.id === 'standard' && preset.broken === undefined) ? 'standard' : undefined
  }
  catch {
    return undefined
  }
}

export async function isAlive(ctx, sessionId) {
  if (!sessionId) return false
  const controller = ctx.get('sessionController')
  if (!controller) return false
  try {
    const resolved = await controller.resolveAgent(String(sessionId))
    return Boolean(resolved) && !('error' in resolved)
  }
  catch {
    return false
  }
}

/**
 * Whether a session is archived (hidden from the workspace list).
 *
 * An archived session still *resolves*, but DSH's ArchivedSessionGate rejects
 * every step of it: a prompt queued there starts a turn that immediately ends
 * with reason `blocked`, so the sidebar looks dead. That is why a binding must
 * be dropped as soon as its session is archived.
 */
export function isArchived(ctx, sessionId) {
  if (!sessionId) return false
  try {
    const archived = ctx.get('workspaceRegistry')?.archivedSessionIds
    if (archived === undefined) return false
    return Array.from(archived).includes(String(sessionId))
  }
  catch {
    return false
  }
}

/** A session is reusable only when it resolves AND is not archived. */
export async function isReusable(ctx, sessionId) {
  if (!sessionId) return false
  if (isArchived(ctx, sessionId)) return false
  return await isAlive(ctx, sessionId)
}

export async function createSession(ctx, { title } = {}) {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('dsh 的会话服务不可用')
  const workspaceId = await ensureWorkspace(ctx)
  const preset = await presetName(ctx)
  const { sessionId } = await controller.create({
    workspaceId,
    ...(preset === undefined ? {} : { agentPreset: preset }),
  })
  if (title) {
    try {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && !('error' in resolved)) {
        await ctx.get('sessionTitle')?.rename(resolved.agent.session, String(title).slice(0, 180))
      }
    }
    catch { /* cosmetic */ }
  }
  return String(sessionId)
}

export async function renameSession(ctx, sessionId, title) {
  const controller = ctx.get('sessionController')
  if (!controller || !sessionId) return false
  try {
    const resolved = await controller.resolveAgent(String(sessionId))
    if (!resolved || ('error' in resolved)) return false
    await ctx.get('sessionTitle')?.rename(resolved.agent.session, String(title).slice(0, 180))
    return true
  }
  catch {
    return false
  }
}

/** Queue a user message into a session (a normal turn, agent answers). */
export async function sendPrompt(ctx, sessionId, text) {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('dsh 的会话服务不可用')
  await controller.prompt({
    requestId: randomUUID(),
    sessionId: String(sessionId),
    mode: 'queue',
    content: [{ type: 'text', text: String(text) }],
  }, AbortSignal.timeout(30_000))
}

/**
 * Ask the token authentication host for an authenticated copy of the base URL.
 * The launch token never reaches disk, so `webserver/entry-url` is the only
 * supported way to learn it: listeners answer with a URL that carries it.
 * @param ctx - the plugin context (needs `emit`).
 * @param webServer - the webserver service instance, used as the event scope.
 * @param base - the clean GUI base URL to authenticate.
 * @returns the authenticated URL, or undefined when nobody offered one.
 */
function entryUrl(ctx, webServer, base) {
  try {
    if (!webServer || typeof ctx.emit !== 'function') return undefined
    const root = new URL(base)
    const pick = (entries) => {
      for (const entry of entries) {
        try {
          const url = new URL(String(entry?.url ?? ''))
          if (url.origin !== root.origin || url.pathname !== root.pathname) continue
          if (url.searchParams.getAll('token').length !== 1) continue
          if (!url.searchParams.get('token')) continue
          return url.href
        }
        catch { /* not a URL we can use */ }
      }
      return undefined
    }
    const scoped = []
    ctx.emit(webServer, 'webserver/entry-url', base, scoped)
    const first = pick(scoped)
    if (first) return first
    if (scoped.length === 0) {
      // Nothing matched the service-scoped dispatch; ask the whole host instead.
      const whole = []
      ctx.emit('webserver/entry-url', base, whole)
      return pick(whole)
    }
  }
  catch { /* URL building must never break on this lookup */ }
  return undefined
}

/** The authenticated GUI URL (launch token included when the host exposes it). */
export function guiBaseUrl(ctx) {
  const webServer = ctx.get('webServer')
  const connection = ctx.get('connection')
  // webServer.protocol is a URL scheme WITH its colon ("http:").
  const proto = String(webServer?.protocol ?? 'http:').replace(/:+$/, '')
  const port = webServer?.port
  const base = port ? `${proto}://127.0.0.1:${port}` : (process.env.DSH_WEB_BASE ?? 'http://127.0.0.1:48010')
  if (connection && typeof connection.authenticatedUrl === 'function') {
    try {
      const url = String(connection.authenticatedUrl(base))
      if (/^https?:\/\//.test(url)) return url
    }
    catch { /* fall through to the bare URL */ }
  }
  return (webServer?.port ? entryUrl(ctx, webServer, base) : undefined) ?? base
}

/** GUI URL that opens one session (`#session=<id>` is handled by client.js). */
export function sessionUrl(ctx, sessionId) {
  const base = guiBaseUrl(ctx).replace(/#.*$/, '')
  return sessionId ? `${base}#session=${encodeURIComponent(String(sessionId))}` : base
}

/**
 * Find-or-create the session bound to an item and keep the binding current.
 * @returns {Promise<{sessionId:string, created:boolean, binding:object}>}
 */
export async function ensureBoundSession(ctx, state, { itemKey, attachmentKey, title }) {
  const key = String(itemKey ?? attachmentKey ?? '')
  if (!key) throw new Error('缺少条目标识（itemKey）')
  const existing = state.binding(key)
  if (existing?.sessionId && await isReusable(ctx, existing.sessionId)) {
    state.bind(key, { ...existing, attachmentKey: attachmentKey ?? existing.attachmentKey, title: title ?? existing.title })
    return { sessionId: existing.sessionId, created: false, binding: state.binding(key) }
  }
  // The bound session is gone or archived (archived sessions swallow prompts
  // and end the turn as `blocked`), so start a fresh conversation.
  const archivedOld = existing?.sessionId && isArchived(ctx, existing.sessionId)
  if (existing) state.unbind(key)
  const cleanTitle = String(title ?? '').trim()
  const sessionId = await createSession(ctx, { title: cleanTitle ? `📄 ${cleanTitle}` : '📄 Zotero 文献会话' })
  state.bind(key, { sessionId, attachmentKey: attachmentKey ?? null, title: cleanTitle })
  return { sessionId, created: true, archivedOld: Boolean(archivedOld), binding: state.binding(key) }
}
