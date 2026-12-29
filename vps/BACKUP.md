# 整库备份与隔离恢复

日常维护任务把增量副本和业务数据放在同一实例。另用以下工具生成可移出实例的完整归档，覆盖业务表、审计、会话、附件、报表与库内备份。备份成功不等于异地副本已经送达。

## 前提

- 在来源库所在机器备份，在独立演练机恢复。两台机器都需支持 `--env-file-if-exists` 的 Node.js 22 或以上版本、与 PostgreSQL 17 或更高版本服务端匹配的客户端工具和 GnuPG 2。确保 `pg_dump`、`pg_restore`、`gpg` 在执行账号的 PATH 中。在各自独立的新版仓库根目录先执行 `npm --prefix vps ci --omit=dev`。
- 备份和恢复只接受回环地址、无查询参数的 PostgreSQL URL。口令中的特殊字符按 URL 规则编码。运行前核对 shell 中已导出的同名变量，它们优先于配置文件。
- **仅在来源库开通备份权限时**，由数据库管理员确认实例和库名后执行 `psql -X -v ON_ERROR_STOP=1 -d erp -f vps/sql/grant-backup.sql`，将 `erp` 换成已迁移的实际业务库名。新账号通过 `\password erp_backup` 设置独立密码。脚本会写入授权，允许重复执行，已有账号不必重设口令。备份账号可以读取全部业务行及私有媒体，不得交给 API 或小程序。若新增由其他角色拥有的对象，备份前再次核对授权。
- 用 [备份配置模板](.env.backup.example) 配置仅备份进程可读的 `vps/.env.backup`，权限 `0600`。输出目录归当前系统账号持有，权限 `0700`。放在代码目录以外的独立磁盘。本机隔离试验可用被 Git 忽略的 `.local/`。
- 用 `openssl rand -hex 32` 分别生成两份不同的值。独立托管归档口令和清单认证密钥，记录每份备份对应的密钥版本。轮换后保留旧密钥直至无需恢复相应归档。切勿把密钥和备份一起复制或写入命令历史。
- 另行保存 PostgreSQL 集群角色创建方式、独立凭据、数据库级授权、API 配置、对应代码版本和部署配置。整库归档不包含系统级账号和这些文件。

## 生成与复核

**从 `138baf4` 升级时，在新版目录用备份账号连接仍处于旧版的库，先生成并复核归档，暂不迁移。** 该旧版没有下列命令。普通 `pg_dump -Fc` 文件无法直接交给 `restore:test` 或 `upgrade:test`。若只剩普通备份，保留原件，先按原流程在隔离实例恢复并核实，再从该副本生成新版归档。

```sh
npm --prefix vps run backup
# 用 BACKUP_DIR 和输出的 folder 拼成实际路径，在当前终端设置 ARCHIVE_DIR
ARCHIVE_DIR='/备份根目录/本次归档目录名'
npm --prefix vps run backup:verify -- "$ARCHIVE_DIR"
```

写入时使用独立只读登录，拒绝应用、所有者及管理员账号。同一可重复读快照供行摘要和 `pg_dump -Fc` 使用，持有共享迁移锁。普通业务可继续提交，晚于快照的记录留到下次备份。逐表扫描和排序需要读取全部业务行和附件，宜在低峰期运行并为数据库临时文件预留空间。

每个成功目录含两份权限为 `0600` 的文件。

| 文件 | 核对内容 |
| --- | --- |
| `database.dump.gpg` | 由 GnuPG 对 PostgreSQL 自定义归档流进行对称加密。目录中没有明文数据库副本。 |
| `manifest.json` | 经过认证的清单，含库名摘要、所有者、时间、归档长度及摘要、表名、行数、行内容摘要、媒体统计、迁移历史摘要。清单本身未加密，按敏感文件保管。 |

写完并且能完整解密、离线解析后才发布新目录。复核命令先验证清单与密文，再解密到 `pg_restore` 离线解析器，不连接数据库。只交付完整目录，复制到独立存储后将 `ARCHIVE_DIR` 改为副本的绝对路径，再运行 `backup:verify`。复核机的 `vps/.env.backup` 只需对应的两把归档密钥，无需来源库凭据。命令不会上传或轮转已有备份。

## 在独立实例演练

**手工检查演练库时单独配置连接。** `doctor` 读取 `vps/.env` 中的 `DATABASE_URL`，`migrate:status` 读取 `vps/.env.migration` 中的 `MIGRATION_DATABASE_URL`。两者都不读取 `vps/.env.restore`。只在无正式凭据的隔离目录和终端中运行，分别指向该副本的应用账号和迁移账号。勿将演练管理员凭据交给 API。

1. 使用可信归档和新版恢复工具，保留快照对应的业务代码。准备与正式服务隔离的实例，PostgreSQL 主版本不得低于来源库。禁止真实客户连接、外发任务和维护定时器。归档内含原会话和敏感业务数据，即使在演练库也必须限制访问。只在这台隔离机器上提供演练管理员凭据。
   对比查询性能和列表顺序前，分别在来源库和演练库核对排序规则。可用下列只读查询检查，另应使用相同的排序提供方和版本。文本顺序、大小写处理和查询开销会受这些设置影响，即使归档行摘要完全匹配也可能不同。

   ```sql
   SELECT pg_encoding_to_char(encoding) AS encoding, datcollate, datctype, datlocprovider, datcollversion
   FROM pg_database WHERE datname = current_database();
   ```

