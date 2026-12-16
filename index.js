/**
 * dsh-tailscale-serve
 *
 * Publishes this DSH Web GUI on the tailnet over HTTPS using only the
 * `tailscale` CLI:
 *
 *   browser --HTTPS--> tailscaled (TLS termination, tailnet-only)
 *           --HTTP--> 127.0.0.1:<bridge>  (this plugin, ephemeral port)
 *           --HTTP--> 127.0.0.1:<dsh port> (ctx.webServer)
 *
 * The bridge makes the request look like a loopback request to DSH (Host and
 * Origin rewritten, a loopback-audience session cookie minted through the
 * tokenized entry URL announced on `webserver/entry-url`), so the DSH
 * Host/Origin fence and cookie
 * checks pass without adding tokens or passwords to the URL.
 *
 * The same plugin ships a Settings page (client.js) that renders an interactive
 * status view; the host half serves its snapshot at
 * `GET/POST /api/tailscale-serve/status` behind `connection.admit`, so
 * the page needs no extra credentials and the route cannot be driven from a
 * foreign origin.
 *
 * Scope of mutations, by design:
 *  - exactly one foreground `tailscale serve --https=<port>` child, started only
 *    after confirming the authority has no existing handler, and stopped
 *    (which removes its config) when the plugin unloads;
 *  - no `tailscale set`, `up`, `down`, `cert`, `serve --bg`, `serve reset`,
 *    or `serve clear`, no sudo, no edits to tailscale preferences.
 */
import { readFileSync } from 'node:fs'
import { preferences, validPort } from './lib/preferences.js'
import { createMinter } from './lib/auth.js'
import { createProxy } from './lib/proxy.js'
import { createStatusReport } from './lib/status.js'
import { findServeConflict, publicOriginFor, readServeStatus, readTailscaleState } from './lib/tailscale.js'
import { startServe } from './lib/serve.js'

export const name = 'dsh-tailscale-serve'
export const inject = ['webServer', 'connection', 'connection.authentication', 'profileContext']

const DEFAULTS = Object.freeze({
  httpsPort: 443,
  tailscaleBin: 'tailscale',
  retryMs: 20000,
})

/** GET/HEAD return status. POST accepts a single action in a custom header. */
const STATUS_PATH = '/api/tailscale-serve/status'

