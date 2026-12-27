# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.0] - 2026-12-27

### 新增

- 厦大企业网页登录：本地登录页发起 PKCE 企业认证，跳转厦门大学统一身份认证，云端通过 `/callback` 或 `/relay` 回调至已登记的 `127.0.0.1:18500`–`18570` 端口后换取厦小智登录凭据；首次登录支持手机号绑定；换票后调用企业认证事务 `ack` 确认，避免会话约 60 秒后被云端回收
- 无需安装或启动厦小智客户端：新增 `backendMode`（`auto` / `local` / `remote`），`auto` 模式在本机无客户端运行时自动使用云端 `https://fxz.cmfj-ai.com`，且不再自动启动客户端
- 平台模型改为由插件使用 MAC 签名直连厦小智云端模型网关 `/v1/fxz/completions`，不再需要创建或维护本地 API 令牌，纯云端与本地客户端场景行为一致
- 签到钩子参考 WorkBuddy 插件实践：返回 `claimed`（含 `credit`）、`done`（含 `until`）、`ineligible`、`inactive` 等结果，网络/上游暂时异常改为抛出以触发 Magpie 的短退避重试；支持 Magpie 设置中的每日自动签到、签到时间、账号开关与立即签到
- 企业认证接口客户端：企业目录搜索、认证事务创建、claim、ack、短信绑定、结果查询、恢复与取消
- 新增 `remoteBackendURL`、`enterpriseBaseURL`、`enterpriseTenantKeyword`、`enterpriseTenantId` 配置项
- 插件图标替换为厦小智应用图标（PNG data URI 与 `icon.svg`）

### 移除

- 移除「自动启动厦小智」插件开关（`auto_start`）、`autoStartBackend`、`desktopPath` 配置与客户端自动启动/探测启动代码
- 移除本地 API Key 创建与 `/api/local/chat/*` 请求链路（`src/local-key.mjs`、`createApiKey`、`deleteApiKey`、`chatLocalStream`、`chatLocalBlock`、`localApiKeyName` 等）
- 将 `src/local-chat.mjs` 重命名为 `src/platform-chat.mjs` 并统一 `platform` 命名，移除仅内部使用的导出

### 变更

- 平台模型、余额、签到与登录接口统一支持本地/云端双后端；`backendMode: local` 下平台模型对话仍直连云端网关
- 登录页改为「厦大企业登录 / 短信验证码」双标签页
- `backendMode: auto` 仅探测本机已运行的客户端服务，未运行时回退云端；`local` 模式需用户手动启动客户端
- 统一错误兜底文案为中性「厦小智服务」，清理「本地令牌」与「短信登录」过时提示及 `auth.loader` 死代码，更新 Issue 模板与 `README.md`、`CONTRIBUTING.md`
- 插件要求 Node.js 20.4 或更高版本；测试总数调整为 100 项，覆盖企业登录、云端直连、签到与请求头最小化
- README 移除顶部 banner 插图，新增特别鸣谢（南强智枢词元服务平台）并同步当前功能、配置与测试说明

### 安全

- 企业登录使用 PKCE S256 与随机 `state`，回调固定为 `127.0.0.1` 本机端口；`/callback` 与 `/relay` 均严格校验本地 PKCE `state`，伪造或空白 `state` 一律拒绝（实测线上云端 `/relay` 回传 `state` 与本地 PKCE `state` 一致）
- 远端请求头最小化：`x-fxz-auth-refresh-token` 仅发送给本机回环后端；`/v1/fxz/completions` 不再发送 `x-fxz-auth-mac-key` 与刷新令牌明文头（云端 BFF 仍按实测要求保留 `x-fxz-auth-mac-key`）
- 远程后端与企业基址强制非回环地址使用 HTTPS；`backendURL` 仍要求显式 `allowRemoteBackend: true` 才允许远程主机
- 登录服务响应统一使用 `Connection: close`，关闭时立即清理空闲连接，修复固定回调端口复用下的 Keep-Alive 跨会话串台与测试死锁
- 清理「本地访问令牌」残留提示与 `state.localKeys` 死代码，错误码更新为 `PLATFORM_AUTH_INVALID`
- 云端接口请求统一携带桌面客户端请求头，凭据仍只保存在 Magpie 本地

### 修复

- 云端平台模型请求补齐 `x-install-id`，非流式请求增加 60 秒兜底超时
- 企业 OAuth 回调增加并发互斥、事务快照与取消信号透传
- 修复企业短信 `allowMissingData` 透传
- 企业登录不再吞掉凭据验证 401，补充短信发送冷却表容量清理与登录页占位符安全替换

## [0.1.0] - 2026-12-16

### 新增

- 厦小智 Magpie Provider（`xiaxiaozhi`）与本地反代入口
- 本机厦小智登录态读取与短信验证码登录（本地 `127.0.0.1` 回环登录页）
- 平台模型（`aq-gateway-*`）本地聊天链路，支持流式、非流式、图片输入与会话上下文
- 个人套餐模型（`lingxi-hangyan-*`）直连，支持流式、工具调用与凭证 401 自动刷新
- 动态模型目录读取与 23 个内置回退模型
- 每日新人福利 / 每日福利签到：状态判断、同日互斥、并发锁与上海时区次日零点重置
- 余额与用量展示：活动赠送算力、月度 Token 额度、个人套餐算力豆
- 本地服务自动探测与 `--hidden` 自动启动
- 自动创建并维护名为 `Magpie 插件` 的本地令牌
- 插件调试日志、CI 测试与完整仓库文档

### 修复

- 修复流式响应取消时的 `ReferenceError`，确保上游 SSE reader 被正确释放
- 收紧杭研网关与本地后端地址边界：仅允许同源 HTTPS 杭研网关与回环后端（远程后端需显式开启 `allowRemoteBackend`）
- 流式请求、本地令牌创建、杭研 Token 刷新与短信登录增加单飞锁/并发锁，避免重复创建令牌或并发重入
- 修复 `ensureRunning` 共享取消信号导致并发请求被连坐取消的问题
- 每次聊天请求实时读取 `getAuth` 凭据，支持 `auth.refresh` 热更新
- 修复秒级 `expires` 归一化、MAC 请求头构造、租户列表无效匹配、跨平台客户端路径生成
- 平台模型保留 `reasoning_content`，工具续轮不再重复发送上一条用户消息
- 签到幂等键改为北京时间自然日，余额缓存增加并发去重、过期清理与容量上限
- 修复单飞锁在调用方取消时提前释放的问题，并为本地令牌后台创建补上未处理拒绝保护
- 修复健康检查轮询的监听器清理，并拦截已中止请求的后台单飞任务
- 日志与错误信息新增手机号脱敏，清理未使用代码并同步 Magpie 动态开关

### 安全

- 登录凭据仅保存在本机 Magpie 的 `plugin-auth.json`
- 手机号使用 RSA 公钥加密后再提交到本地服务
- 本地后端默认仅允许回环主机，杭研网关限定同源 HTTPS 并校验路径
- 本地接口使用 HMAC-SHA256 MAC 签名
- 日志与错误摘要不输出访问令牌、MAC 密钥、手机号或验证码

[Unreleased]: https://github.com/Nana7mi0721/xiaxiaozhi/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Nana7mi0721/xiaxiaozhi/releases/tag/v0.2.0
[0.1.0]: https://github.com/Nana7mi0721/xiaxiaozhi/releases/tag/v0.1.0
