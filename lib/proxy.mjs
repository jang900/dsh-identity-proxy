#!/usr/bin/env node
/**
 * identity-proxy —— 给 T100 MCP 的每次 tools/call 自动注入 userId（工号）。
 *
 * 为什么需要它：MCP 的工具参数只能由调用方填，DSH 不会替你把「当前登录人」塞进 headers。
 * 这个代理放在 DSH 与 MCPHub 之间，一个点统一注入，客户端（模型）忘不忘都无所谓。
 *
 * 两种运行方式（同一份代码）：
 *   1) 进程内：插件宿主直接 `import { startProxy } from './lib/proxy.mjs'` 并调用 —— 不需要系统装 Node。
 *   2) 命令行：`node proxy.mjs --port 52180 --base http://host:3000`
 *
 * 命令行参数：
 *   --port 52180                监听端口
 *   --base http://host:3000     按原始路径转发（/mcp/t100_all → http://host:3000/mcp/t100_all）
 *   --upstream http://host/mcp/xxx   固定上游（与 --base 二选一）
 *   --listen 127.0.0.1          监听地址
 *   --userId 00000              固定工号（调试用，忽略会话文件）
 *   --session <path>            指定 session.json
 *   --secret <key>              签名密钥（也可用环境变量或 %USERPROFILE%\.dsh-t100-attest）
 *   --verbose                   打印请求体摘要
 */
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { STATUS, describeStatus, notRunningMessage } from './messages.mjs'

const EMPLOYEE_IN_NAME = /^\s*([0-9]{4,8})_/

/** 提示文案统一放在 lib/messages.mjs，这里转出去，供插件与排查脚本复用同一套说法。 */
export { STATUS, notRunningMessage, describeStatus }
const DEFAULT_UPSTREAM = 'http://10.188.199.22:3000/mcp/t100-00082'
const DEFAULT_SESSION = path.join(os.homedir(), '.bruc3van-dsh-desktop', 'enterprise', 'session.json')

/** 与 T100 侧共享的签名密钥（只在本地）：参数、环境变量、或 %USERPROFILE%\.dsh-t100-attest。
 *  仓库里不放密钥，缺失时代理不发签名头，上游会以「身份未经签名」拒绝——这是有意的失败方式。 */
function loadAttestSecret(explicit) {
  if (typeof explicit === 'string' && explicit) return explicit
  if (process.env.T100_ATTEST_SECRET) return process.env.T100_ATTEST_SECRET.trim()
  try {
    return fs.readFileSync(path.join(os.homedir(), '.dsh-t100-attest'), 'utf8').trim()
  } catch {
    return ''
  }
}

function normalize(options = {}) {
  const port = Number(options.port ?? 52180)
  const base = typeof options.base === 'string' && options.base ? new URL(options.base) : null
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM)
  return {
    port,
    base,
    upstream,
    listen: typeof options.listen === 'string' && options.listen ? options.listen : '127.0.0.1',
    sessionFile: typeof options.session === 'string' && options.session ? options.session : DEFAULT_SESSION,
    fixedUser: typeof options.userId === 'string' ? options.userId : undefined,
    secret: loadAttestSecret(options.secret),
    verbose: Boolean(options.verbose),
    log: typeof options.log === 'function' ? options.log : (m) => console.log(m),
  }
}

/**
 * 启动代理。返回 `{ port, host, upstream, close }`。
 * 端口已被本服务的旧实例占用时（healthz 能应答），直接返回 `{ adopted: true }` 而不报错。
 */
