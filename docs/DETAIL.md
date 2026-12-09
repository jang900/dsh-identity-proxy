# T100 身份代理

把「当前登录人是谁」从对话里挪回登录会话。

## 它解决什么

T100 的 MCP 服务要求每次调用带 `userId`（工号）。如果这个值由模型填，就等于让对话里说一句话来决定身份——任何人说「我是 00000」都能过。

本插件在 DSH 启动时拉起一个本机代理（默认 `127.0.0.1:52180`）。代理从 DSH 的登录会话文件读出工号，用共享密钥签名，随请求一起发走：

```
userId      = "00000"                                 ← 来自 session.json 的「工号_姓名」前缀
_dsh_attest = "<ts>.<HMAC-SHA256(secret, "00000|<ts>")>"
```

服务端 `userid_guard.py` 验签通过才放行。**对话里声明的工号没有签名，一律被拒。**

## 安装后发生什么

1. DSH 启动 → 插件 `apply()` 执行
2. 探测 `node.exe` → 探测 52180 端口是否已有代理
3. 没有就拉起 `lib/proxy.mjs`，每 15 秒巡检一次，进程掉了自动重启
4. DSH 退出时一并收掉

日志写在 `%USERPROFILE%\.dsh-identity-proxy.log`。

## 前置条件

- MCP 地址必须指向本机代理：`http://127.0.0.1:52180/mcp/t100_all`（由企业管理后台统一下发）
- DSH 成员名必须是 `工号_姓名`（例：`00000_示例`），否则代理解析不出工号
- 本机装了 Node（插件用 `where.exe node` 自动定位，也可在 config 里写死 `nodePath`）

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `52180` | 代理监听端口 |
| `base` | `http://10.188.199.22:3000` | 上游 MCPHub 地址，按请求路径原样转发 |
| `listen` | `127.0.0.1` | 监听地址，保持回环即可 |
| `secret` | 空 | 验签密钥；空则依次读环境变量 `T100_ATTEST_SECRET`、`%USERPROFILE%\.dsh-t100-attest`、内置默认值 |
| `nodePath` | 空 | `node.exe` 绝对路径，空则自动探测 |
| `enabled` | `true` | 置 `false` 可临时停用 |

## 限制

- **代理必须跑起来**：它没启动时，所有 T100 MCP 调用都会因为「身份未经签名」被拒——这是刻意设计，宁可不可用也不接受无签名身份。
- 签名密钥是共享的、且本机可读，因此能防「对话里随口声称的身份」，防不住拿到本机管理员权限后手工伪造。
- 只覆盖 `tools/call` 的 `arguments`，`tools/list` 等只读方法原样透传。
- SSE 流式响应不做重试（无法在不破坏流的前提下回看内容），只对普通 JSON 响应判断是否为「签名失效」。
## 启动方式（0.2.0 起）

`config.mode` 三选一，默认 `auto`：

| 值 | 行为 | 适用 |
|---|---|---|
| `auto` | 先进程内起服务，失败再回退 `node.exe` 子进程 | 默认，客户机无需装 Node.js |
| `inprocess` | 只在 DSH 的 Node 运行时里起 | 想彻底禁用子进程 |
| `child` | 只用 `node.exe` 子进程 | 排查进程内冲突时 |

进程内模式的代价：代理与 DSH 共享事件循环（代理只做转发和 HMAC，开销可忽略）；DSH 退出时代理随进程结束。
端口已被同一代理占用（healthz 正常）时不会报错，直接复用。

## 密钥新鲜度（0.2.3 起）

| 时机 | 动作 |
|---|---|
| 插件加载 | 先与 `secretUrl` 对指纹，远端不同就覆盖 `%USERPROFILE%\.dsh-t100-attest`，再拉代理 |
| 每次签名前 | 按文件 mtime 热加载；管理员换密钥后不需要重启 DSH |
| 上游回 `need_user_id` / `attest-mismatch` | 立即向 `secretUrl` 取新密钥、重签、重试一次 |
| 远端不可达 | 静默沿用本地值，只在日志留一行 |

`/healthz` 额外暴露 `secretSource`（`flag` / `env` / `file` / `remote` / `none`）、`secretFingerprint`（sha256 前 16 位）、`secretUpdatedAt`、`secretSyncError`。