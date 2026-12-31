# RCE/命令注入
- 查 `exec`/`system`/`shell=True`/`sh -c`、无 shell 参数注入（`-` 选项）、SSTI/SpEL/`eval`、媒体管线。
- 留意 SSRF→内网执行（Redis/FastCGI）与反序列化链 → [ssrf_redirect](ssrf_redirect.md) · [xxe_deser](xxe_deser.md)。
