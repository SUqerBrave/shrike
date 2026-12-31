# OAuth/OIDC
- `redirect_uri` 精确匹配；`state` 绑定会话；PKCE 与一次性 `code`。
- ID Token `iss`/`aud`/`azp`/`nonce`/`exp` → [jwt_auth](../patterns/jwt_auth.md)；JWKS 白名单 → [ssrf_redirect](../patterns/ssrf_redirect.md)。
