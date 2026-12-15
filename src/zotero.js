// Client for the Zotero side plugin (`dsh-zotero-reader@local` in Zotero).
//
// The Zotero plugin owns a bridge token and rewrites it on every startup at
//   <zotero profile>/dsh-zotero-reader/bridge-token
// The Zotero local HTTP server (default 127.0.0.1:23119) then answers
//   POST /dsh-zotero-reader/<op>   with header x-dsh-zotero-token: <token>
// That direction (this bundle -> Zotero) powers the model-side zotero_* tools.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const TOKEN_HEADER = 'x-dsh-zotero-token'
const DEFAULT_PORT = 23119
const PORT_RANGE = Array.from({ length: 13 }, (_, index) => DEFAULT_PORT + index)
const PROBE_TIMEOUT_MS = 2500

export function zoteroProfilesDirs(env = process.env) {
  const dirs = []
  if (env.ZOTERO_PROFILES_DIR) dirs.push(env.ZOTERO_PROFILES_DIR)
  if (process.platform === 'win32' && env.APPDATA) {
    dirs.push(path.join(env.APPDATA, 'Zotero', 'Zotero', 'Profiles'))
  }
  if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'Zotero', 'Profiles'))
  }
  if (process.platform === 'linux') {
    dirs.push(path.join(os.homedir(), '.zotero', 'zotero'))
    dirs.push(path.join(os.homedir(), '.zotero', 'zotero', 'Profiles'))
  }
  const out = []
  for (const dir of dirs) {
    if (!dir || out.includes(dir)) continue
    try {
      fs.accessSync(dir)
      out.push(dir)
    }
    catch { /* not on this machine */ }
  }
  return out
}

export function readServerPort(profileDir) {
  try {
    const prefs = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8')
    const match = /user_pref\("extensions\.zotero\.httpServer\.port",\s*(\d+)\)/.exec(prefs)
    if (match) {
      const port = Number(match[1])
      if (Number.isInteger(port) && port > 0 && port < 65536) return port
    }
  }
  catch { /* default port */ }
  return DEFAULT_PORT
}

/** Every Zotero profile carrying our bridge token, newest first. */
export function findTargets(env = process.env) {
  const out = []
  for (const profilesDir of zoteroProfilesDirs(env)) {
    let entries = []
    try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }) }
    catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const profileDir = path.join(profilesDir, entry.name)
      const tokenFile = path.join(profileDir, 'dsh-zotero-reader', 'bridge-token')
      try {
        const token = fs.readFileSync(tokenFile, 'utf8').trim()
        if (!token) continue
        out.push({ profileDir, token, port: readServerPort(profileDir), at: fs.statSync(tokenFile).mtimeMs })
      }
      catch { /* no token: plugin not installed there */ }
    }
  }
  out.sort((a, b) => b.at - a.at)
  return out
}

export function describeUnreachable(state, port) {
  if (state === 'bad-token') {
    return `Zotero 正在运行（127.0.0.1:${port}），但桥接令牌已失效：请重启 Zotero（重启会重写令牌文件）后重试。`
  }
  if (state === 'no-plugin') {
    return `Zotero 正在运行（127.0.0.1:${port}），但没有装 dsh-zotero-reader 插件，或该插件未启用。`
  }
  return `连不上 Zotero（127.0.0.1:${port}）：Zotero 可能没运行，或它的本地 HTTP 服务器没开（Zotero 设置 → 高级 → 允许其他应用与 Zotero 通信）。`
}

/**
 * @param {object} options
 * @param {(name:string, fallback:any)=>any} options.setting reads a config value
 * @param {object} [options.logger]
 */
