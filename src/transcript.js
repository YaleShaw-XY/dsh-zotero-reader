// Reading a DSH conversation transcript.
//
// Sessions live at `<DSH_HOME>/sessions/<workspace-slug>/<sessionId>/session.v4.jsonl.zstd`.
// The file is a sequence of independent zstd frames (one per append batch), so a
// single zstdDecompressSync over the whole file only returns the first frame.
// Split on the frame magic instead.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function dshHomeDir() {
  const configured = String(process.env.DSH_HOME ?? '').trim()
  if (configured) return configured
  const home = process.env.USERPROFILE || process.env.HOME || ''
  return path.join(home, '.dsh')
}

export function sessionsRoot() {
  return path.join(dshHomeDir(), 'sessions')
}

/** Locate `<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd` without knowing the workspace slug. */
export function findSessionFile(sessionId) {
  const root = sessionsRoot()
  let workspaces = []
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  }
  catch {
    return null
  }
  for (const workspace of workspaces) {
    const file = path.join(root, workspace.name, sessionId, 'session.v4.jsonl.zstd')
    try {
      if (fs.statSync(file).isFile()) return file
    }
    catch {
      // keep looking
    }
  }
  return null
}

/** Decompress every zstd frame of a session log into one string. */
export function readSessionText(file) {
  const buffer = fs.readFileSync(file)
  const chunks = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== FRAME_MAGIC[0] || index + 4 > buffer.length) continue
    if (buffer.compare(FRAME_MAGIC, 0, 4, index, index + 4) !== 0) continue
    if (index > start) {
      try {
        chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, index)).toString('utf8'))
      }
      catch {
        // a malformed frame should not abort the whole read
      }
    }
    start = index
  }
  if (start < buffer.length) {
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(start)).toString('utf8'))
    }
    catch {
      // ignore trailing junk
    }
  }
  return chunks.join('')
}

function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n\n').trim()
}

/** Last assistant text message in a conversation, or '' when there is none. */
export function lastAssistantText(sessionId) {
  const file = findSessionFile(sessionId)
  if (!file) return ''
  const text = readSessionText(file)
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line || !line.includes('"assistant/message"')) continue
    let record
    try {
      record = JSON.parse(line)
    }
    catch {
      continue
    }
    const message = record?.data?.message
    if (!message || message.role !== 'assistant') continue
    const answer = textOfMessage(message)
    if (answer) return answer
  }
  return ''
}

/** All assistant answers in order (used by tests / future UI). */
export function assistantAnswers(sessionId) {
  const file = findSessionFile(sessionId)
  if (!file) return []
  const out = []
  for (const line of readSessionText(file).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('"assistant/message"')) continue
    try {
      const record = JSON.parse(trimmed)
      const message = record?.data?.message
      if (message?.role !== 'assistant') continue
      const answer = textOfMessage(message)
      if (answer) out.push(answer)
    }
    catch {
      // skip malformed record
    }
  }
  return out
}
