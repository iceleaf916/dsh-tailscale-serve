/**
 * Foreground `tailscale serve` child process.
 *
 * Foreground mode is intentional: the serve mapping exists exactly while this
 * child runs, so disabling/removing the plugin removes the mapping without any
 * extra mutation. The plugin never uses `--bg`, never calls `serve reset`,
 * `serve clear`, or `tailscale set`.
 */
import { spawn } from 'node:child_process'

const READY = /available within your tailnet|--\s*proxy/i
const MAX_TAIL = 4000

export function serveArgs(httpsPort, proxyPort) {
  return ['serve', `--https=${String(httpsPort)}`, '--yes', `http://127.0.0.1:${String(proxyPort)}`]
}

/**
 * Spawn `tailscale serve --https=<port> --yes http://127.0.0.1:<proxyPort>` and
 * wait until the CLI prints its "Available within your tailnet" banner.
 *
 * @param {{bin:string, httpsPort:number, proxyPort:number, signal?:AbortSignal, readyTimeoutMs?:number}} options
 */
export async function startServe({ bin, httpsPort, proxyPort, signal, readyTimeoutMs = 90000 }) {
  const child = spawn(bin, serveArgs(httpsPort, proxyPort), {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: process.env,
  })

  let tail = ''
  let stopping
  const stop = () => {
    if (stopping !== undefined) return stopping
    stopping = (async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // the child is already gone
        }
      }, 5000)
      timer.unref?.()
      await exited
      clearTimeout(timer)
    })()
    return stopping
  }

  let timer
  const abort = () => void stop()
  try {
    await new Promise((resolve, reject) => {
      const capture = (chunk) => {
        tail = (tail + String(chunk)).slice(-MAX_TAIL)
        if (READY.test(tail)) resolve()
      }
      child.stdout.on('data', capture)
      child.stderr.on('data', capture)
      child.once('error', reject)
      child.once('exit', (code, reason) => {
        reject(new Error(`tailscale serve exited before readiness (${code}, ${reason}): ${tail.trim()}`))
      })
      timer = setTimeout(() => {
        reject(new Error(`tailscale serve timed out after ${readyTimeoutMs}ms: ${tail.trim()}`))
      }, readyTimeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
  return { child, stop, output: () => tail }
}