export function createZoteroClient({ setting = (_name, fallback) => fallback, logger = console } = {}) {
  let known = null
  let cache = { at: 0, snapshot: null }

  async function probe(port, token) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/dsh-zotero-reader/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
        body: '{}',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (response.status === 403) return { state: 'bad-token', port }
      if (response.ok) {
        const body = await response.json().catch(() => null)
        if (body?.ok === true) return { state: 'connected', port, token, info: body }
      }
      return { state: 'no-plugin', port }
    }
    catch {
      return { state: 'unreachable', port }
    }
  }

  async function discover() {
    const overrideBase = String(setting('zoteroBaseUrl', '')).trim()
    const overrideToken = String(setting('zoteroTokenPath', '')).trim()
    let targets = findTargets()
    if (overrideToken) {
      try {
        const token = fs.readFileSync(overrideToken, 'utf8').trim()
        if (token) {
          const port = overrideBase ? Number(new URL(overrideBase.replace(/\/?$/, '/')).port || DEFAULT_PORT) : DEFAULT_PORT
          targets = [{ profileDir: path.dirname(path.dirname(overrideToken)), token, port, at: Date.now() }, ...targets]
        }
      }
      catch { /* fall back to the scanned profiles */ }
    }
    if (targets.length === 0) {
      return { state: 'unreachable', port: DEFAULT_PORT, detail: describeUnreachable('unreachable', DEFAULT_PORT) }
    }
    for (const target of targets) {
      const ports = [target.port, ...PORT_RANGE.filter((port) => port !== target.port)]
      let best = null
      for (const port of ports) {
        const result = await probe(port, target.token)
        if (result.state === 'connected') {
          known = { port, token: target.token }
          return {
            state: 'connected',
            connected: true,
            port,
            pluginVersion: String(result.info?.version ?? ''),
            zoteroVersion: String(result.info?.zotero ?? result.info?.zoteroVersion ?? ''),
            detail: `已连接 Zotero（127.0.0.1:${port}${result.info?.zotero ? ` · Zotero ${result.info.zotero}` : ''}）`,
          }
        }
        if (result.state === 'bad-token') { best = result; break }
        if (!best && result.state === 'no-plugin') best = result
      }
      if (best?.state === 'bad-token') {
        known = null
        return { state: 'bad-token', connected: false, port: best.port, detail: describeUnreachable('bad-token', best.port) }
      }
      if (best?.state === 'no-plugin') {
        return { state: 'no-plugin', connected: false, port: best.port, detail: describeUnreachable('no-plugin', best.port) }
      }
    }
    return { state: 'unreachable', connected: false, port: DEFAULT_PORT, detail: describeUnreachable('unreachable', DEFAULT_PORT) }
  }

  async function snapshot({ force = false } = {}) {
    if (!force && cache.snapshot && Date.now() - cache.at < 5000) return cache.snapshot
    let snap
    try {
      snap = await discover()
    }
    catch (error) {
      logger.warn?.(`dsh-zotero-reader: zotero discovery failed: ${error?.message ?? error}`)
      snap = { state: 'unreachable', connected: false, port: DEFAULT_PORT, detail: describeUnreachable('unreachable', DEFAULT_PORT) }
    }
    cache = { at: Date.now(), snapshot: snap }
    return snap
  }

  /** POST one op; re-discovers once when Zotero restarted under us. */
  async function request(op, payload = {}, { timeoutMs = 20000, prefix = '/dsh-zotero-reader' } = {}) {
    const attempt = async (target) => fetch(`http://127.0.0.1:${target.port}${prefix}/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: target.token },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    })

    let target = known
    if (!target) {
      const snap = await snapshot({ force: true })
      if (!snap.connected) throw Object.assign(new Error(snap.detail), { code: `zotero/${snap.state ?? 'unreachable'}` })
      target = known
    }

    let response
    try {
      response = await attempt(target)
    }
    catch (error) {
      const snap = await snapshot({ force: true })
      if (!snap.connected) throw Object.assign(new Error(snap.detail), { code: `zotero/${snap.state ?? 'unreachable'}` })
      try {
        response = await attempt(known)
      }
      catch (error2) {
        throw Object.assign(new Error(`请求 Zotero 失败（${op}）：${error2?.message ?? error2}`), { code: 'zotero/unreachable' })
      }
    }

    if (response.status === 403) {
      known = null
      const snap = await snapshot({ force: true })
      if (snap.connected) response = await attempt(known)
      else throw Object.assign(new Error(describeUnreachable('bad-token', target.port)), { code: 'zotero/bad-token' })
    }

    let body
    try {
      body = await response.json()
    }
    catch {
      throw Object.assign(new Error(`Zotero 返回了非 JSON（HTTP ${response.status}，${op}）`), { code: 'zotero/bad-response' })
    }
    if (body?.ok !== true) {
      throw Object.assign(new Error(String(body?.error?.message ?? `Zotero 操作 ${op} 失败（HTTP ${response.status}）`)), {
        code: String(body?.error?.code ?? 'zotero/error'),
      })
    }
    return body
  }

  return { snapshot, request, reset() { known = null; cache = { at: 0, snapshot: null } } }
}
