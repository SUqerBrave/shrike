# AuthN/CSRF/Origin
- 禁凭函数名标 `ruled_out`：必核 GET/WS 升级（CSWSH）、有副作用 GET、缺 Origin 时 fail-open。
- 吊销/证书/策略加载：追调用方目录实参（防 `.join()` 双拼）及解析失败静默放行 → [severity](severity.md)。
