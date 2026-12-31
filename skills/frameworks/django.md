# Django
- 缺失 `permission_classes` / `get_queryset` 归属（IDOR/BFLA）；`@csrf_exempt` → [authnz_csrf](../patterns/authnz_csrf.md)。
- `raw()`/`extra()` → [sql_injection](../patterns/sql_injection.md)；`mark_safe`/SSTI → [xss_browser](../patterns/xss_browser.md)；`MEDIA_ROOT` → [path_and_chain](../patterns/path_and_chain.md)。
