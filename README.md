# 二手数码零售 · 微信小程序 + ERP

二手机零售的「一套真实库存、多套展示价格、全程身份留痕」小程序：顾客端浏览/咨询/预约，同行与代理分享，员工经营端（采购验收 → 入库 → 库存 → 收银退款 → 维修/借还 → 统计）与老板管理后台。

品牌信息不进版本库，用 `node scripts/configure-brand.js <品牌名> [--slogan 口号]` 生成本机配置，未配置时显示中性名称「数码门店」。

## 界面截图

左边两张是顾客端，右边三张是员工经营端（金额已开启遮挡）。截图来自本机 VPS 版和脱敏数据，商品图为占位图。

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/shop.jpg" width="180" alt="商城首页"><br>商城首页</td>
    <td align="center"><img src="docs/screenshots/product.jpg" width="180" alt="单机详情"><br>单机详情</td>
    <td align="center"><img src="docs/screenshots/dashboard.jpg" width="180" alt="经营工作台"><br>经营工作台</td>
    <td align="center"><img src="docs/screenshots/inventory.jpg" width="180" alt="单机库存"><br>单机库存</td>
    <td align="center"><img src="docs/screenshots/stats.jpg" width="180" alt="经营统计"><br>经营统计</td>
  </tr>
</table>

## 快速开始

微信开发者工具**导入仓库根目录**，不要只选 `miniprogram/`——根目录 `project.config.json` 用 `miniprogramRoot` 指定源码位置。员工通过已绑定的微信登录。

小程序同一套代码支持两种后端，按本机生成的配置选择（两个脚本互斥，后运行的生效）：

| 后端 | 生成配置 | 服务端 |
|---|---|---|
| 云函数版（CloudBase） | `node scripts/configure-cloud-preview.js <网关域名>` | `cloudfunctions/`，见 [迁移方案](docs/WECHAT-CLOUDBASE-MIGRATION.md) |
| VPS 版（自建 PostgreSQL） | `node scripts/configure-vps.js <HTTPS 域名>` | `vps/`，见 [VPS 部署](vps/README.md) |

本机跑后端（`server/`）：Mac 用 `npm --prefix server run db:start` 和 `npm --prefix server start`；Ubuntu 用 `./scripts/local-dev.sh start`（依赖 systemd，Mac 上不能用）。详见 [`server/README.md`](server/README.md)。

## 目录

| 路径 | 内容 |
|---|---|
| `miniprogram/` | 小程序源码（57 页，主包 + shop/agent/staff 三个分包） |
| `cloudfunctions/`、`cloudbase/migrations/` | 业务处理器与 PostgreSQL 迁移，云函数版与 VPS 版共用 |
| `vps/` | VPS 版：Fastify、自建 PostgreSQL、私有附件和 Linux 服务配置 |
| `server/` | Fastify + MySQL 后端（旧版，仅旧测试服务器使用） |
| `docs/` | 开发流水账、云开发迁移方案、验收证据；索引见 [文档地图](docs/README.md) |
| `scripts/` | 本机配置（`appid.sh`、`configure-*.js`）、云函数部署与路由核对、Ubuntu 本机服务管理 |
| `.local/` | 本机私有配置与持久数据（数据库文件、上传文件、验证证据），**不是缓存，不要删** |

## 文档指引

- **需求权威依据**：[`小程序与ERP整体框架_V0.3.md`](小程序与ERP整体框架_V0.3.md)；交互与文案见 [`高保真交互原型_V0.3.html`](高保真交互原型_V0.3.html)
- **开发约定与功能清单**：[`AGENTS.md`](AGENTS.md)（先读这个）
- **开发与验收流水账**：[`docs/WORKLOG.md`](docs/WORKLOG.md)
- **云函数版架构与迁移记录**：[`docs/WECHAT-CLOUDBASE-MIGRATION.md`](docs/WECHAT-CLOUDBASE-MIGRATION.md)
- **VPS 版部署、TAC 导入、备份恢复**：[`vps/README.md`](vps/README.md)
- **其余文档与历史记录**：[文档地图](docs/README.md)

## 发布与验收

`node scripts/audit-cloud-coverage.js` 和 `node scripts/audit-cloud-coverage.js --backend vps` 分别核对小程序 API 与云函数版、VPS 版的路由映射。发布版从真实后端读取数据，验收结果记入 [WORKLOG](docs/WORKLOG.md)。

微信开发者工具上传后，由管理员在微信公众平台核对合法域名并在「版本管理」提交审核，通过后发布。正式版本以公众平台显示为准。

## 版权

版权所有 © 2026 Li Zexuan，保留所有权利。本仓库公开仅供浏览，不授予任何使用许可；未经书面许可，不得复制、修改、分发或用于任何用途（含非商业用途）。详见 [`LICENSE`](LICENSE)。
