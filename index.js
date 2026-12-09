/**
 * dsh-identity-proxy —— 让「当前登录工号」自动跟着每次 T100 MCP 调用走。
 *
 * 为什么需要它：DSH 的 MCP 配置只能带静态 header，模型填的 userId 无法证明身份。
 * 这个插件在 DSH 启动时把本地身份注入代理（默认 127.0.0.1:52180）跑起来，代理从
 * %USERPROFILE%\.bruc3van-dsh-desktop\enterprise\session.json 读出「工号_姓名」
 * 前缀，用共享密钥签名后注入 tools/call 的 arguments：
 *
 *     userId       = "00000"
 *     _dsh_attest  = "<ts>.<HMAC-SHA256(secret, "00000|<ts>")>"
 *
 * 服务端 userid_guard.py 验签通过才放行；对话里声明的工号没有签名，一律拒绝。
 *
 * 启动方式（config.mode，默认 auto）：
 *   inprocess —— 直接在 DSH 的 Node 运行时里起 HTTP 服务（**不需要系统装 Node.js**，推荐）
 *   child     —— 用 node.exe 子进程（需要系统 Node，或用 ELECTRON_RUN_AS_NODE 复用 DSH 本体）
 *   auto      —— 先 inprocess，失败再 child
 *
 * 安装后无需任何人手工操作：开机 → DSH 启动 → 插件起代理 → 调用可用。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describeStatus, notRunningMessage } from './lib/messages.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROXY_SCRIPT = path.join(HERE, 'lib', 'proxy.mjs')
const LOG_FILE = path.join(os.homedir(), '.dsh-identity-proxy.log')
const HEALTH_INTERVAL_MS = 15_000

export const name = 'dsh-identity-proxy'

function log(message) {
  try {
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${message}\n`)
  } catch {
    /* 日志失败不影响主流程 */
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

const SECRET_FILE = process.env.DSH_ATTEST_FILE
  ? path.resolve(process.env.DSH_ATTEST_FILE)
  : path.join(os.homedir(), '.dsh-t100-attest')

/** 从身份服务拉签名密钥（内网 HTTP，纯文本）。失败返回 null，不抛。 */
export function fetchSecret(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve(body.trim() || null))
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

/**
 * 按优先级取签名密钥：config.secret → T100_ATTEST_SECRET 环境变量 →
 * %USERPROFILE%\.dsh-t100-attest → 从身份服务拉取（拉到后落盘，下次离线可用）。
 * 返回 { secret, source }。
 */
export async function resolveSecret(config, secretUrl, log) {
  const explicit = typeof config.secret === 'string' ? config.secret.trim() : ''
  if (explicit) return { secret: explicit, source: 'config' }

  const fromEnv = (process.env.T100_ATTEST_SECRET ?? '').trim()
  if (fromEnv) return { secret: fromEnv, source: 'env' }

  try {
    if (existsSync(SECRET_FILE)) {
      const fromFile = readFileSync(SECRET_FILE, 'utf8').trim()
      if (fromFile) return { secret: fromFile, source: 'file' }
    }
  } catch (e) {
    log(`读 ${SECRET_FILE} 失败: ${e.message}`)
  }

  if (secretUrl) {
    const fetched = await fetchSecret(secretUrl)
    if (fetched) {
      try {
        writeFileSync(SECRET_FILE, `${fetched}\n`, { mode: 0o600 })
        log(`已从 ${secretUrl} 取到签名密钥并缓存到 ${SECRET_FILE}`)
      } catch (e) {
        log(`签名密钥已取到，但写 ${SECRET_FILE} 失败: ${e.message}（本次仍可用）`)
      }
      return { secret: fetched, source: `url:${secretUrl}` }
    }
    log(`从 ${secretUrl} 取签名密钥失败（网络不通或端点未部署）`)
  }

  return { secret: '', source: 'none' }
}

