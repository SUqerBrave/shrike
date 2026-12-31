# XXE/反序列化
- 禁不可信 `pickle`/`yaml.load`/`ObjectInputStream`/多态 JSON；XML 禁 DTD/外部实体/XInclude。
- 限递归深度与分配大小；可达 RCE → [rce_cmd](rce_cmd.md) · [severity](severity.md)。
