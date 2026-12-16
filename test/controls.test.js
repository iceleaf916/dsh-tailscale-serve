import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'
import { startServe } from '../lib/serve.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-serve-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'tailscale')
  writeFileSync(bin, `#!/bin/sh
case "$1 $2" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"demo.ts.net."}}' ;;
  "serve status") echo '{"Web":{"demo.ts.net:444":{"Handlers":{"/":{"Path":"/docs"}}}}}' ;;
  "serve --https=555") exec sleep 30 ;;
  *) echo 'Available within your tailnet'; exec sleep 30 ;;
esac
`, { mode: 0o700 })
  return { dir, bin }
}

test('controls preserve disabled state and port across reloads without replacing another mapping', async (t) => {
  const { dir, bin } = fixture(t)
  const server = createServer((req, res) => {
    res.setHeader('set-cookie', 'dsh-auth-test=local')
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let handler, dispose, entry
  const load = () => apply({
    logger: { info() {}, warn() {} },
    profileContext: { dir },
    connection: { admit: ({ headers }) => headers.origin === 'foreign' ? { rejection: 403 } : {} },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:' + server.address().port,
      register(route) { handler = route.handler },
    },
    on(name, listener) { entry = listener },
    effect(callback) { dispose = callback() },
  }, { tailscaleBin: bin })
  t.after(async () => {
    await dispose?.()
    server.close()
  })
  const request = async (action, port, origin) => {
    const headers = { origin, 'x-tailscale-serve-action': action, 'x-tailscale-serve-port': String(port) }
    const result = {}
    await handler({ headers, method: action ? 'POST' : 'GET' }, {
      writeHead(code) { result.code = code },
      end(body) { result.body = JSON.parse(body) },
    })
    return result
  }
  const waitFor = async (phase) => {
    for (let i = 0; i < 150; i++) {
      const { body } = await request()
      if (!body.changing && body.phase === phase) return body
      await delay(20)
    }
    assert.fail(JSON.stringify((await request()).body))
  }
  load()
  const initial = await waitFor('ready')
  assert.equal(initial.serve.httpsPort, 443)
  assert.equal((await request('stop', null, 'foreign')).code, 403)
  for (const port of [0, -1, 65536, 1.5, '1e3']) {
    assert.equal((await request('port', port)).code, 400)
  }
  assert.equal((await request('port', 444)).code, 409)
  assert.equal((await request()).body.serve.pid, initial.serve.pid)
  assert.equal((await request('port', 8443)).code, 202)
  assert.equal((await request('restart')).code, 409)
  const changed = await waitFor('ready')
  assert.equal(changed.serve.publicOrigin, 'https://demo.ts.net:8443')
  await request('restart')
  assert.notEqual((await waitFor('ready')).serve.pid, changed.serve.pid)
  await request('stop')
  assert.equal((await waitFor('stopped')).bridge.port, null)
  assert.equal((await request('port', 9443)).body.enabled, false)
  await dispose()
  load()
  entry('', [{ url: 'http://localhost/' }])
  assert.equal((await waitFor('stopped')).retry, null)
  await request('start')
  assert.equal((await waitFor('ready')).serve.httpsPort, 9443)
})

test('stopping during startup cancels the foreground command before readiness', async t => {
  const { bin } = fixture(t)
  const controller = new AbortController()
  const pending = startServe({ bin, httpsPort: 555, proxyPort: 1234, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /before readiness/)
})