/** 找 node.exe：显式配置 → PATH → DSH 本体（ELECTRON_RUN_AS_NODE）→ 常见安装位置。 */
export function resolveNode(explicit) {
  if (typeof explicit === 'string' && explicit.trim() && existsSync(explicit.trim())) return explicit.trim()

  const fromPath = []
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    fromPath.push(path.join(dir, 'node.exe'))
  }
  const common = [
    path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'nodejs', 'node.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Volta', 'bin', 'node.exe'),
    path.join(process.env.APPDATA ?? '', 'nvm', 'node.exe'),
    path.join(process.env.NVM_SYMLINK ?? '', 'node.exe'),
  ]
  for (const candidate of [...fromPath, ...common]) {
    if (candidate && existsSync(candidate) && /node\.exe$/i.test(candidate)) return candidate
  }
  if (/node(\.exe)?$/i.test(process.execPath)) return process.execPath
  return null
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) {
    log('已禁用（config.enabled=false），不启动代理')
    return
  }
  if (!existsSync(PROXY_SCRIPT)) {
    log(`找不到代理脚本 ${PROXY_SCRIPT}，跳过`)
    return
  }

  const port = Number(config.port ?? 52180)
  const base = String(config.base ?? 'http://10.188.199.22:3000')
  const secretUrl = String(config.secretUrl ?? 'http://10.188.199.22:8899/identity/secret')
  let secret = typeof config.secret === 'string' ? config.secret.trim() : ''
  let secretSource = secret ? 'config' : ''
  const listen = String(config.listen ?? '127.0.0.1')
  const mode = String(config.mode ?? 'auto')

  let child = null
  let inproc = null
  let stopped = false
  let timer = null
  let ensuring = false

  const startInProcess = async () => {
    const mod = await import(pathToFileURL(PROXY_SCRIPT).href)
    const handle = await mod.startProxy({
      port, base, listen,
      ...(secret ? { secret } : {}),
      ...(config.userId ? { userId: String(config.userId) } : {}),
      log: (m) => log(m),
    })
    inproc = handle
    log(`代理已在进程内启动 port=${port} base=${base}${handle.adopted ? '（复用已在跑的本服务）' : ''}`)
    return handle
  }

  const startChild = () => {
    const nodePath = resolveNode(config.nodePath)
    if (!nodePath) {
      log('找不到 node.exe，且 inprocess 模式失败；请在插件 config 里指定 nodePath')
      return false
    }
    const args = [PROXY_SCRIPT, '--port', String(port), '--base', base, '--listen', listen]
    if (secret) args.push('--secret', secret)
    if (config.userId) args.push('--userId', String(config.userId))
    try {
      const fd = openSync(LOG_FILE, 'a')
      child = spawn(nodePath, args, {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        detached: false,
        cwd: HERE,
      })
      child.on('exit', (code, signal) => {
        log(`代理子进程退出 code=${code} signal=${signal}`)
        child = null
      })
      child.on('error', (e) => log(`代理子进程启动失败: ${e.message}`))
      log(`代理已用子进程启动 pid=${child.pid} node=${nodePath} port=${port}`)
      return true
    } catch (e) {
      log(`代理子进程启动异常: ${e.message}`)
      child = null
      return false
    }
  }

  const ensure = async () => {
    if (stopped || ensuring) return
    ensuring = true
    try {
      const health = await probeHealthz(port)
      if (health?.ok) return

      if (!secret) {
        const found = await resolveSecret(config, secretUrl, log)
        secret = found.secret
        secretSource = found.source
        log(secret
          ? `签名密钥来源=${secretSource}`
          : '没有可用的签名密钥（config/env/文件/身份服务都没有）：T100 会以「身份未经签名」拒绝，请联系管理员下发密钥')
      }

      if (mode === 'child') {
        startChild()
      } else {
        try {
          await startInProcess()
        } catch (e) {
          log(`进程内启动失败: ${e.message}${e.code ? ` (${e.code})` : ''}；回退到子进程`)
          startChild()
        }
      }

      await new Promise((r) => setTimeout(r, 1500))
      const again = await probeHealthz(port, 3000)
      if (again?.ok) {
        // 直接沿用代理自己算出的状态文案，保证日志、healthz、工具报错三处说法一致
        log(`dsh-identity-proxy ${again.message ?? `已启动，userId=${again.userId ?? '(未识别)'}`}`)
      } else {
        log(notRunningMessage(port))
      }
    } finally {
      ensuring = false
    }
  }

  const start = () => {
    void ensure()
    timer = setInterval(() => void ensure(), HEALTH_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const stop = () => {
    stopped = true
    if (timer) clearInterval(timer)
    timer = null
    if (child) {
      try { child.kill() } catch { /* 已退出 */ }
      child = null
    }
    if (inproc && typeof inproc.close === 'function') {
      void Promise.resolve(inproc.close()).catch(() => {})
      inproc = null
    }
    log('代理已停止')
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      start()
      return stop
    })
  } else {
    start()
    if (typeof ctx.on === 'function') ctx.on('dispose', stop)
  }

  log(`dsh-identity-proxy 插件已加载（插件自身正常，随后拉起代理）：mode=${mode} port=${port} base=${base} execPath=${process.execPath}`)
}

export default apply
