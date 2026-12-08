# dsh-identity-proxy

DSH 插件：在 DSH 启动时把本机身份注入代理（默认 `127.0.0.1:52180`）跑起来，把当前登录人的工号签名后写进每次 T100 MCP 调用。

- 身份来源：`%USERPROFILE%\.bruc3van-dsh-desktop\enterprise\session.json` 的 `user.name` 前缀（`工号_姓名`）
- 签名：`_dsh_attest = "<ts>.<HMAC-SHA256(secret, "<工号>|<ts>")>"`
- 服务端：`/opt/t100-mcp/userid_guard.py` 验签；无签名的 `userId` 一律拒绝
- 日志：`%USERPROFILE%\.dsh-identity-proxy.log`

完整说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 不需要装 Node.js

代理的 HTTP 服务**直接跑在 DSH 自己的 Node 运行时里**（`config.mode` 默认 `auto`：先进程内启动，失败才回退到 `node.exe` 子进程）。因此客户机只要有 DSH Desktop Pro 即可，不必额外安装 Node.js。

## 签名密钥

仓库不含密钥。代理按以下顺序取 `T100_ATTEST_SECRET`（与 T100 服务端 `.env` 里同名变量一致）：

1. `--secret <值>`
2. 环境变量 `T100_ATTEST_SECRET`
3. 文件 `%USERPROFILE%\.dsh-t100-attest`（一行，权限建议仅本人可读）

三者都没有时代理仍会启动，但**不发签名头**，上游会返回「身份未经签名」——有意的失败方式，避免静默降级成「谁都能填工号」。

```powershell
# 手工验证（应返回 ok:true、你的工号、hasSecret:true）
Invoke-RestMethod http://127.0.0.1:52180/healthz
```

## 装不上 / 起不来时按这个顺序查

1. **日志**：`%USERPROFILE%\.dsh-identity-proxy.log`。插件每次加载、起代理、巡检失败都会写一行，先看最后 20 行。
2. **healthz**：`Invoke-RestMethod http://127.0.0.1:52180/healthz`。
   - 连不上 → 代理没起来，看日志里是「进程内启动失败」还是「找不到 node.exe」。
   - `ok:true` 但 `userId` 为空 → 会话里解析不出工号，检查 DSH 成员名是不是 `工号_姓名`。
   - `hasSecret:false` → 密钥没放到位（见上一节），调用会被服务端拒绝。
3. **端口被占**：`netstat -ano | findstr :52180`。若占用者是别的程序，在 profile 的 patch 里把 `port` 改成别的值，并同步改网关里 MCP 的地址。
4. **插件没被加载**：DSH 启动日志里搜 `dsh-identity-proxy`，应看到 `插件已加载：mode=auto port=52180 …`。
