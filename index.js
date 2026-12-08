/**
 * dsh-identity-proxy —— 让「当前登录工号」自动跟着每次 T100 MCP 调用走。
 *
 * 为什么需要它：DSH 的 MCP 配置只能带静态 header，模型填的 userId 无法证明身份。
 * 这个插件在 DSH 启动时拉起一个本机代理（默认 127.0.0.1:52180），代理从
 * %USERPROFILE%\.bruc3van-dsh-desktop\enterprise\session.json 读出「工号_姓名」
 * 前缀，用共享密钥签名后注入 tools/call 的 arguments：
 *
 *     userId       = "00000"
 *     _dsh_attest  = "<ts>.<HMAC-SHA256(secret, "00000|<ts>")>"
 *
 * 服务端 userid_guard.py 验签通过才放行；对话里声明的工号没有签名，一律拒绝。
 *
 * 安装后无需任何人手工操作：开机 → DSH 启动 → 插件拉起代理 → 调用可用。
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, openSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** 探测 node.exe：DSH 可能跑在 Electron 里，不能直接用 process.execPath。 */
function resolveNode(explicit) {
  if (typeof explicit === 'string' && explicit.trim() && existsSync(explicit.trim())) {
    return explicit.trim()
  }
  try {
    const out = execFileSync('where.exe', ['node'], { encoding: 'utf8', timeout: 5000 })
    for (const line of out.replace(/\r\n/g, '\n').split('\n')) {
      const p = line.trim()
      if (p && /node\.exe$/i.test(p) && existsSync(p)) return p
    }
  } catch {
    /* where.exe 不可用或没装 node */
  }
  if (/node(\.exe)?$/i.test(process.execPath)) return process.execPath
  return null
}

function healthz(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve({ ok: res.statusCode === 200 })
        }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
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
  const base = String(config.base ?? 'http://mcphub.example.internal:3000')
  const secret = typeof config.secret === 'string' ? config.secret : ''
  const listen = String(config.listen ?? '127.0.0.1')
  const nodePath = resolveNode(config.nodePath)
  if (!nodePath) {
    log('找不到 node.exe（装 Node 或在插件 config 里指定 nodePath），跳过')
    return
  }

  let child = null
  let stopped = false
  let timer = null
  let ensuring = false

  const spawnProxy = () => {
    if (stopped) return
    const args = [PROXY_SCRIPT, '--port', String(port), '--base', base, '--listen', listen]
    if (secret) args.push('--secret', secret)
    try {
      const fd = openSync(LOG_FILE, 'a')
      child = spawn(nodePath, args, {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        detached: false,
        cwd: HERE,
      })
      child.on('exit', (code, signal) => {
        log(`代理退出 code=${code} signal=${signal}`)
        child = null
      })
      child.on('error', (e) => log(`代理启动失败: ${e.message}`))
      log(`代理已启动 pid=${child.pid} port=${port} base=${base}`)
    } catch (e) {
      log(`代理启动异常: ${e.message}`)
      child = null
    }
  }

  const ensure = async () => {
    if (stopped || ensuring) return
    ensuring = true
    try {
      const health = await healthz(port)
      if (health === null) {
        spawnProxy()
        await new Promise((r) => setTimeout(r, 1500))
        const again = await healthz(port, 3000)
        log(again
          ? `代理就绪 userId=${again.userId ?? '(未识别)'} source=${again.source ?? '-'}`
          : '代理未就绪')
      } else if (health.ok && !health.userId) {
        log('代理在跑，但会话里解析不出工号（成员名是否已按「工号_姓名」设置？）')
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

  log(`插件已加载：node=${nodePath} script=${PROXY_SCRIPT}`)
}

export default apply
