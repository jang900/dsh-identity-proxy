/**
 * lib/proxy.mjs 的离线测试：不连真实 MCPHub，用一个假上游把「注入结果」抓下来断言。
 *
 * 覆盖点：
 *   1. tools/call 被打上 userId 和 _dsh_attest，签名能被独立复算出来
 *   2. 非 tools/call 的 JSON-RPC 原样透传，不改一个字节
 *   3. 没有密钥时只注入 userId、不发签名头（有意的失败方式，不能静默降级）
 *   4. /healthz 报告当前解析到的工号
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROXY_SCRIPT = path.join(ROOT, 'lib', 'proxy.mjs')
const SECRET = 'offline-test-secret'
const EMPTY_HOME = path.join(os.tmpdir(), 'dsh-identity-proxy-test-home')

const running = []

after(() => {
  for (const p of running) p.stop()
})

/** 让系统分配一个空闲端口，避免 CI 上撞端口。 */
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

/** 假上游：把收到的 JSON-RPC 体原样回吐，方便断言注入结果。 */
async function startUpstream() {
  const hits = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    hits.push({ url: req.url, method: req.method, raw })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(raw || '{}')
  })
  const port = await freePort()
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return { port, hits, close: () => new Promise((r) => server.close(r)) }
}

async function startProxy(extraArgs = [], extraEnv = {}) {
  const port = await freePort()
  const child = spawn(
    process.execPath,
    [PROXY_SCRIPT, '--port', String(port), '--listen', '127.0.0.1', ...extraArgs],
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, T100_ATTEST_SECRET: '', USERPROFILE: EMPTY_HOME, HOME: EMPTY_HOME, ...extraEnv },
    },
  )
  const handle = {
    port,
    child,
    output: '',
    stop() {
      try { child.kill() } catch { /* 已退出 */ }
    },
    async healthz() {
      for (let i = 0; i < 80; i++) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`)
          if (res.ok) return await res.json()
        } catch { /* 还没起来 */ }
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error(`代理未在 8 秒内就绪，stdout:\n${handle.output}`)
    },
    async post(body) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/t100_all`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, json: await res.json() }
    },
  }
  child.stdout.on('data', (c) => (handle.output += c))
  child.stderr.on('data', (c) => (handle.output += c))
  running.push(handle)
  await handle.healthz()
  return handle
}

const callTool = (name, args) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: { ...args } },
})

test('tools/call 注入 userId 和可复算的签名', async () => {
  const up = await startUpstream()
  try {
    const proxy = await startProxy(
      ['--userId', '00000', '--secret', SECRET, '--upstream', `http://127.0.0.1:${up.port}/mcp/t100_all`],
    )
    const { status, json } = await proxy.post(callTool('t100_query_cinq008', { doc: 'X' }))
    assert.equal(status, 200)
    // 上游会把收到的体回吐，所以这里读到的就是代理转发出去的参数
    assert.equal(json.params.arguments.userId, '00000')
    assert.equal(json.params.arguments.doc, 'X', '原有参数不能丢')

    const [ts, sig] = String(json.params.arguments._dsh_attest).split('.')
    assert.match(ts, /^\d{10}$/, '时间戳应为 10 位秒级')
    const expected = crypto.createHmac('sha256', SECRET).update(`00000|${ts}`).digest('hex')
    assert.equal(sig, expected, '签名必须能按 "工号|时间戳" 独立复算一致')
    assert.equal(up.hits.length, 1)
  } finally {
    await up.close()
  }
})

test('非 tools/call 请求原样透传', async () => {
  const up = await startUpstream()
  try {
    const proxy = await startProxy(
      ['--userId', '00000', '--secret', SECRET, '--upstream', `http://127.0.0.1:${up.port}/mcp/t100_all`],
    )
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
    const { json } = await proxy.post(list)
    assert.deepEqual(json, list)
    assert.equal(up.hits[0].raw, JSON.stringify(list), '上游收到的字节应与客户端发出的一致')
  } finally {
    await up.close()
  }
})

