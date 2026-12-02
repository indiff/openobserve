[config_mod](./src\config\src\config\mod.rs)
**需要同步调整，但不需要重构其他业务代码。**目前 mod.rs 中使用了 9998、9999，但 DB_SCHEMA_VERSION 仍为 178：已有数据库若版本也是 178，会跳过升级，导致新字段未创建；相关版本检查也会失败。

[table_mod](./src\infra\src\table\migration\mod.rs)

迁移文件名不要随编号一起改：数据库通过迁移名称记录执行历史，尤其是已经部署过时。编号记录在 mod.rs 的检查表中