2. 参照[角色初始化脚本](sql/init-roles.sql)的角色和成员授权部分，建立同名的应用、迁移和服务角色，包括 `anon` 和 `authenticated`。预建 `erp_backup` 角色以便还原对象授权。口令独立设置。演练库的所有者角色名须与来源库一致，库名须与来源库不同且以 `_test` 结尾。授予应用账号 CONNECT。空库不执行迁移或备份授权脚本。以下示例适用于已创建上述角色且默认排序配置与来源相同的隔离实例。若来源使用 libc 的 `C` 排序而演练机默认不同，可在建库语句中显式指定 `TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`。

```sql
CREATE DATABASE erp_recovery_test OWNER erp_migration;
REVOKE CONNECT, TEMPORARY ON DATABASE erp_recovery_test FROM PUBLIC;
GRANT CONNECT ON DATABASE erp_recovery_test TO erp_app;
```

3. 按[恢复配置模板](.env.restore.example)配置权限为 `0600` 的 `vps/.env.restore`。填写对应的两把归档密钥，`RESTORE_TEST_DATABASE_URL` 使用隔离实例的 PostgreSQL 超级用户连接目标空库，以保留原对象所有者和授权。将 `ARCHIVE_DIR` 设为演练机上归档目录的绝对路径。库内不应有其他连接。临时盘至少容纳一份密文，数据库盘还需容纳解压后的数据、索引、排序与事务日志。
4. 执行下列命令。它先将密文复制到私有、无目录项的临时文件，验证并离线解析，再连接目标。空库检查通过后才以单事务执行 `pg_restore`，不带清库或建库选项。恢复后重新计算全部业务表行数与摘要、表所有者、媒体和迁移历史。只有 `restored` 与 `matched` 均为 true 才表示本次比对通过。

```sh
npm --prefix vps run restore:test -- "$ARCHIVE_DIR"
```

5. 如已恢复后发现不一致，保留演练库定位差异，换新空库重试。用快照对应的业务版本构建并核实账号权限、库存、销售退款和附件下载。若该版提供 `doctor`，使用同版检查。`138baf4` 没有此命令，新版就绪检查留到副本升级后执行。按恢复计划处置演练库和临时凭据。
6. 生产切换另行安排维护窗口，确认快照时间之后的新增业务处理方案、旧库保留、访问权限及回退步骤。此命令没有生产覆盖模式。

## 用旧版备份预演新版升级

`restore:test` 用于核对原版恢复。`upgrade:test` 从**另一个空库**开始，先完整恢复并比对，再在同一副本执行新版本的增量迁移。只选后者就能一次完成两步。保留原始备份、对应版本代码和单独的回滚方案。命令不会启动 HTTP 监听、维护任务或向微信发送请求。

1. 完成[隔离演练](#在独立实例演练)的第 1 至 3 步。在 `vps/.env.restore` 中取消注释并填写 `TEST_MIGRATION_DATABASE_URL` 和 `TEST_DATABASE_URL`，分别使用隔离库所有者和应用登录。它们与 `RESTORE_TEST_DATABASE_URL` 必须使用不同的账号和独立口令，主机、端口和库名完全一致。脚本不会回退到正式服务环境变量。
2. 编译新版运行目录，在隔离机传入已核实来源的旧版备份目录。

```sh
npm --prefix vps run build
npm --prefix vps run upgrade:test -- "$ARCHIVE_DIR"
```

3. 先核对退出码为 0，再核对报告。输出中的 `tables`、`rows`、`media` 属于旧快照，`previousMigrations` 是原有迁移数，`applied` 是此次追加数。新库表数和迁移总数分别见 `current.tables`、`current.migrations`。

| 报告字段 | 通过条件 |
| --- | --- |
| `restored`、`matched` | 先恢复到空库，逐表与认证清单比对通过 |
| `originalDataMatched` | 新版仍包含每张原表及其原有列。按原列投影的排序行摘要、行数、表所有者和附件均相同。迁移表单独核对全部原记录，再核对追加记录 |
| `applicationReady` | 以演练应用账号核对角色、必要授权、读写状态和新版迁移摘要 |

允许新增表、回填新列。若升级设计要求改写旧列、改变原表行数或删除旧列，命令会报告差异并保留副本。即使是补回缺少的默认角色，也要先查明原因和评估影响。迁移按脚本分别提交，发生错误后可对照 `migrate:status` 定位，修正后使用另一个空库复验。不要改写旧迁移或在正式库上复现实验。

4. 结果通过后仍须用隔离副本核对业务流程，例如接续旧采购验收、借还、盘点和销售退款，使用相应员工与顾客账号核对可见范围。升级就绪检查不验证微信凭据、域名、实机和打印机，也不构成投产授权。

## 工具链自检

`npm --prefix vps run test:recovery` 会先重建当前目录的 VPS 运行文件，请在独立测试目录用非 root 用户运行。另需本机 PostgreSQL 服务端工具 `initdb`、`pg_ctl`、`psql`。命令在临时目录初始化新实例，自行创建随机口令与所需的隔离测试库。用真实锁等待核实并发快照，用 5 MiB 随机文件核对恢复内容，检查改动清单、密文损坏、口令错误、账号混用和重复恢复拦截。另从历史 SQL 建库，验证带旧数据升级、补行差异与迁移记录漂移。结束后停止并移除本次自检的临时实例。
