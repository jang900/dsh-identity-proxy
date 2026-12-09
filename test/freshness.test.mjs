/**
 * 0.2.3 的「密钥永远新鲜」三件事：
 *   1. 热加载：改了本地文件，下一次调用就用新密钥（不用重启 DSH）
 *   2. 自愈：上游回「身份不对」时，向身份服务取新密钥并重签重试一次
 *   3. 可观测：/healthz 暴露指纹与来源，排查时不用猜
 *
 * 注意：SECRET_FILE 在模块加载时按 DSH_ATTEST_FILE 固定，所以这里先设环境变量再动态 import。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-identity-proxy-fresh-'))
const SECRET_FILE = path.join(dir, '.dsh-t100-attest')
process.env.DSH_ATTEST_FILE = SECRET_FILE
delete process.env.T100_ATTEST_SECRET
const { startProxy, fingerprint } = await import('../lib/proxy.mjs')

const EMPLOYEE = '00000'
const opened = []

after(async () => {
  for (const h of opened) await h.close().catch(() => {})
  fs.rmSync(dir, { recursive: true, force: true })
})

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function tempSession() {
  const file = path.join(dir, `session-${Math.random().toString(16).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify({ user: { id: 'usr_test', name: `${EMPLOYEE}_示例`, email: 'test@example.com' } }))
  return file
}

/** 写入密钥文件并把 mtime 推后，确保热加载能识别到变化。 */
function writeSecret(value) {
  fs.writeFileSync(SECRET_FILE, `${value}\n`)
  const future = new Date(Date.now() + 1000)
  fs.utimesSync(SECRET_FILE, future, future)
}

function sign(secret, userId, ts) {
  return crypto.createHmac('sha256', secret).update(`${userId}|${ts}`).digest('hex')
}

/** 假上游：记录每次请求体，按脚本返回。 */
async function fakeUpstream(responder) {
  const seen = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const text = Buffer.concat(chunks).toString('utf8')
    seen.push(text)
    const out = responder(text, seen.length)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(out)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { seen, port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

async function callProxy(port) {
  return fetch(`http://127.0.0.1:${port}/mcp/t100_all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't100_health_check', arguments: {} } }),
  }).then((r) => r.text())
}

test('改了本地密钥文件，下一次调用就用新密钥（热加载）', async () => {
  writeSecret('secret-one')
  const upstream = await fakeUpstream(() => '{"jsonrpc":"2.0","id":1,"result":{}}')
  const port = await freePort()
  const handle = await startProxy({ port, session: tempSession(), base: `http://127.0.0.1:${upstream.port}`, log: () => {} })
  opened.push(handle)

  await callProxy(port)
  const first = JSON.parse(upstream.seen[0]).params.arguments._dsh_attest.split('.')
  assert.equal(first[1], sign('secret-one', EMPLOYEE, first[0]), '第一次应使用 secret-one')

  writeSecret('secret-two')
  await callProxy(port)
  const second = JSON.parse(upstream.seen[1]).params.arguments._dsh_attest.split('.')
  assert.equal(second[1], sign('secret-two', EMPLOYEE, second[0]), '第二次应换成 secret-two')

  await upstream.close()
})

test('上游回「身份未经签名」时自动取新密钥并重试一次', async () => {
  writeSecret('secret-stale')
  let secretEndpointUp = false
  const secretServer = http.createServer((req, res) => {
    if (!secretEndpointUp) { res.writeHead(503); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('secret-fresh\n')
  })
  await new Promise((r) => secretServer.listen(0, '127.0.0.1', r))
  const secretUrl = `http://127.0.0.1:${secretServer.address().port}/identity/secret`

  const upstream = await fakeUpstream((text, n) => (n === 1
    ? '{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"need_user_id: 身份未经签名（签名不匹配）"}]}}'
    : '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'))

  const port = await freePort()
  const handle = await startProxy({ port, session: tempSession(), base: `http://127.0.0.1:${upstream.port}`, secretUrl, log: () => {} })
  opened.push(handle)

  secretEndpointUp = true // 启动时端点不可达，代理只能用本地旧密钥；现在放开
  const text = await callProxy(port)
  assert.match(text, /"ok":true/, '重试后应拿到正常结果')
  assert.equal(upstream.seen.length, 2, '应正好重试一次')

  const retried = JSON.parse(upstream.seen[1]).params.arguments._dsh_attest.split('.')
  assert.equal(retried[1], sign('secret-fresh', EMPLOYEE, retried[0]), '重试应使用新密钥')
  assert.equal(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'secret-fresh', '新密钥应落盘缓存')

  await upstream.close()
  await new Promise((r) => secretServer.close(r))
})

test('/healthz 暴露密钥来源与指纹，便于排障', async () => {
  writeSecret('secret-visible')
  const port = await freePort()
  const handle = await startProxy({ port, session: tempSession(), log: () => {} })
  opened.push(handle)

  const body = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(body.hasSecret, true)
  assert.equal(body.secretSource, 'file')
  assert.equal(body.secretFingerprint, fingerprint('secret-visible'))
  assert.equal(body.userId, EMPLOYEE)
})
