# 严重度校准
- **High**：未授权读写/RCE/SQLi/认证或吊销绕过/加密校验缺失/WS 或副作用 GET CSRF/可直连利用链。
- **Medium**：需高权限或特定前置的越权、竞态覆盖、非致命 DoS、弱默认。
- 证实串链时调 `update_finding` 更新 `chainedFromIds`/`attackChainNote`/`cvssScore`/`exchangeIds`。
