# 二手数码零售 · 微信小程序 + ERP

顾客按预算找现货，比较同型号的价格和机况，再预约到店。员工可以从预约接着开单，按台核对收款、退款与复检。门店使用同一份单机库存，顾客、同行和代理看到的价格与可见信息由服务端决定。

[店员操作手册](docs/STAFF-GUIDE.md)　·　[VPS 部署](vps/README.md)　·　[备份与升级演练](vps/BACKUP.md)　·　[维护与排障](docs/MAINTENANCE.md)

## 从选机到交付

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/store/store.png" width="210" alt="商城首页"><br>商城首页</td>
    <td align="center"><img src="docs/screenshots/store/search.png" width="210" alt="按预算找机"><br>按预算找机</td>
    <td align="center"><img src="docs/screenshots/store/details.png" width="210" alt="实拍与机况"><br>实拍与机况</td>
    <td align="center"><img src="docs/screenshots/store/compare.png" width="210" alt="同款对比"><br>同款对比</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/store/today.png" width="210" alt="今日工作台"><br>今日工作台</td>
    <td align="center"><img src="docs/screenshots/store/changes.png" width="210" alt="多人修改核对"><br>多人修改核对</td>
    <td align="center"><img src="docs/screenshots/store/checkout.png" width="210" alt="柜台收银"><br>柜台收银</td>
    <td align="center"><img src="docs/screenshots/store/reports.png" width="210" alt="经营报表"><br>经营报表</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/store/purchases.png" width="210" alt="采购到货"><br>采购到货</td>
    <td align="center"><img src="docs/screenshots/store/restock.png" width="210" alt="补货缺口"><br>补货缺口</td>
    <td align="center"><img src="docs/screenshots/store/repairs.png" width="210" alt="维修进度"><br>维修进度</td>
    <td align="center"><img src="docs/screenshots/store/handbook.png" width="210" alt="岗位操作指南"><br>岗位操作指南</td>
  </tr>
</table>

以上画面由微信编译器输出、实际页面控制器与本机 VPS 的隔离测试数据在浏览器中排版。金额、型号示例和业务记录仅供演示。真机验收另行核对微信登录、摄像头扫码、分享和打印。

- **商城**可按预算、容量、成色和电池健康筛选，逐项调整条件。可查看实拍和分段视频、跟踪收藏价格，一次最多对比三台。分享内清空筛选仍只看原链接里的商品。
- **收银**支持扫码、多台选机和暂时挂单。重连后可对照变价，大单能单独查看不可售设备。支持逐台退货、退差价，顾客联可导出 58 或 80 毫米 PDF。收退款与代理转账在线下办理。
- **仓库**从采购单、运单签收到逐台验收。盘点只记录差异。设备档案能核对多人修改，按型号设定补货提醒，生成 60 × 40 毫米标签。
- **查单**可在工作台直接扫设备标签、顾客联或包裹运单，支持手输完整编号或业务单号尾号。匹配多条时先核对再打开原记录。
- **店务**按岗位分配工具和可见字段，可查看订单、维修、借还、经营报表和操作记录。员工端“我的 → 操作指南”可搜问题并直接打开有权限的工具。

**提交后未收到回执时，保留原设备上的记录，用原账号从工作台或“我的”核对原单。** 核实前不要再次收款、退款或出入库。详见[断网核对](docs/STAFF-GUIDE.md#当班)。

## 启动小程序

1. 选择后端并按对应说明准备服务。下面两个脚本会相互替换本机配置。只运行目标后端的脚本，切换后重新登录。两套数据库各自独立。
2. 执行 `./scripts/appid.sh wx…` 将 AppID 写入已忽略的本机配置。版本库内的 `project.config.json` 保留 `touristappid`。微信登录还需要服务端的微信凭据和已绑定的在职员工。
3. 在微信开发者工具中导入**仓库根目录**。项目配置指向 `miniprogram/`。本机联调、体验版和正式版的域名要求见 [VPS 首次部署](vps/README.md#首次部署)。
4. 按需运行 `node scripts/configure-brand.js <品牌名> [--slogan 口号]` 生成本机品牌配置。未配置时使用中性名称“数码门店”。服务端品牌配置与微信密钥只保存在服务端私有文件。

| 目标 | 本机配置命令 | 服务端 |
|---|---|---|
| VPS | `node scripts/configure-vps.js <HTTPS 域名>` | [Fastify 与自建 PostgreSQL](vps/README.md) |
| 云函数 | `node scripts/configure-cloud-preview.js <网关域名>` | [CloudBase 云函数与数据库网关](docs/WECHAT-CLOUDBASE-MIGRATION.md) |

## 开发与验证

| 路径 | 用途 |
|---|---|
| `miniprogram/` | 主包和 shop、agent、staff 三个分包，共 68 页 |
| `cloudfunctions/`、`cloudbase/migrations/` | 两种后端共用的业务处理器和追加式 PostgreSQL 迁移 |
| `vps/` | API、私有附件、部署、迁移、独立备份与恢复演练 |
| `scripts/` | 环境配置、手册生成、路由与打包检查 |
| `docs/` | [文档地图](docs/README.md)、[验收记录](docs/WORKLOG.md) |
| `server/` | [旧 MySQL 测试服务](server/README.md)，与当前两种后端独立 |
| `.local/` | 本机私有配置、持久数据与验证证据，请保留 |

修改前阅读 [AGENTS.md](AGENTS.md) 和 [业务框架](小程序与ERP整体框架_V0.3.md)。[交互原型](高保真交互原型_V0.3.html) 记录原始流程和文案。

首次检出后在仓库根目录执行 `npm --prefix vps ci`。页面检查使用微信开发者工具的 `wcc` 和 `wcsc`，安装位置不同可用 `WECHAT_WCC_DIR` 指定所在目录。

```sh
node scripts/check-miniprogram.js
node scripts/staff-guide.js --check
node scripts/audit-cloud-coverage.js
node scripts/audit-cloud-coverage.js --backend vps
npm --prefix vps run test:local
```

本机自检需要 PostgreSQL 17 或以上版本的服务端工具。也可按 [VPS 验证步骤](vps/README.md#验证) 在独立 PostgreSQL 测试库运行接口和页面测试。涉及分包裁剪时，补跑[微信编译产物检查](vps/README.md#检查小程序打包结果)。改动共享业务代码时同时检查两种后端。

发布前按[维护手册](docs/MAINTENANCE.md#四发版检查清单)核对备份、数据库迁移、API 版本和合法域名，先验收体验版。正式版本以微信公众平台审核与发布结果为准。

## 版权

版权所有 © 2026 Li Zexuan，保留所有权利。本仓库公开仅供浏览，不授予任何使用许可；未经书面许可，不得复制、修改、分发或用于任何用途（含非商业用途）。详见 [`LICENSE`](LICENSE)。
