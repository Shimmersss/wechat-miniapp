# 文档地图

按用途列出 `docs/` 与仓库内其他说明文档。现行文档描述当前做法；历史文档只供查过程，内容可能过时，不作为需求或现状依据。

需求有冲突时以根目录 [框架文档](../小程序与ERP整体框架_V0.3.md) 为准，开发约定以 [AGENTS.md](../AGENTS.md) 为准。

## 现行文档

| 文档 | 用途 |
|---|---|
| [README.md](../README.md) | 项目介绍、[界面预览](screenshots/store/)、配置与验证入口 |
| [STAFF-GUIDE.md](STAFF-GUIDE.md) | 店员操作手册，与员工端“操作指南”共用内容 |
| [AGENTS.md](../AGENTS.md) | 编码约定、安全底线、功能清单、完成标准（改代码前先读） |
| [PERFORMANCE.md](PERFORMANCE.md) | VPS 性能对照、微信模拟器结果和升级注意事项 |
| [WORKLOG.md](WORKLOG.md) | 开发与验收流水账，每次合入或部署后追加一节 |
| [MAINTENANCE.md](MAINTENANCE.md) | 维护手册：日常运维、发版检查、问题排查、应急预案 |
| [WECHAT-CLOUDBASE-MIGRATION.md](WECHAT-CLOUDBASE-MIGRATION.md) | 云函数版架构、CloudBase 平台限制与迁移记录 |
| [vps/README.md](../vps/README.md) | VPS 版部署、TAC 导入、配置、兼容性与验证 |
| [vps/BACKUP.md](../vps/BACKUP.md) | 整库加密归档、独立副本校验、隔离恢复和升级演练 |
| [IMEI-TAC-LOOKUP.md](IMEI-TAC-LOOKUP.md) | 入库扫码识别机型、开放 TAC 目录的导入与许可 |
| [server/README.md](../server/README.md) | 旧版 Fastify + MySQL 后端，仅旧测试服务器使用 |
| [design-demos/README.md](../design-demos/README.md) | UI 设计方案与取舍（不参与构建） |

## 历史记录

| 位置 | 内容 |
|---|---|
| [PLAN-DEVICE-TYPES-AND-SERIAL-INBOUND.md](PLAN-DEVICE-TYPES-AND-SERIAL-INBOUND.md) | 2026-11-15 设备分类扩充与非手机入库的任务说明，已实施。两份数据库迁移和验证数据清理脚本的注释引用了本路径，因此留在原处 |
| [archive/](archive/README.md) | 已完成的迭代计划与交付记录、旧进度表、旧验收走查表、旧交接文档 |
| `verification/` | 2026-11-04 界面黑盒审查与第二轮审查及截图、CloudBase 迁移各块的脱敏证据（JSON） |
| `role-tests/results/` | 2026-11-06 全站三主题 UI 巡检、2026-11-11 云端回归的报告及截图 |
| `test-cases/results/` | 2026-11-06 冒烟测试报告 |

## 不进版本库的本机文档

`docs/HANDOFF-*.md`（环境 ID、AppID、凭据）和 `docs/workflow/` 已被 `.gitignore` 排除，只在本机保存。不要把其中内容复制到被跟踪的文件。
