import assert from 'node:assert/strict'
import test from 'node:test'
import { findServeConflict, publicOriginFor } from '../lib/tailscale.js'

const host = 'demo.example.ts.net'

test('HTTPS origins omit only the default port', () => {
  assert.equal(publicOriginFor(host, 443), 'https://demo.example.ts.net')
  assert.equal(publicOriginFor(host, 8443), 'https://demo.example.ts.net:8443')
})

for (const scope of ['Foreground', 'Background']) {
  test(`preserves unrelated ${scope} handlers on the same site`, () => {
    const Handlers = { '/': { Proxy: 'http://127.0.0.1:3000' } }
    const status = { [scope]: { demo: { Web: { [host + ':443']: { Handlers } } } } }
    assert.equal(findServeConflict(status, host, 443, 3000), undefined)
    Handlers['/docs'] = { Path: '/tmp/docs' }
    assert.match(findServeConflict(status, host, 443, 3000), /\/docs/)
    assert.equal(findServeConflict(status, host, 8443, 3000), undefined)
  })
}
