/**
 * 用户可见提示文案的唯一出处。
 *
 * 设计目标：任何人都能用一句话判断该找谁，不需要读代码。
 *  --- 状态码 ----------- 何时出现 ------------------------------------ 该找谁 -------------
 *  not_started        代理没起来（端口不可达）                        重启 DSH；不行找管理员
 *  no_employee_no     代理起来了，但解析不出工号                      管理员（核对工号/会话名称）
 *  no_secret          工号有了，但没有签名密钥                        管理员（下发密钥）
 *  ready              一切正常                                        -
 *
 * 「未启动」这一条代理自己打不出来（它不在），所以由插件日志、巡检脚本、
 * 排查文档共用这一个函数，保证三处说法一字不差。
 */

export const STATUS = {
  NOT_STARTED: 'not_started',
  NO_EMPLOYEE_NO: 'no_employee_no',
  NO_SECRET: 'no_secret',
  READY: 'ready',
}

/** 代理不在时给用户看的话。 */
export function notRunningMessage(port = 52180) {
  return `dsh-identity-proxy 未启动：本机 127.0.0.1:${port} 上没有身份注入代理，T100 工具不可用。请重启 DSH 客户端；若仍不行，请联系管理员。`
}

/** 代理在跑时，按状态给出明确提示。 */
export function describeStatus(who, cfg) {
  const port = cfg?.port ?? 52180
  if (!who?.userId) {
    const shown = who?.name ? `（当前 name=「${who.name}」）` : ''
    return {
      status: STATUS.NO_EMPLOYEE_NO,
      message: `dsh-identity-proxy 已启动（端口 ${port}），但工号没拿到：登录会话里的名称不是「工号_姓名」格式${shown}，无法签名。请联系管理员核对工号。`,
    }
  }
  if (!cfg?.secret) {
    return {
      status: STATUS.NO_SECRET,
      message: `dsh-identity-proxy 已启动，工号 ${who.userId} 已识别，但缺少签名密钥（%USERPROFILE%\\.dsh-t100-attest），服务端会以「身份未经签名」拒绝。请联系管理员下发密钥。`,
    }
  }
  return {
    status: STATUS.READY,
    message: `dsh-identity-proxy 已启动，工号 ${who.userId} 已识别，签名已启用。`,
  }
}
