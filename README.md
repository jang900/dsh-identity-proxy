# dsh-identity-proxy

DSH 插件：在 DSH 启动时拉起本机身份注入代理（默认 `127.0.0.1:52180`），把当前登录人的工号签名后写进每次 T100 MCP 调用。

- 身份来源：`%USERPROFILE%\.bruc3van-dsh-desktop\enterprise\session.json` 的 `user.name` 前缀（`工号_姓名`）
- 签名：`_dsh_attest = "<ts>.<HMAC-SHA256(secret, "<工号>|<ts>")>"`
- 服务端：`/opt/t100-mcp/userid_guard.py` 验签；无签名的 `userId` 一律拒绝
- 日志：`%USERPROFILE%\.dsh-identity-proxy.log`

完整说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 签名密钥

仓库不含密钥。代理按以下顺序取 `T100_ATTEST_SECRET`（与 T100 服务端 `.env` 里同名变量一致）：

1. `--secret <值>`
2. 环境变量 `T100_ATTEST_SECRET`
3. 文件 `%USERPROFILE%\.dsh-t100-attest`（一行，权限建议仅本人可读）

三者都没有时代理仍会启动，但**不发签名头**，上游会返回「身份未经签名」——有意的失败方式，避免静默降级成「谁都能填工号」。

```powershell
# 手工验证
Invoke-RestMethod http://127.0.0.1:52180/healthz
```