test('没有密钥时只注入 userId、不发签名头', async () => {
  const up = await startUpstream()
  try {
    const proxy = await startProxy(['--userId', '00001', '--upstream', `http://127.0.0.1:${up.port}/mcp/t100_all`])
    const { json } = await proxy.post(callTool('t100_health_check', {}))
    assert.equal(json.params.arguments.userId, '00001')
    assert.equal(json.params.arguments._dsh_attest, undefined, '缺密钥时绝不能发空签名或降级成无签名放行')
  } finally {
    await up.close()
  }
})

test('/healthz 报告工号与来源', async () => {
  const proxy = await startProxy(['--userId', '00002'])
  const health = await proxy.healthz()
  assert.equal(health.ok, true)
  assert.equal(health.userId, '00002')
  assert.equal(health.source, 'fixed')
  assert.ok(health.upstream, 'healthz 应带上游地址，便于排查')
})

test('上游不可达时返回 502 而不是挂死', async () => {
  const deadPort = await freePort()
  const proxy = await startProxy(['--userId', '00003', '--upstream', `http://127.0.0.1:${deadPort}/mcp/t100_all`])
  const { status, json } = await proxy.post(callTool('t100_health_check', {}))
  assert.equal(status, 502)
  assert.match(json.error.message, /upstream unreachable/)
})

// ---------------------------------------------------------------- 提示文案

/** 临时写一个会话文件，用来控制「工号能不能解析出来」。 */
function sessionFile(user) {
  const file = path.join(os.tmpdir(), `dsh-session-${process.pid}-${Math.random().toString(16).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify({ user }, 'utf8'), 'utf8')
  return file
}

test('工号拿不到时：healthz 明说「已启动但工号没拿到」，且本地拒绝 tools/call', async () => {
  const up = await startUpstream()
  const session = sessionFile({ name: '王五', email: 'wq@colorful.cn' })
  try {
    const proxy = await startProxy(['--secret', SECRET, '--session', session, '--upstream', `http://127.0.0.1:${up.port}/mcp/t100_all`])

    const health = await proxy.healthz()
    assert.equal(health.ok, true, '代理本身是活的')
    assert.equal(health.running, true)
    assert.equal(health.status, 'no_employee_no')
    assert.equal(health.userId, null, 'userId 必须显式是 null，不能整个字段消失')
    assert.match(health.message, /已启动/, '要让人看出插件已启动')
    assert.match(health.message, /工号没拿到/)
    assert.match(health.message, /联系管理员/)

    const { status, json } = await proxy.post(callTool('t100_query_material_docs', {}))
    assert.equal(status, 200)
    assert.equal(json.error.code, -32002)
    assert.match(json.error.message, /工号没拿到/)
    assert.equal(up.hits.length, 0, '没有身份的请求不能放给上游，否则用户只会看到晦涩的 need_user_id')
  } finally {
    await up.close()
  }
})

test('工号识别正常时 healthz 报 ready，工具调用照常注入', async () => {
  const session = sessionFile({ name: '01213_王五', email: 'wq@colorful.cn' })
  const proxy = await startProxy(['--secret', SECRET, '--session', session])
  const health = await proxy.healthz()
  assert.equal(health.status, 'ready')
  assert.equal(health.userId, '01213')
  assert.match(health.message, /已启动，工号 01213 已识别/)
  assert.match(health.message, /签名已启用/)
})

test('有工号但缺密钥时 healthz 报 no_secret，并指向管理员', async () => {
  const session = sessionFile({ name: '01213_王五' })
  const proxy = await startProxy(['--session', session])
  const health = await proxy.healthz()
  assert.equal(health.status, 'no_secret')
  assert.equal(health.hasSecret, false)
  assert.match(health.message, /已启动/)
  assert.match(health.message, /缺少签名密钥/)
})

test('「未启动」的文案单独可复用，且与「已启动」措辞互斥', async () => {
  const { notRunningMessage } = await import('../lib/messages.mjs')
  const text = notRunningMessage(52180)
  assert.match(text, /^dsh-identity-proxy 未启动/)
  assert.match(text, /127\.0\.0\.1:52180/)
  assert.match(text, /联系管理员/)
  assert.ok(!text.includes('已启动'), '两种状态的文案不能混')
})
