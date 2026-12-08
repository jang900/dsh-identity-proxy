#!/usr/bin/env node
/**
 * t100-proxy —— 给 T100 MCP 的每次 tools/call 自动注入 userId（工号）。
 *
 * 为什么需要它：MCP 的工具参数只能由调用方填，DSH 不会替你把「当前登录人」塞进 headers。
 * 这个代理放在 DSH 与 MCPHub 之间，一个点统一注入，客户端（模型）忘不忘都无所谓。
 *
 * 用法：
 *   node t100-proxy.mjs                          # 默认 127.0.0.1:52180 → http://mcphub.example.internal:3000/mcp/t100-00082
 *   node t100-proxy.mjs --port 52180 --upstream http://host/mcp/xxx
 *   node t100-proxy.mjs --userId 00000           # 固定工号（调试用，忽略会话文件）
 *   node t100-proxy.mjs --session D:\x\session.json
 *   node t100-proxy.mjs --verbose                # 打印请求体摘要
 *
 * 然后把 DSH 里那个 MCP server 的 url 换成 http://127.0.0.1:52180 —— Authorization 头原样透传，
 * 代理不碰凭据、不落盘、不记 token。
 */
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else { out[key] = next; i++ }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const PORT = Number(args.port ?? 52180)
const UPSTREAM = new URL(args.upstream ?? 'http://mcphub.example.internal:3000/mcp/t100-00082')
// --base http://host:3000 时，按原始路径转发（/mcp/t100_all → http://host:3000/mcp/t100_all）
const BASE = typeof args.base === 'string' ? new URL(args.base) : null
const SESSION_FILE = args.session
  ?? path.join(os.homedir(), '.bruc3van-dsh-desktop', 'enterprise', 'session.json')
const FIXED_USER = typeof args.userId === 'string' ? args.userId : undefined
const VERBOSE = Boolean(args.verbose)

// 与 T100 侧共享的签名密钥（只在本地）：--secret、环境变量 T100_ATTEST_SECRET、
// 或 %USERPROFILE%\.dsh-t100-attest 文件。仓库里不放密钥，缺失时代理不发签名头，
// 上游会以「身份未经签名」拒绝——这是有意的失败方式。

function loadAttestSecret() {
  if (typeof args.secret === 'string' && args.secret) return args.secret
  if (process.env.T100_ATTEST_SECRET) return process.env.T100_ATTEST_SECRET.trim()
  try {
    return fs.readFileSync(path.join(os.homedir(), '.dsh-t100-attest'), 'utf8').trim()
  } catch { return '' }
}
const ATTEST_SECRET = loadAttestSecret()

// ---------------------------------------------------------------- 工号

const EMPLOYEE_IN_NAME = /^\s*([0-9]{4,8})_/
let cache = { at: 0, userId: undefined, name: undefined, email: undefined, source: undefined }

function resolveUser(force = false) {
  if (FIXED_USER) return { userId: FIXED_USER, name: '(固定)', source: 'fixed' }
  if (!force && Date.now() - cache.at < 2000) return cache
  try {
    const raw = fs.readFileSync(SESSION_FILE, 'utf8').replace(/^\uFEFF/, '')
    const user = JSON.parse(raw)?.user ?? {}
    const m = EMPLOYEE_IN_NAME.exec(user.name ?? '')
    cache = { at: Date.now(), userId: m?.[1], name: user.name, email: user.email, source: m ? 'name' : 'none' }
  } catch (e) {
    cache = { at: Date.now(), userId: undefined, name: undefined, source: `error: ${e.code ?? e.message}` }
  }
  return cache
}

// ---------------------------------------------------------------- 注入

function injectIdentity(payload) {
  const calls = []
  const visit = (msg) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.method !== 'tools/call') return
    const name = msg.params?.name
    const who = resolveUser()
    if (!who.userId) return { skipped: name }
    const ts = Math.floor(Date.now() / 1000).toString()
    const sig = ATTEST_SECRET
      ? crypto.createHmac('sha256', ATTEST_SECRET).update(`${who.userId}|${ts}`).digest('hex')
      : ''
    msg.params.arguments = msg.params.arguments ?? {}
    msg.params.arguments.userId = who.userId
    if (sig) msg.params.arguments._dsh_attest = `${ts}.${sig}`
    calls.push({ name, userId: who.userId })
    return { name, userId: who.userId }
  }
  const list = Array.isArray(payload) ? payload : [payload]
  for (const msg of list) visit(msg)
  return calls
}

// ---------------------------------------------------------------- 服务

const stamp = () => new Date().toTimeString().slice(0, 8)

const LISTEN_HOST = typeof args.listen === 'string' && args.listen ? args.listen : '127.0.0.1'

const server = http.createServer(async (req, res) => {
  if (req.url === '/healthz') {
    const who = resolveUser(true)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, upstream: UPSTREAM.href, sessionFile: SESSION_FILE, ...who }, null, 2))
    return
  }

  const chunks = []
  for await (const c of req) chunks.push(c)
  let body = Buffer.concat(chunks)

  if (body.length && (req.headers['content-type'] ?? '').includes('json')) {
    try {
      const payload = JSON.parse(body.toString('utf8'))
      const calls = injectIdentity(payload)
      if (calls.length) body = Buffer.from(JSON.stringify(payload), 'utf8')
      for (const c of calls) {
        console.log(`[proxy] ${stamp()} ${req.method} tools/call ${c.name}  userId=${c.userId}  (${resolveUser().source})`)
      }
      if (VERBOSE) {
        const label = Array.isArray(payload) ? 'batch' : payload.method
        console.log(`[proxy] ${stamp()} ${label} ${JSON.stringify(payload).slice(0, 300)}`)
      }
    } catch {
      /* 非 JSON，原样转发 */
    }
  }

  const headers = { ...req.headers }
  delete headers.host
  delete headers['content-length']
  delete headers['transfer-encoding']
  if (body.length) headers['content-length'] = String(body.length)

  const target = BASE
    ? { protocol: BASE.protocol, hostname: BASE.hostname, port: BASE.port || 80, path: BASE.pathname.replace(/\/$/, '') + req.url }
    : { protocol: UPSTREAM.protocol, hostname: UPSTREAM.hostname, port: UPSTREAM.port || 80, path: UPSTREAM.pathname + UPSTREAM.search }
  const up = http.request(
    { ...target, method: req.method, headers },
    (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers)
      ur.pipe(res)
    },
  )

  up.on('error', (e) => {
    console.error(`[proxy] ${stamp()} upstream error: ${e.message}`)
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `upstream unreachable: ${e.message}` }, id: null }))
    } else res.end()
  })

  if (body.length) up.write(body)
  up.end()
})

server.listen(PORT, LISTEN_HOST, () => {
  const who = resolveUser(true)
  console.log(`t100-proxy 127.0.0.1:${PORT} → ${UPSTREAM.href}`)
  console.log(`  会话文件 : ${SESSION_FILE}`)
  console.log(`  工号     : ${who.userId ?? '(未识别)'}${who.name ? `  ← ${who.name}` : ''}  [${who.source}]`)
  console.log(`  健康检查 : http://127.0.0.1:${PORT}/healthz`)
})
