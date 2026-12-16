import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

export function preferences(dir) {
  const path = join(dir, 'dsh-tailscale-serve.json')
  return {
    read() {
      try {
        const data = JSON.parse(readFileSync(path, 'utf8'))
        if (typeof data.enabled !== 'boolean' || (data.httpsPort !== undefined && !validPort(data.httpsPort))) {
          throw new Error('Invalid Tailscale Serve preferences')
        }
        return data
      } catch (error) {
        if (error.code === 'ENOENT') return { enabled: true }
        throw error
      }
    },
    save(data) {
      const temp = path + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temp, path)
      } finally {
        rmSync(temp, { force: true })
      }
    },
  }
}