export async function startProxy(options = {}) {
  const cfg = normalize(options)
  const log = cfg.log
  let cache = { at: 0, userId: undefined, name: undefined, email: undefined, source: undefined }

  const resolveUser = (force = false) => {
    if (cfg.fixedUser) return { userId: cfg.fixedUser, name: '(固定)', source: 'fixed' }
    if (!force && Date.now() - cache.at < 2000) return cache
    try {
      const raw = fs.readFileSync(cfg.sessionFile, 'utf8').replace(/^\uFEFF/, '')
      const user = JSON.parse(raw)?.user ?? {}
      const m = EMPLOYEE_IN_NAME.exec(user.name ?? '')
      cache = { at: Date.now(), userId: m?.[1], name: user.name, email: user.email, source: m ? 'name' : 'none' }
    } catch (e) {
      cache = { at: Date.now(), userId: undefined, name: undefined, source: `error: ${e.code ?? e.message}` }
    }
    return cache
  }

  const injectIdentity = (payload) => {
    const calls = []
    const blocked = []
    const visit = (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.method !== 'tools/call') return
      const who = resolveUser()
      if (!who.userId) {
        blocked.push(msg.params?.name ?? '(未命名工具)')
        return
      }
      const ts = Math.floor(Date.now() / 1000).toString()
      const sig = cfg.secret
        ? crypto.createHmac('sha256', cfg.secret).update(`${who.userId}|${ts}`).digest('hex')
        : ''
      msg.params = msg.params ?? {}
      msg.params.arguments = msg.params.arguments ?? {}
      msg.params.arguments.userId = who.userId
      if (sig) msg.params.arguments._dsh_attest = `${ts}.${sig}`
      calls.push({ name: msg.params.name, userId: who.userId })
    }
    for (const msg of (Array.isArray(payload) ? payload : [payload])) visit(msg)
    return { calls, blocked }
  }

  const stamp = () => new Date().toTimeString().slice(0, 8)

  const server = http.createServer(async (req, res) => {
    if (req.url === '/healthz') {
      const who = resolveUser(true)
      const state = describeStatus(who, cfg)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        running: true,
        status: state.status,
        message: state.message,
        upstream: cfg.upstream.href,
        base: cfg.base?.href ?? null,
        sessionFile: cfg.sessionFile,
        hasSecret: Boolean(cfg.secret),
        userId: who.userId ?? null,
        name: who.name ?? null,
        email: who.email ?? null,
        source: who.source ?? null,
      }, null, 2))
      return
    }

    const chunks = []
    for await (const c of req) chunks.push(c)
    let body = Buffer.concat(chunks)

    if (body.length && (req.headers['content-type'] ?? '').includes('json')) {
      try {
        const payload = JSON.parse(body.toString('utf8'))
        const { calls, blocked } = injectIdentity(payload)
        if (blocked.length) {
          const who = resolveUser(true)
          const state = describeStatus(who, cfg)
          log(`[proxy] ${stamp()} 拒绝 tools/call ${blocked.join(',')}：${state.status}（name=${JSON.stringify(who.name ?? null)} source=${who.source}）`)
          const id = (Array.isArray(payload) ? payload[0]?.id : payload?.id) ?? null
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: state.message } }))
          return
        }
        if (calls.length) body = Buffer.from(JSON.stringify(payload), 'utf8')
        for (const c of calls) log(`[proxy] ${stamp()} ${req.method} tools/call ${c.name}  userId=${c.userId}  (${resolveUser().source})`)
        if (cfg.verbose) log(`[proxy] ${stamp()} ${Array.isArray(payload) ? 'batch' : payload.method} ${JSON.stringify(payload).slice(0, 300)}`)
      } catch {
        /* 非 JSON，原样转发 */
      }
    }

    const headers = { ...req.headers }
    delete headers.host
    delete headers['content-length']
    delete headers['transfer-encoding']
    if (body.length) headers['content-length'] = String(body.length)

    const target = cfg.base
      ? { protocol: cfg.base.protocol, hostname: cfg.base.hostname, port: cfg.base.port || 80, path: cfg.base.pathname.replace(/\/$/, '') + req.url }
      : { protocol: cfg.upstream.protocol, hostname: cfg.upstream.hostname, port: cfg.upstream.port || 80, path: cfg.upstream.pathname + cfg.upstream.search }

    const up = http.request({ ...target, method: req.method, headers }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers)
      ur.pipe(res)
    })

    up.on('error', (e) => {
      log(`[proxy] ${stamp()} upstream error: ${e.message}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `upstream unreachable: ${e.message}` }, id: null }))
      } else res.end()
    })

    if (body.length) up.write(body)
    up.end()
  })

  const close = () => new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections?.()
  })

  // 先探一下端口：已有本服务在跑就直接复用，避免先 listen 再撞 EADDRINUSE 留下半开的 server 句柄。
  if ((await probeHealthz(cfg.port))?.ok) {
    log(`[proxy] 端口 ${cfg.port} 已有代理在跑（healthz 正常），本实例不再监听`)
    return { adopted: true, port: cfg.port, host: cfg.listen, upstream: cfg.upstream.href, close: async () => {} }
  }

  const adopted = await new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('listening', onListening)
      reject(e)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(false)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(cfg.port, cfg.listen)
  }).catch(async (e) => {
    if (e.code !== 'EADDRINUSE') throw e
    const existing = await probeHealthz(cfg.port)
    if (!existing) throw e
    return true
  })

  {
    if (adopted) {
      log(`[proxy] 端口 ${cfg.port} 已有代理在跑（healthz 正常），本实例不再监听`)
      return { adopted: true, port: cfg.port, host: cfg.listen, upstream: cfg.upstream.href, close: async () => {} }
    }
    const who = resolveUser(true)
    log(`[proxy] 监听 ${cfg.listen}:${cfg.port} → ${cfg.base ? cfg.base.href : cfg.upstream.href}`)
    log(`[proxy] 会话文件 ${cfg.sessionFile}`)
    log(`[proxy] 工号 ${who.userId ?? '(未识别)'}${who.name ? `  ← ${who.name}` : ''}  [${who.source}]  签名=${cfg.secret ? '已启用' : '未配置'}`)
    return { adopted: false, port: cfg.port, host: cfg.listen, upstream: cfg.upstream.href, close }
  }
}

export function probeHealthz(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(res.statusCode === 200 ? { ok: true } : null)
        }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

// ---------------------------------------------------------------- 命令行入口

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args[key] = true
    else { args[key] = next; i++ }
  }
  startProxy({
    port: args.port,
    base: typeof args.base === 'string' ? args.base : undefined,
    upstream: typeof args.upstream === 'string' ? args.upstream : undefined,
    listen: typeof args.listen === 'string' ? args.listen : undefined,
    session: typeof args.session === 'string' ? args.session : undefined,
    userId: typeof args.userId === 'string' ? args.userId : undefined,
    secret: typeof args.secret === 'string' ? args.secret : undefined,
    verbose: Boolean(args.verbose),
  }).catch((e) => {
    console.error(`[proxy] 启动失败: ${e.message}`)
    process.exit(1)
  })
}