const VERSION = (() => {
  try {
    const text = readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    const version = JSON.parse(text)?.version
    return typeof version === 'string' ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const httpsPort =
    validPort(raw.httpsPort) ? raw.httpsPort : DEFAULTS.httpsPort
  const tailscaleBin =
    typeof raw.tailscaleBin === 'string' && raw.tailscaleBin.trim() !== ''
      ? raw.tailscaleBin.trim()
      : DEFAULTS.tailscaleBin
  const retryMs =
    typeof raw.retryMs === 'number' && Number.isFinite(raw.retryMs) && raw.retryMs >= 5000
      ? Math.min(raw.retryMs, 300000)
      : DEFAULTS.retryMs
  return { httpsPort, tailscaleBin, retryMs }
}

export function apply(ctx, config) {
  const options = normalizeConfig(config)
  const logger = ctx.logger ?? console
  const origin = ctx.webServer.getOrigin()

  // DSH 0.3 no longer exposes connection.authenticatedUrl(). The Host still
  // announces the launch-token URL through the entry-url event after plugins
  // settle, so capture it here and keep the loopback authority from `origin`.
  let announcedEntryUrl = ''
  const authConnection = {
    authenticatedUrl(baseUrl) {
      // A profile reload can install this plugin after the one-time announcement.
      if (announcedEntryUrl === '' && ctx.emit) {
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
        announcedEntryUrl = entries.find((item) => typeof item?.url === 'string')?.url ?? ''
      }
      if (announcedEntryUrl === '') return baseUrl
      const target = new URL(baseUrl)
      target.search = new URL(announcedEntryUrl).search
      return target.href
    },
  }
  const store = preferences(ctx.profileContext.dir)
  let { enabled, httpsPort } = store.read()
  if (httpsPort !== undefined) options.httpsPort = httpsPort
  const status = createStatusReport({ version: VERSION, config: options, origin })
  let run
  let disposed = false
  let changing = false

  function start() {
    status.transition('starting')
    run = startRun({ options: { ...options }, status, authConnection, origin, logger })
  }

  async function change(action) {
    const previous = run
    run = undefined
    try {
      await previous?.stop()
      if (enabled && !disposed) start()
      else status.stop()
    } catch (error) {
      logger.warn(`tailscale-serve: ${action} failed: ${messageOf(error)}`)
      status.failed(messageOf(error), null)
    } finally {
      changing = false
    }
  }

  ctx.on(
    'webserver/entry-url',
    (_baseUrl, entries) => {
      if (!Array.isArray(entries)) return
      // Later listeners fill this array synchronously, so read it after dispatch.
      queueMicrotask(() => {
        const entry = entries.find((item) => typeof item?.url === 'string')
        if (entry === undefined || entry.url === announcedEntryUrl) return
        announcedEntryUrl = entry.url
        run?.retry()
      })
    },
    { global: true },
  )

  const sendJson = (res, code, body) => {
    if (res.headersSent) {
      res.end()
      return
    }
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(JSON.stringify(body))
  }

  // The Settings page reads this route through the same DSH authentication as
  // every API call: on loopback the browser cookie passes, and through the
  // tailnet bridge the bridge's minted cookie does. A foreign Origin is
  // rejected by the same fence that protects the rest of the API.
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' })
          res.end()
          return
        }
        let admission
        try {
          admission = ctx.connection.admit({
            headers: req.headers,
            method: req.method,
            url: req.url,
            socket: req.socket,
          })
        } catch (error) {
          logger.warn(`tailscale-serve: status route rejected a request: ${messageOf(error)}`)
          sendJson(res, 500, { error: 'status unavailable' })
          return
        }
        if ('rejection' in admission) {
          sendJson(res, admission.rejection, {
            error:
              admission.rejection === 403
                ? 'request not allowed from this origin'
                : admission.rejection === 503
                  ? 'dsh authentication unavailable'
                  : 'dsh authentication required',
          })
          return
        }
        const snapshot = () => ({ ...status.snapshot(), enabled, changing })
        if (req.method !== 'POST') return sendJson(res, 200, snapshot())
        const action = req.headers['x-tailscale-serve-action']
        if (!['start', 'stop', 'restart', 'port'].includes(action)) {
          return sendJson(res, 400, { error: 'invalid action' })
        }
        if (changing || disposed) return sendJson(res, 409, { error: 'busy' })
        if (action === 'restart' && !enabled) return sendJson(res, 409, { error: 'disabled' })
        if ((action === 'start' && enabled) || (action === 'stop' && !enabled)) {
          return sendJson(res, 200, snapshot())
        }
        const nextEnabled = action === 'port' ? enabled : action !== 'stop'
        let nextPort = httpsPort
        if (action === 'port') {
          const raw = req.headers['x-tailscale-serve-port']
          nextPort = Number(raw)
          if (!/^[0-9]{1,5}$/.test(raw) || !validPort(nextPort)) {
            return sendJson(res, 400, { error: 'invalid port' })
          }
          if (nextPort === options.httpsPort) return sendJson(res, 200, snapshot())
        }

        changing = true
        try {
          const current = status.snapshot()
          if (action === 'port' && current.serve) {
            const result = await readServeStatus(options.tailscaleBin)
            if (!result.ok) throw new Error(result.error)
            if (findServeConflict(result.value, current.tailscale.dnsName, nextPort)) {
              changing = false
              return sendJson(res, 409, { error: 'port in use' })
            }
          }
          if (disposed) throw new Error('plugin unloaded')
          if (action !== 'restart') store.save({ enabled: nextEnabled, httpsPort: nextPort })
        } catch (error) {
          changing = false
          logger.warn(`tailscale-serve: cannot apply preference: ${messageOf(error)}`)
          return sendJson(res, 500, { error: 'cannot apply preference' })
        }
        enabled = nextEnabled
        httpsPort = nextPort
        if (httpsPort !== undefined) options.httpsPort = httpsPort
        if (!enabled && action === 'port') {
          changing = false
          return sendJson(res, 200, snapshot())
        }
        status.transition(enabled ? 'starting' : 'stopping')
        // A remote caller may be using the very bridge about to close.
        setTimeout(() => void change(action), 150)
        sendJson(res, 202, snapshot())
      },
    }),
  )

  ctx.effect(() => () => {
    disposed = true
    return run?.stop()
  })

  if (enabled) start()
  else status.stop()
}

