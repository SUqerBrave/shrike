# JWT
- 固定算法白名单（禁 `none`、防 RS256→HS256）；查 `kid` 注入、`jku`/`x5u`、`jwk` 内联信任。
- 核对 `iss`/`aud`/`exp`/`sub` 与吊销 fail-open → [authnz_csrf](authnz_csrf.md)。
