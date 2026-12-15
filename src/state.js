// Local state for the Zotero <-> DSH bridge.
//
// Everything this bundle persists lives under `<dsh home>/dsh-zotero-reader/`:
//
//   host.json    {port, base, version, at}   written on boot, removed on unload.
//                The Zotero plugin reads it to find THIS dsh instance without
//                scanning ports.
//   state.json   item bindings (itemKey -> sessionId), so reopening a paper
//                reopens its conversation.
//   workspace/   the cwd of every session the bridge creates.
//   shots/       screenshots taken inside the Zotero reader (the agent reads
//                them back through its normal file tools).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATE_VERSION = 1

export function dshHome() {
  return process.env.DSH_HOME ? String(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh')
}

export function dataDir() {
  return path.join(dshHome(), 'dsh-zotero-reader')
}

export function hostInfoPath() {
  return path.join(dataDir(), 'host.json')
}

export function logPath() {
  return path.join(dataDir(), 'bridge.log')
}

export function statePath() {
  return path.join(dataDir(), 'state.json')
}

export function workspaceDir() {
  return path.join(dataDir(), 'workspace')
}

export function shotsDir() {
  const dir = path.join(dataDir(), 'shots')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function ensureDataDir() {
  fs.mkdirSync(dataDir(), { recursive: true })
  return dataDir()
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  catch {
    return null
  }
}

/** Append one diagnostic line under `<dsh home>/dsh-zotero-reader/bridge.log`.
 *  dsh's own logger goes to the desktop app's stdout, which is hard to reach
 *  from the Zotero side, so failures are mirrored into the shared data dir. */
export function appendLog(message) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true })
    const line = `${new Date().toISOString()} ${message}\n`
    fs.appendFileSync(logPath(), line)
  }
  catch { /* diagnostics are best effort */ }
}

/** Announce this dsh instance for the Zotero plugin (port + version).
 *  Never throws: a missing announcement only costs a "not connected" banner. */
export function writeHostInfo(info, logger = console) {
  try {
    ensureDataDir()
    const file = hostInfoPath()
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ ...info, at: Date.now() }, null, 2))
    fs.renameSync(tmp, file)
    return true
  }
  catch (error) {
    const detail = `host.json write failed: ${error?.stack ?? error}`
    logger.warn?.(`dsh-zotero-reader: ${detail}`)
    appendLog(detail)
    return false
  }
}

/** Remove this instance's announcement. With `expect`, a file that belongs to
 *  another live dsh instance (different sidecar port) is left alone. */
export function removeHostInfo(expect) {
  try {
    if (expect && Number.isFinite(expect.sidecarPort)) {
      const current = readJson(hostInfoPath())
      const port = Number(current?.sidecar?.port)
      if (Number.isFinite(port) && port !== Number(expect.sidecarPort)) return
    }
    fs.unlinkSync(hostInfoPath())
  }
  catch { /* already gone */ }
}

/** Tiny persisted state (bindings). Writes are debounced; a lost write only
 * costs a fresh session on the next open. */
export function createState(logger = console) {
  const loaded = readJson(statePath())
  let state = {
    version: STATE_VERSION,
    bindings: loaded?.bindings && typeof loaded.bindings === 'object' ? loaded.bindings : {},
    prompts: loaded?.prompts && typeof loaded.prompts === 'object' ? loaded.prompts : {},
  }
  let timer = null

  const save = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      try {
        ensureDataDir()
        fs.writeFileSync(statePath(), JSON.stringify(state, null, 2))
      }
      catch (error) {
        logger.warn?.(`dsh-zotero-reader: state save failed: ${error?.message ?? error}`)
      }
    }, 200)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    /** Whole state snapshot (treat as read-only). */
    get() {
      return state
    },
    /** The session bound to a Zotero item key, if any. */
    binding(itemKey) {
      if (!itemKey) return null
      const row = state.bindings[String(itemKey)]
      return row && typeof row === 'object' ? { ...row } : null
    },
    /** Bind (or rebind) one item to a session. */
    bind(itemKey, row) {
      if (!itemKey) return
      const bindings = { ...state.bindings }
      bindings[String(itemKey)] = { ...row, at: Date.now() }
      // Keep the file small: 200 most recently used bindings is plenty.
      const keys = Object.keys(bindings)
      if (keys.length > 200) {
        keys
          .sort((a, b) => Number(bindings[a]?.at ?? 0) - Number(bindings[b]?.at ?? 0))
          .slice(200)
          .forEach((key) => { delete bindings[key] })
      }
      state = { ...state, bindings }
      save()
    },
    unbind(itemKey) {
      if (!itemKey || !(String(itemKey) in state.bindings)) return
      const bindings = { ...state.bindings }
      delete bindings[String(itemKey)]
      state = { ...state, bindings }
      save()
    },
    /** Has this conversation already received the full bibliographic header? */
    hasIntro(sessionId) {
      if (!sessionId) return false
      return Boolean(state.prompts?.[String(sessionId)]?.intro)
    },
    /** Remember that the next questions can use the compact header. */
    markIntro(sessionId) {
      if (!sessionId) return
      const prompts = { ...(state.prompts ?? {}) }
      prompts[String(sessionId)] = { intro: true, at: Date.now() }
      const keys = Object.keys(prompts)
      if (keys.length > 200) {
        keys
          .sort((a, b) => Number(prompts[a]?.at ?? 0) - Number(prompts[b]?.at ?? 0))
          .slice(200)
          .forEach((key) => { delete prompts[key] })
      }
      state = { ...state, prompts }
      save()
    },
  }
}
