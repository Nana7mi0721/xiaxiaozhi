# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-15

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

### 安全

- 登录凭据仅保存在本机 Magpie 的 `plugin-auth.json`
- 手机号使用 RSA 公钥加密后再提交到本地服务
- 本地接口使用 HMAC-SHA256 MAC 签名
- 日志不输出访问令牌、MAC 密钥、手机号或验证码

[0.1.0]: https://github.com/Nana7mi0721/xiaxiaozhi/releases/tag/v0.1.0
