// Browser half of dsh-zotero-reader.
//
// The dsh UI runs inside a REMOTE (out-of-process) Zotero <browser>, so the
// Zotero plugin cannot touch page globals. Control flows through same-origin
// channels instead:
//
//   * navigation: the Zotero pane loads `<url>#session=<id>`; this plugin
//     watches the hash (initial load + hashchange) and drives the native
//     uiWorkspace.openSession() — a hash-only change does not reload the SPA.
//   * messages: when the pane is already loaded it posts
//     `{ source: 'dsh-zotero-reader', type: 'open-session', sessionId }`.
//
// Loaded as a classic script via window.__ModuleLoader__ (the harness client
// module system); platform services are injected by the shell.

window.__ModuleLoader__.load({
  id: 'dsh-zotero-reader',
  factory: (require) => {
    const module = { exports: {} }

    module.exports.name = 'dsh-zotero-reader'
    module.exports.inject = []

    module.exports.apply = function apply(ctx) {
      let openNativeSession

      ctx.effect(() => ctx.inject(['uiWorkspace'], (scoped) => {
        openNativeSession = (sessionId) => scoped.uiWorkspace.openSession(sessionId)
        return () => { openNativeSession = undefined }
      }), 'dsh-zotero-reader: uiWorkspace bridge')

      const openSession = (sessionId) => {
        if (!sessionId || !openNativeSession) return false
        try {
          openNativeSession(String(sessionId))
          window.__dshZoteroReaderLastSession = String(sessionId)
          try { document.title = `DSHZR · open · ${sessionId}` } catch (e) { /* ignore */ }
          return true
        }
        catch (error) {
          console.warn('[dsh-zotero-reader] openSession failed', error)
          try { document.title = `DSHZR · failed · ${String(error?.message || error).slice(0, 60)}` } catch (e) { /* ignore */ }
          return false
        }
      }

      const sessionFromHash = () => {
        const hash = window.location.hash || ''
        return /(?:^|[#&])session=([A-Za-z0-9_-]+)/.exec(hash)?.[1] ?? null
      }

      const openFromHash = () => {
        const sessionId = sessionFromHash()
        if (sessionId) openSession(sessionId)
      }

      window.addEventListener('hashchange', openFromHash)
      window.addEventListener('message', (event) => {
        const data = event.data
        if (!data || data.source !== 'dsh-zotero-reader') return
        if (data.type === 'open-session') openSession(data.sessionId)
      })
      ctx.effect(() => () => { /* listeners live with the page */ }, 'dsh-zotero-reader: listeners')

      // The SPA may mount its workspace UI long after this script runs, so keep
      // retrying the pending hash target until an openSession actually lands.
      const timer = setInterval(() => {
        const sessionId = sessionFromHash()
        if (!sessionId) {
          if (!window.__dshZoteroReaderLastSession) {
            try { document.title = 'DSHZR · idle' } catch (e) { /* ignore */ }
          }
          return
        }
        if (window.__dshZoteroReaderLastSession === sessionId) return
        if (!openNativeSession) {
          try { document.title = `DSHZR · waiting-workspace · ${sessionId}` } catch (e) { /* ignore */ }
        }
        openFromHash()
      }, 1000)
      ctx.effect(() => () => clearInterval(timer), 'dsh-zotero-reader: hash retry')

      try { document.title = 'DSHZR · ready' } catch (e) { /* ignore */ }

      window.__dshZoteroReader = {
        openSession,
        currentSession: () => sessionFromHash(),
      }
      console.info('[dsh-zotero-reader] client bridge ready')
    }

    return Object.defineProperty({ ...module.exports }, Symbol.toStringTag, { value: 'Module' })
  },
})
