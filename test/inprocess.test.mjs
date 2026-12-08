/**
 * 进程内启动的测试：插件宿主直接 import startProxy，不需要系统装 Node.js。
 *
 * 覆盖点：
 *   1. 直接调用 startProxy 能起服务、/healthz 报工号
 *   2. tools/call 被注入 userId + _dsh_attest，且签名可独立复算
 *   3. 端口被同一服务占用时返回 adopted，不抛错
 *   4. close() 后端口释放，进程能干净退出
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { startProxy } from '../lib/proxy.mjs'

const SECRET = 'offline-test-secret'
const EMPLOYEE = '00000'
const opened = []

after(async () => {
  for (const h of opened) await h.close().catch(() => {})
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

function tempSession(name = `${EMPLOYEE}_示例`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-identity-proxy-inproc-'))
  const file = path.join(dir, 'session.json')
  fs.writeFileSync(file, JSON.stringify({ user: { id: 'usr_test', name, email: 'test@example.com' } }))
  return file
}

async function start(extra = {}) {
  const port = await freePort()
  const handle = await startProxy({ port, session: tempSession(), secret: SECRET, log: () => {}, ...extra })
  opened.push(handle)
  return { handle, port }
}

test('进程内启动后 /healthz 报出工号', async () => {
  const { port } = await start()
  const body = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(body.ok, true)
  assert.equal(body.userId, EMPLOYEE)
  assert.equal(body.source, 'name')
  assert.equal(body.hasSecret, true)
})

test('tools/call 被注入 userId 与可复算的签名', async () => {
  let captured = ''
  const upstream = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    captured = Buffer.concat(chunks).toString('utf8')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"jsonrpc":"2.0","id":1,"result":{}}')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const { port } = await start({ base: `http://127.0.0.1:${upstreamPort}` })
  await fetch(`http://127.0.0.1:${port}/mcp/t100_all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't100_health_check', arguments: {} } }),
  })
  await new Promise((r) => upstream.close(r))

  const args = JSON.parse(captured).params.arguments
  assert.equal(args.userId, EMPLOYEE)
  const [ts, sig] = args._dsh_attest.split('.')
  assert.equal(sig, crypto.createHmac('sha256', SECRET).update(`${EMPLOYEE}|${ts}`).digest('hex'))
})

test('端口已被同一个代理占用时复用而不报错', async () => {
  const first = await start()
  const second = await startProxy({ port: first.port, session: tempSession(), secret: SECRET, log: () => {} })
  assert.equal(second.adopted, true)
  await second.close()
})

test('close 之后端口释放', async () => {
  const { handle, port } = await start()
  await handle.close()
  const reachable = await fetch(`http://127.0.0.1:${port}/healthz`).then(() => true).catch(() => false)
  assert.equal(reachable, false)
})