// Each run owns its resources. Late callbacks from a stopped run cannot
// schedule retries or overwrite the status of its replacement.
function startRun({ options, status, authConnection, origin, logger }) {
  const controller = new AbortController()
  let pendingServe
  const minter = createMinter({ connection: authConnection, origin, logger })
  let proxy
  let serve
  let serveStartedAt = 0
  let timer
  let booting = false
  let disposed = false
  let publicOrigin = ''
  let lastFailure = ''

  const stopTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleRetry = () => {
    if (disposed || timer !== undefined) return
    status.retrying(Date.now() + options.retryMs)
    timer = setTimeout(() => {
      timer = undefined
      void boot()
    }, options.retryMs)
    timer.unref?.()
  }

  const reportFailure = (reason) => {
    if (disposed) return
    if (reason !== lastFailure) {
      lastFailure = reason
      logger.warn(`tailscale-serve: ${reason}`)
    }
    status.failed(reason, disposed ? null : Date.now() + options.retryMs)
    scheduleRetry()
  }

  async function boot() {
    if (disposed || booting) return
    booting = true
    try {
      if (minter.value === '') {
        await minter.ensure()
        if (disposed) return
        status.cookieReady(minter.value !== '')
      }

      if (proxy === undefined) {
        const created = await createProxy({ origin, minter, publicOrigin: () => publicOrigin, logger })
        if (disposed) {
          await created.close()
          return
        }
        proxy = created
        status.bridgeReady(proxy.port)
        status.cookieReady(minter.value !== '')
      }

      const state = await readTailscaleState(options.tailscaleBin)
      if (!state.ok) {
        reportFailure(state.error)
        return
      }
      if (disposed) return
      status.tailscaleReady(state)
      publicOrigin = publicOriginFor(state.dnsName, options.httpsPort)

      if (serve === undefined) {
        const serveStatus = await readServeStatus(options.tailscaleBin)
        if (!serveStatus.ok) {
          reportFailure(`cannot read \`tailscale serve status\`: ${serveStatus.error}`)
          return
        }
        if (disposed) return
        const conflict = findServeConflict(serveStatus.value, state.dnsName, options.httpsPort, proxy.port)
        if (conflict !== undefined) {
          reportFailure(conflict)
          return
        }
        pendingServe = startServe({
          signal: controller.signal,
          bin: options.tailscaleBin,
          httpsPort: options.httpsPort,
          proxyPort: proxy.port,
        })
        const started = await pendingServe
        if (disposed) {
          await started.stop()
          return
        }
        serve = started
        serveStartedAt = Date.now()
        started.child.once('exit', (code, signal) => {
          if (serve !== started) return
          serve = undefined
          pendingServe = undefined
          if (disposed) return
          const detail = started.output().trim()
          reportFailure(
            `tailscale serve exited unexpectedly (code ${String(code)}, signal ${String(signal)})` +
              (detail === '' ? '' : `:\n${detail}`),
          )
        })
      }

      minter.start()
      status.serveReady({ pid: serve?.child.pid, publicOrigin, startedAt: serveStartedAt })
      if (lastFailure !== '') logger.info('tailscale-serve: recovered')
      lastFailure = ''
      logger.info(`tailscale-serve: ready at ${publicOrigin} -> ${origin}`)
    } catch (error) {
      reportFailure(messageOf(error))
    } finally {
      booting = false
    }
  }

  const onProcessExit = () => {
    try {
      serve?.child.kill('SIGTERM')
    } catch {
      // ignore: the process is already going away
    }
  }
  process.once('exit', onProcessExit)

  const shutdown = async () => {
    if (disposed) return
    disposed = true
    stopTimer()
    minter.stop()
    controller.abort()
    process.removeListener('exit', onProcessExit)
    serve = undefined
    const child = await pendingServe?.catch(() => undefined)
    await Promise.all([child?.stop(), proxy?.close()])
  }

  void boot()
  return {
    stop: shutdown,
    retry() {
      if (serve || disposed) return
      stopTimer()
      void boot()
    },
  }
}
