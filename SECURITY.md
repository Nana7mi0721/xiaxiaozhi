# 安全说明

## 支持范围

| 版本 | 支持安全更新 |
| --- | --- |
| 0.2.x | ✅ |
| 0.1.x | ✅ |

## 凭据与隐私

厦小智插件会把登录凭据保存在本机 Magpie 的数据目录中（`plugin-auth.json`），不会写入厦小智客户端数据库，也不会发送到第三方服务。

插件日志只记录脱敏后的请求路径、状态码与错误摘要，不输出访问令牌、MAC 密钥、刷新令牌、手机号或短信验证码；错误摘要中的 11 位手机号同样会被脱敏。

本地后端地址默认只允许回环主机（`127.0.0.1`、`localhost`、`::1`），杭研个人套餐网关固定为同源 HTTPS 地址。除非显式开启 `allowRemoteBackend`，否则远程 `backendURL` 会被拒绝并回退到默认地址。

企业 OAuth 回调（`/callback` 与云端 `/relay`）都严格校验随机 `state` 必须与本地 PKCE `state` 一致，伪造或空白 `state` 会被拒绝。远端请求默认不发送 `x-fxz-auth-refresh-token`，云端平台模型网关 `/v1/fxz/completions` 不发送 `x-fxz-auth-mac-key` 与刷新令牌明文头；仅在云端 BFF 接口按服务端要求保留 `x-fxz-auth-mac-key`。

如果怀疑凭据泄露，请立即：

1. 在 Magpie 中退出并重新登录厦小智账号。
2. 如涉及 GitHub 账号或其他平台凭据，同步轮换相关密钥。

## 报告漏洞

请勿在公开 Issue 中披露漏洞细节、访问令牌、MAC 密钥、手机号或数据库文件。

请通过 GitHub 私密漏洞报告提交：

https://github.com/Nana7mi0721/xiaxiaozhi/security/advisories/new

报告时请尽量附上：

- 受影响版本与复现步骤
- 预期行为与实际行为
- 已脱敏的日志或错误信息
- 可能的影响范围

我会在确认后尽快回复并协调修复与披露时间。
