/**
 * 签名密钥的取用顺序（0.2.3）：config → 环境变量 → 身份服务（比本地新就覆盖本地）→ 本地文件。
 *
 * 用 DSH_ATTEST_FILE 把落盘路径指到临时目录，绝不碰真实的 %USERPROFILE%\.dsh-t100-attest。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-secret-'))
process.env.DSH_ATTEST_FILE = path.join(dir, 'attest')
delete process.env.T100_ATTEST_SECRET

const { resolveSecret } = await import('../index.js')

const logs = []
const log = (m) => logs.push(m)

let server
let port
let mode = 'ok'

before(async () => {
  server = http.createServer((req, res) => {
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('from-server-secret-0123456789abcdef\n')
    } else {
      res.writeHead(503)
      res.end('nope')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
  delete process.env.DSH_ATTEST_FILE
})

test('config.secret 优先，且不去访问网络', async () => {
  const result = await resolveSecret({ secret: ' from-config ' }, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.deepEqual(result, { secret: 'from-config', source: 'config', refreshed: false })
})

test('没有 config 时用环境变量', async () => {
  process.env.T100_ATTEST_SECRET = 'from-env-secret'
  const result = await resolveSecret({}, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.deepEqual(result, { secret: 'from-env-secret', source: 'env', refreshed: false })
  delete process.env.T100_ATTEST_SECRET
})

test('本地文件比身份服务旧时，用远端值覆盖本地文件', async () => {
  mode = 'ok'
  writeFileSync(process.env.DSH_ATTEST_FILE, 'from-file-secret\n')
  const result = await resolveSecret({}, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.equal(result.secret, 'from-server-secret-0123456789abcdef')
  assert.equal(result.source, `url:http://127.0.0.1:${port}/identity/secret`)
  assert.equal(result.refreshed, true, '应标记为按远端刷新')
  assert.equal(readFileSync(process.env.DSH_ATTEST_FILE, 'utf8').trim(), 'from-server-secret-0123456789abcdef')
  rmSync(process.env.DSH_ATTEST_FILE)
})

test('远端和本地一致时直接用本地，不重复写盘', async () => {
  mode = 'ok'
  writeFileSync(process.env.DSH_ATTEST_FILE, 'from-server-secret-0123456789abcdef\n')
  const result = await resolveSecret({}, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.deepEqual(result, { secret: 'from-server-secret-0123456789abcdef', source: 'file', refreshed: false })
  rmSync(process.env.DSH_ATTEST_FILE)
})

test('都没有时从身份服务拉取，并缓存到文件', async () => {
  mode = 'ok'
  const result = await resolveSecret({}, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.equal(result.secret, 'from-server-secret-0123456789abcdef')
  assert.equal(result.source, `url:http://127.0.0.1:${port}/identity/secret`)
  assert.equal(readFileSync(process.env.DSH_ATTEST_FILE, 'utf8').trim(), result.secret)
  rmSync(process.env.DSH_ATTEST_FILE)
})

test('身份服务不可用 → 返回空密钥而不是抛异常', async () => {
  mode = 'fail'
  const result = await resolveSecret({}, `http://127.0.0.1:${port}/identity/secret`, log)
  assert.deepEqual(result, { secret: '', source: 'none', refreshed: false })
  assert.ok(logs.some((m) => m.includes('取签名密钥失败')), '应当记录失败原因')
})

test('连不上端点时也不挂住，直接返回空', async () => {
  const result = await resolveSecret({}, 'http://127.0.0.1:9/identity/secret', log, 300)
  assert.deepEqual(result, { secret: '', source: 'none', refreshed: false })
})
