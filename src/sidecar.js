// Local side channel between dsh (this process) and the Zotero plugin.
//
// dsh's own web server sits behind its bearer/cookie fence, so the Zotero
// plugin cannot call it directly. This server is a separate loopback-only
// HTTP listener owned by the plugin: both sides share a random token written
// to host.json, and the Zotero side uses it to bind sessions and to push
// questions into the bound session.

import crypto from 'node:crypto'
import http from 'node:http'

const MAX_BODY = 4 * 1024 * 1024

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) return resolve({})
      try {
        resolve(JSON.parse(text))
      }
      catch (error) {
        reject(new Error(`invalid JSON body: ${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

/**
 * @param {object} options
 * @param {Record<string, (payload: object) => Promise<object>>} options.handlers
 * @param {object} options.logger
 */
export async function startSidecar({ handlers, logger }) {
  const token = crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type, x-dsh-zotero-reader-token',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
        })
        return res.end()
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname.replace(/\/+$/, '') || '/'
      if (path === '/ping') {
        return json(res, 200, { ok: true, name: 'dsh-zotero-reader-sidecar' })
      }
      if (req.headers['x-dsh-zotero-reader-token'] !== token) {
        return json(res, 403, { ok: false, error: { code: 'bad-token', message: 'sidecar token mismatch' } })
      }
      const handler = handlers[path.slice(1)]
      if (typeof handler !== 'function') {
        return json(res, 404, { ok: false, error: { code: 'no-such-op', message: `unknown operation ${path}` } })
      }
      const payload = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req)
      const result = await handler(payload ?? {})
      return json(res, 200, { ok: true, ...result })
    }
    catch (error) {
      logger.warn?.(`dsh-zotero-reader: sidecar error: ${error?.stack ?? error}`)
      try { json(res, 500, { ok: false, error: { code: 'sidecar-failed', message: String(error?.message ?? error) } }) }
      catch { /* response already sent */ }
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  logger.info?.(`dsh-zotero-reader: sidecar listening on 127.0.0.1:${port}`)
  return {
    port,
    token,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
