# VPS 部署

小程序通过自有 HTTPS 域名请求 Fastify 的 `/api/v1` 接口。VPS 从 `cloudfunctions/` 构建业务代码，复用 `cloudbase/migrations/`，追加 `vps/sql/migrations/` 中的运维迁移。数据库为本机 PostgreSQL，包含媒体、报表和增量副本。整库加密归档另存到独立存储。

主包与三个分包共 68 页。切换后端只切换客户端配置，两边数据不会自动同步。小程序配置见[根目录说明](../README.md#启动小程序)，旧 MySQL 测试服务见 [server/](../server/README.md)。

[店员手册](../docs/STAFF-GUIDE.md)　·　[升级与健康检查](#构建迁移与健康检查)　·　[备份与隔离恢复](BACKUP.md)　·　[测试和编译](#验证)

## 首次部署

准备 Linux VPS、Node.js 22 或以上、PostgreSQL 17、Python 3、Caddy 和可用的域名。仓库应完整检出，构建会读取小程序、云函数业务源码和品牌插画。先用 `node --help | grep -F -- --env-file-if-exists` 确认当前 Node 支持项目启动参数。没有这一项时请换用支持它的版本。

1. 建立独立 PostgreSQL 实例或选用专属于本项目的实例。监听本机，数据库用户用 SCRAM 密码。用 PostgreSQL 管理员执行 `psql -v ON_ERROR_STOP=1 -f vps/sql/init-roles.sql`。在 `psql` 中用 `\password erp_migration` 和 `\password erp_app` 设置不同口令。
2. 复制 [迁移模板](.env.migration.example) 到 `vps/.env.migration`，填写迁移连接并设为仅管理员可读。执行 `npm --prefix vps ci --omit=dev`、`npm --prefix vps run build`、`npm --prefix vps run migrate`。迁移由独立用户执行，记录脚本摘要，补齐默认员工角色且保留已经调整过的权限。
3. 按下文导入公开 TAC 目录。员工绑定、供应商、库存等按新库初始化流程建立。
4. 从 [API 配置模板](.env.example) 创建 `vps/.env`，填写运行账号、自有 HTTPS 域名、微信 AppID 和 AppSecret。分别生成媒体签名、维护与访客去标识化密钥。先执行 `npm --prefix vps run doctor -- --strict`，直接运行可用 `npm --prefix vps start`。使用 systemd 时将相同配置保存到权限为 `0600` 的 `/etc/erp/api.env`。[API](deploy/erp-api.service) 和[维护任务](deploy/erp-maintenance.service) 模板都用系统账号和组 `erp`。先创建该账号和组，或把两个服务的 `User` 和 `Group` 改为已有的专用非特权账号。PostgreSQL 初始化脚本只创建数据库角色。核对两个服务的仓库路径、Node 路径和文件权限，确保运行账号能进入目录、读取源码与构建结果，不能读取迁移和备份凭据。
5. 用 [Caddyfile](deploy/Caddyfile) 配置 HTTPS 反向代理。将域名指向 VPS，开放 80/443，API 和数据库继续监听本机。确认 `curl -fsS https://你的域名/api/v1/health` 返回 `code: 0`。
6. 在开发机的仓库根目录执行 `node scripts/configure-vps.js https://你的域名`，再执行 `./scripts/appid.sh wx…`，将 `wx…` 换成该小程序的完整 AppID。无参数运行 `./scripts/appid.sh` 只查看本机设置。在微信公众平台核对 [request、uploadFile 与 downloadFile 合法域名](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)，开发者工具导入仓库根目录。小程序包里的 VPS 配置只包含公开地址。
7. 需要显示品牌时，执行 `node scripts/configure-brand.js <品牌名> [--slogan 口号]` 生成小程序品牌配置，并在 `vps/.env` 填写 `BRAND_NAME`；不配置则显示中性名称「数码门店」。
8. 员工登录页先使用微信登录，取得本人绑定编号。管理员执行 `npm --prefix vps run bootstrap -- <本人绑定编号> <姓名>` 初始化首位老板。再次登录即可进入工作台。后续员工走“员工权限”绑定。

小程序的业务请求、品牌图、附件传输与报表下载统一使用 `PUBLIC_ORIGIN`。VPS 生成包由 Fastify、PostgreSQL 和本地存储实现提供服务。员工使用预绑定微信登录，微信身份校验和小程序码由 VPS 调用微信官方接口。腾讯云短信入口已移出 VPS 版。

未配置正式域名时，在开发者工具里用本机 HTTP 地址联调：`PUBLIC_ORIGIN="http://127.0.0.1:3080"`、`PORT="3080"`，不配置 `TLS_CERT_FILE`/`TLS_KEY_FILE`，再执行 `node scripts/configure-vps.js http://127.0.0.1:3080`。开发者工具的 image 组件不接受自签证书，用 HTTPS 自签证书时接口能通但图片全部加载失败。HTTP 只允许回环地址、非 `production` 环境和小程序开发版；VPS 的 `PUBLIC_ORIGIN` 和 `scripts/configure-vps.js` 的地址保持一致，真机预览、体验版和正式版使用已登记的 HTTPS 域名。改了 `vps.local.js` 后开发者工具可能沿用旧编译结果，需要清除编译缓存再编译。

## 公开 TAC 目录

使用云函数版相同的 [MoazEb TAC Database](https://github.com/MoazEb/tac-database) 数据源及匹配算法。首次部署从固定版本下载 `tac_full.csv` 后，以迁移账号导入。仅导入公开八位 TAC，店内已有核验映射保留。

```sh
mkdir -p .local/tac
curl -fL https://raw.githubusercontent.com/MoazEb/tac-database/495795d7937d9a14c23fb1677c71f75baecb4e2f/tac_full.csv -o .local/tac/tac_full.csv
npm --prefix vps run import:tac -- "$PWD/.local/tac/tac_full.csv"
```

原始公开目录的来源、许可、数值限制与人工映射流程见 [IMEI TAC 文档](../docs/IMEI-TAC-LOOKUP.md)。

## 构建、迁移与健康检查

每次升级先在独立发布目录准备好完整源码和依赖，记录上一个可用版本，确认备份可恢复。构建账号与运行账号应相同或确保运行账号有权访问构建目录。应用、迁移、备份的凭据分别保存，权限设为 `0600`。

```sh
npm --prefix vps ci --omit=dev
npm --prefix vps run build
npm --prefix vps run migrate:status
# 核对待应用脚本，安排维护窗口后再执行写入命令
npm --prefix vps run migrate
npm --prefix vps run doctor -- --strict
```

- `build` 在同级候选目录加载处理器，核对路由、插画和生成文件，再替换 `.runtime/`。清单覆盖 VPS 服务及备份工具、业务模块、共享常量、迁移、依赖清单和插画，也包括小程序 API 封装、上传入口和路由核对脚本。这些输入有变化时需要重建。启动和维护任务都校验清单。
- 如果旧版 `.runtime/` 里没有 `.release.json`，请在独立的新版本目录构建，保留上版工作目录和服务。不要把旧运行目录复制到新版，也不要手写清单。核验新版本和数据库后再安排服务切换。
- 构建会校验上一版清单和实际文件，拒绝覆盖无法辨认的目录或软链接。重命名失败时尝试恢复旧版。切换成功才逐项移除已核验的旧文件。若提示“新版本已切换，旧目录清理未完成”，磁盘上的版本已改变，请先保留两个目录并排查，暂缓重启。
- `migrate:status` 只查询，退出码 0 表示版本一致，2 表示有待执行迁移，1 表示连接异常或存在历史缺口、内容变化、未知版本。迁移账号必须为独立的非管理员库所有者，应用账号只通过只读函数获取版本和摘要。共享业务迁移与 `vps/sql/migrations/` 运维迁移按文件名前 14 位排序，已执行的脚本禁止改写。
- 首次跨过 `20261227200000_shop_field_mask.sql` 时，PostgreSQL 会独占并重写 `units`，连同索引重建会占用额外磁盘和 WAL。先在隔离实例用 `upgrade:test` 从最近备份演练，确认可用空间和实际耗时，再暂停服务并按维护窗口迁移。切流前对 `public.units` 执行 `ANALYZE`。新列 `shop_field_mask` 随模板快照自动计算，导入与恢复须省略该列。后续若调整这五个公开字段的可见范围，必须用新迁移重算存量数据。
- `20261227230000_shop_latest.sql` 为零售、同行各建一个在售单件的部分索引。建索引也会阻塞写入，纳入同一维护窗口。默认按最新上架的浅页先选单件和置顶候选，再合并同批代表。金额、库存、排序和置顶仍取同一数据库快照。附加筛选、热度、价格等排序继续走完整查询。若以后改变未筛选商城的公开条件，同步更新 `shop_ranked_page` 的候选范围、索引与 `shop_offer_rows`，执行 `test:performance` 比较两种查询。
- `doctor` 不启动监听，不写业务数据，不调用外部服务。检查运行配置、证书可读性及匹配、构建文件和路由注册。启动、就绪探测和预检共用数据库检查，核实应用登录账号与 `service_role` 分离、审计日志禁止改写或清空、媒体表读写授权、员工角色、迁移锁和迁移摘要。预检还将数据库迁移明细逐条与本地脚本比对，缺失、重复或摘要不符均会失败。开发联调可省略 `--strict`。发布检查还要求生产模式、微信凭据和正式小程序码配置。它不能验证凭据有效性、合法域名、反向代理和真机扫码，仍需独立验收。
- `HOST` 只允许回环地址，生产数据库也使用本机回环连接。三把用途不同的密钥各至少 32 字节，生产环境必须分别设置。数据库连接 URL 只允许 SSL 相关查询参数，角色由服务端固定。使用 systemd 时，请用与服务相同的环境变量检查，避免从其他目录误读配置。
- 切换后重启 API，验证 `/live` 返回 `alive`，`/health` 与 `/api/v1/health` 返回 `ready`。前者只检测进程，后两者数据库检查异常或迁移持锁时返回 503。健康检查失败时应在反向代理暂停分流，普通接口不会自动停止旧进程。SIGTERM 后先等请求完成，超过 30 秒关闭剩余连接。
- API 回复包含 `X-Request-Id`。服务日志用相同编号、路由模板、状态码和耗时排查故障。勿在反向代理记录签名地址或原始查询参数。回退应用前也要核对迁移摘要。旧版无法识别新迁移时，保留数据核实并向前修复，或在独立库恢复验证后再安排切换，禁止删除迁移记录骗过检查。

**构建中断后按目录状态恢复**

1. 先暂停发布作业，确认没有活跃构建。若遗留空锁目录，在仓库根目录执行 `rmdir vps/.runtime-build-lock`。目录非空或无法确认归属时保留现场，改用独立发布目录。不要递归清理 `.runtime*`。
2. 若只有 `.runtime-previous/` 而没有 `.runtime/`，再次执行 `npm --prefix vps run build` 会先校验上版生成文件并恢复目录，再开始新的构建。遗留的 `.runtime-stage-*` 候选目录不会被接管。若两个运行目录并存或清单无法核验，保留原文件，在全新发布目录重建。
3. 目录恢复只涉及应用文件。再次核对 `migrate:status` 和 `doctor -- --strict`，通过后再重启并检查就绪状态。

## 图片与视频下载

签名地址仅可在有效期内使用。反代应保留 Range、If-Range 和 If-None-Match，不要开启公共缓存或在访问日志中记录完整签名地址。原件按 512 KiB 分块读取，支持单段、后缀和末尾开放范围。原件 HEAD、304 与无效范围不会读取正文。缩略图使用独立的 ETag，按进程最多同时转换两张，短期缓存上限为 12 MiB 或 256 张。每次读取仍需通过签名并核对数据库对象版本。多进程部署时按进程数预留缩放内存。

## 门店提交与原单核对

下面的路径相对 `/api/v1`。新客户端启用前请先应用本版本的全部迁移，重建并检查服务。各节列出的脚本只用于定位相关功能的起点，不能单独挑选执行。

- `GET /staff/dashboard?view=work` 返回当前岗位的工作台。`view=todos` 用于底栏。权限、日期和业务变化会使本机短时缓存失效。本机未确认记录单独按账号读取。排查待办时核对实际清单、岗位与设备。
- 工作台的“快捷查单”调用 `POST /staff/dashboard/lookup`。只在请求正文提交一个编号，设备标签、顾客联和运单支持扫码。末尾 6 至 10 位仅查设备编号与业务单号。结果按当前岗位和指派范围裁剪，同一运单号分承运商列出。只读查询和打开详情不会签收、开单或改库存。部署新增索引时请预留维护时间，勿在网关记录请求正文。
- 在“补货提醒”中，老板可按型号设置最低可售数，设为 0 关闭。查询用 `GET /models/levels`，保存用 `PUT /models/:id/level` 并复核版本。只有具备对应权限时才能看采购余量和继续创建采购单。提醒不会自动下单。
- 在“采购验收”可按单绑定和签收包裹。批量签收先用 `POST /shipments/preview` 识别 1 至 50 个包裹，再调用 `/shipments/receive-batch`。同运单号跨承运商时须明确选择。签收不增加库存，逐台验收通过才入库。直接入库先通过 `/inbound/verify` 校验，不能据此推断实际入库成功。
- 新版设备档案和批量展示范围的写入携带 `view: 'work'` 和 `requestKey`。并发修改时回到当前设备核对原值、新值和自己的输入，不能直接重发旧表单覆盖对方。

发生超时后保留原设备上的登录和核对编号。员工在“我的”或工作台打开“去核对”。下列入口用 POST 查询本人原操作，部分入口会封存尚未执行的编号，**不可用于健康检查**。实际结算仍要核实线下流水。

| 业务 | 核对路径 |
|---|---|
| 采购、签收、验收 | `/purchase-orders/reconcile` |
| 入库、库存变更、盘点 | `/inbound/reconcile`、`/units/reconcile`、`/stocktake-sessions/reconcile` |
| 开单与退款、顾客联、设备标签 | `/sales/reconcile`、`/sales/tickets/reconcile`、`/units/labels/reconcile` |
| 维修、借还、代理转账登记 | `/repair-orders/reconcile`、`/loans/reconcile`、`/admin/agent-earnings/check` |
| 员工变更、首页海报、排序、标签样式 | `/staff/changes/reconcile`、`/shop-home/reconcile`、`/shop-sort/reconcile`、`/label-template/reconcile` |

## 操作日志

完成 `20261227105000_audit_documents.sql` 及此前的迁移后再更新客户端。有 `audit:view` 的员工可在 `GET /audit-logs?view=journal` 查询，首屏返回 `anchor` 和 `next`，后续用原筛选条件、同一个 `anchor` 和上一页的 `next` 作为 `cursor` 翻页。编号均为十进制字符串。明细单独读 `GET /audit-logs/:id`。原列表保留分页结构，字段采用相同的服务端白名单。筛选项及列表的 `actorId` 统一为内部员工编号，旧版已打开的筛选页需要重新打开。

员工姓名与岗位自迁移起在写入日志时快照。老记录没有快照，能找到绑定员工时标注为当前资料。完整业务单号按查单权限解析，作废单据只供追溯，无法直接打开。对象筛选使用列表给出的 `objectId`，用户、分享和文件使用替代编号。日志接口不返回微信绑定编号、完整串码、自定义字段值或文件凭据。

## 员工、岗位与交接

完成 `20261227102000_staff_changes.sql` 及此前的迁移。名册只展示手机号尾号，联系电话按权限单独读取。登录时间取最近一次员工微信登录记录，有效会话数包含未过期的员工会话。结束会话保留绑定和普通商城登录。解绑或停用会使相关微信账号的现有会话失效。停用、解绑或更换岗位时，具备分派权限的人员可同时交接在修工单，也可保留原分派。

客户端依次调用 `/staff/changes/preview` 与 `/staff/changes`，服务端复核目标版本、有效会话、岗位成员和受影响工单。遇到并发修改须重新核对。仅老板可改岗位权限。新增与预绑定共用事务，审计分别记录。缺少回执时仅用原核对编号请求 `/staff/changes/reconcile`，切勿换编号重发。

## 维修与交接

应用至 `20261227093000_repair_resale.sql` 后再更新客户端。接修先核对设备来源与在修占用。交机、取消、登记已办理的退款先校验当前工单和预览版本，回执不明时只核对 `POST /api/v1/repair-orders/reconcile`。这里不发起在线支付或退款。客户送修期间原销售单仍可退货退款，设备必须等对应工单结束并完成复检后才能重新销售。

`REPAIR_INTERNAL_COST_POLICY` 沿用本店维修成本的两种记账口径。默认 `capitalize` 计入设备成本，`separate` 单独列账。修改后重启服务并让收银人重新核对在办工单。历史结单保留原处理方式。交机凭证、收退款凭证与费用凭证须分别上传，严禁记录设备开机密码。

## 咨询、预约和代理下单

先应用 `20261227040000_customer_contact.sql` 及此前的全部迁移。新版提交前需从商品详情获取 `contactVersion`，校验不通过时整个事务回滚。未收到回执时仅查询 `POST /api/v1/shop/requests/reconcile`。该接口限本人，核对已提交的记录或永久封存未提交的编号。不要用真实操作的编号做探测。预约按北京时间计算，`APPOINTMENT_DAYS` 取 1 到 90，`APPOINTMENT_SLOTS` 为最多 12 个不重复的时段文本组成的 JSON 数组。未配置时默认开放今天至 30 天后，按上午、下午、晚间收集意向。

## 审核、订单和联系人

完成 `20261227035000_agent_management.sql` 及此前的迁移再更新客户端。默认加价上限和个人上限由有代理审核权限的老板配置。其他审核人员按默认上限通过申请，新版会带 `settingsVersion` 核对，旧客户端若为非老板指定上限将返回 403。代理订单列表只向有顾客跟进权限的员工返回联系方式。仅具转账权限的员工在代理目录中只看到收款人的编号、姓名、手机尾号和状态。

## 代理收益记账

先完成 `20261227034000_agent_settlement.sql` 及此前的迁移。新版小程序向 `/api/v1/admin/agent-earnings/preview` 提交所选编号，按收款人核实线下转账或抵扣，再携带返回的 `revision` 和确认原因调用 `/settle`。未收到回执时只使用 `/check` 核对原提交。旧客户端仅可处理单名代理且无待抵扣的正向记录。转账仅作逐笔记账，不会调用支付渠道。

## 代理加价升级

发布新版小程序前先部署本版 API 和 `20261227030000_agent_inventory.sql` 及其以前的全部迁移。反向代理需原样透传 `If-Match`、`X-Action-Reason` 请求头。新流程先 POST `/api/v1/agent/units/:id/quote` 取得分享价和核对版本，确认后 PUT `/api/v1/agent/units/:id/markup`。两次请求正文都只含 `markup`。旧版客户端直接保存会收到 409，需同步更新客户端。门店下调上限后，超额设备在「需调整」列表中，旧成交及原分享按原快照处理。

## 分享升级

先应用至 `20261227042000_share_management.sql` 的迁移，更新 API 后再更新客户端。旧分享仍按设备编号排序，新分享按选机顺序。员工核对页只提交渠道、编号和整组价格版本，授权或状态变化后不可继续使用旧价。打开单机详情时仍核验整组设备。员工生成的链接只在对应员工登录后列出或撤销。

微信同行转发卡不含批发价和商品实拍。旧客户端未指定卡片封面时，微信可能使用页面截图。同步更新客户端以使用无价格的封面。已复制的文字及已存入相册的图片无法随链接撤销，转发前留意接收人。

## 商城内容发布

应用 `20261227110000`、`20261227111000` 迁移后重建并重启 API，再更新小程序。迁移会将当前配置保存为首条发布记录。已发布内容和发布回执随数据库备份。恢复旧版时先载入编辑区，核对通过后另存为新版本。草稿只保留在编辑账号使用的本机，不含临时图片地址。

首页海报展示区间使用北京时间，包含起始分钟，不含结束分钟。时间由服务端判断，无需定时任务。请保持主机和 PostgreSQL 的时钟同步。只允许新上传的公开首页图片或历史已发布的海报图片，隐藏、尚未到时和已过期的条目均不会返回给访客。发布时若版本或正在展示的海报发生变化，重新预览后再确认。没有收到回执时，在工作台核对原提交。

商城综合排序需继续应用 `20261227112000` 和 `20261227113000`。顾客与同行的可见范围、参与排序的价格分别计算。前十试排和商城列表共用查询，预览不会改动线上规则。上架时间、价格、浏览热度、品牌、手动置顶按配置的优先级比较，价格升降序筛选独立。无串码同批商品保留原代表和数量，取当前渠道可见置顶成员中的最前位置。

新版统一发布规则与置顶。旧 `PUT /shop-sort` 单独提交规则仍按版本保存。旧 `PUT /shop-sort/pins` 需要同时提交当前 `version`，成功后版本递增。缺少版本的旧客户端会收到 409，需更新小程序。发布时若线上版本、两端前十的名次、价格或批次数量、置顶设备状态有变化，应重新核对。

## 商城选购

先应用 `20261227125000_shop_offers.sql` 和 `20261227130000_shop_facets.sql` 并重建 API，再更新小程序。原有商品列表和分类调用保留。新版列表增加 `storage`、`color` 精确匹配。分类中每个型号的 `price`、`usedPrice`、`newPrice` 分别为不限新旧、二手和全新时实际可见卡片的最低价，没有相应现货时为 `null`。

`GET /api/v1/shop/facets` 接受与列表相同的搜索条件，返回命中款数和价格范围。每个选项的数字表示保留其他条件、单独改选这项时能看到的款数。`clear` 只解除该项限制。价格分段和电池阈值来自 `miniprogram/constants/shop-ranges.js`，调整后须一并重建 API 和小程序。分享内只使用已核验的单件与分享价，普通顾客不能查看同行分享的目录与统计。

加载 `20261227131000_shop_covers.sql` 并重建后，`GET /shop/units?view=cards` 每张卡片只保留一条封面地址，`GET /shop/units/:id?view=contact` 只返回咨询所需的商品摘要与提交快照。原有完整读取方式保留。同屏失效封面由 `GET /shop/covers` 携带最多 24 个设备编号再次校验权限，服务端不接受任意文件路径。签名有效期仍为 5 分钟，代理层不要缓存带身份或分享头的 API 响应。

常用搜索条件保留在本机，检索建议按当前渠道复核。收藏用 `GET /shop/favorites?view=saved`，按本人和渠道分别计算相对首次收藏的价格变化。对比用 `GET /shop/compare?view=board`，可指定参照设备。两者都不能用于分享渠道。普通预约与咨询不会锁库存。顾客实际到店后，符合条件的记录可由有权员工接着开单，顾客只看到与自己原记录相关的进度。

## 收银与顾客联

更新至 `20261227123000_checkout_review.sql`、`20261227124000_ticket_receipts.sql`，重建 API 后再启用新版收银台。新版用 `POST /api/v1/sales/checkout` 复核逐台成交与整单金额。开单时核验员工、报价和顾客意向状态，保存勾选顺序和基准价。挂单仅暂存本次小程序进程中的设备及出价，取回时重新查询库存。仍按实际线下到账登记。

销售单详情与收款完成页均可打开顾客联。选 58 或 80 毫米纸宽、203 或 300 DPI，按实际尺寸打印并关闭自动缩放。条码只编码原销售单号，员工在收银台或销售总表扫码后仍须通过原单权限校验。旧单号不符合编码规则时保留文字编号。新版预览按 `GET /api/v1/sales-orders/:id/ticket?view=work` 读取，导出核对退款版本。回执丢失时，工作台或小票页经 `POST /api/v1/sales/tickets/reconcile` 查原登记。同一员工 15 分钟内可在快照未变时继续生成，已发生退款或过期则重新核对。旧端预览与导出保留原参数及字段。

## 销售单与退款

应用 `20261227120000`、`20261227121000`、`20261227122000` 后重建并重启 API。新版销售单的设备行、收退款流水和可退余额来自同一份数据库快照。电话与凭证按需读取，内部备注按员工可见字段返回。老客户端的销售列表不再收到完整电话，详情和收款凭证仍按权限开放。

退款从原销售单进入。可按标签选机，或逐台勾选。退货留空金额会在核对时按本台剩余可退额计算。低于余额的退货会保留部分净收，该设备退货后不能在原单再退。退差价不改变库存。预览与提交之间发生其他退款、再售、代理转账等影响本次账目的变化时，重新核对。确认只登记已经线下完成的退款。网络中断时使用工作台核对原登记，不能自动重发。

## 设备标签

应用 `20261227114000`、`20261227115000` 后重建并重启 API，再更新小程序。原有开关式和布局式配置仍可读取。老板发布和恢复样式都要核对版本。升级时会保存已有的当前版本，此前的历史无法补录。

在工作台打开“设备标签”，或在库存里多选、从详情打开。单次最多 50 台，一台一页。选择打印机标注的 203 或 300 DPI，驱动设置 60 × 40 毫米纸、实际大小，关闭缩放。先用设备编号与 IMEI 各试打一张，扫码核对库存和收银结果，再批量打印。完整 IMEI、价格按员工授权返回。样式含批发价时，未授权的员工不能按该样式导出。需要给仓库打印时，老板可先预览并发布不含批发价的样式。

每次确认导出都登记逐台审计。收不到响应时从工作台核对原操作，15 分钟内允许按原登记继续生成同一 PDF。跨日、样式、价格、设备资料或权限变化时须重新核对。回执只保留编号和核对所需的元数据。PDF 在小程序本机生成，切勿将内部标签转给顾客。

## 备份与升级

- 启用 [维护 timer](deploy/erp-maintenance.timer) 和 [对应 unit](deploy/erp-maintenance.service)。每十分钟推进原有增量备份、过期附件清理与代理订单解锁。手动运行 `npm --prefix vps run maintenance`。维护脚本仅由本机执行。
- 增量副本与业务库在同一实例。按 [整库备份与隔离恢复](BACKUP.md) 配置独立只读账号和 GnuPG，使用 `backup` 生成加密归档、`backup:verify` 核实独立存储副本、`restore:test` 在空白演练库逐表核对。发版前也可以直接用 `npm --prefix vps run upgrade:test -- "$ARCHIVE_DIR"` 在隔离空库恢复旧版备份、执行新版迁移、逐表复核原数据和应用权限。演练库包含原会话与私有资料，务必限制访问。独立工具自检为 `npm --prefix vps run test:recovery`。
- 更新代码时按[构建、迁移与健康检查](#构建迁移与健康检查)执行。正式导入、切换与回退另行安排维护窗口，核对快照截止时间、在途单据及新增业务的对账方案。

## 验证

### 在本机临时实例测试

用非 root 账号安装好 VPS 依赖，确认 PostgreSQL 17 或以上版本的 `initdb`、`pg_ctl`、`psql` 在 PATH 中。命令会重新构建 VPS，只在回环地址的随机端口启动临时实例。不读取服务环境文件或已有数据库地址。结束后停止并移除这次运行创建的实例。不要把它当作开发者工具的常驻测试服务。

```sh
npm --prefix vps run test:local
# 比对营业报表、默认首页与筛选、库存和销售的查询结果与耗时
npm --prefix vps run test:performance
# 需要一并验证微信编译包时，按下节安装 miniprogram-ci 后改用这一条
npm --prefix vps run test:local -- --packed
```

`test:performance` 在新的本机临时实例应用截至 `20261227151000` 的历史迁移。各脚本在独立事务中补样、执行性能迁移、比较完整结果并回滚，预热后每项计时 21 次，输出毫秒。结果不同会失败，速度无固定阈值。此命令不读取本机 `.env` 或已部署数据库，日常角色、权限与最新版本仍由 `test:local` 验证。

`--packed` 先测源码，再编译两种客户端，用 VPS 编译包和另一个新空库验证页面、权限与接口。支持通过 `TMPDIR` 指定可写的本机临时目录。指定 `TEST_MP4` 可附加真实视频分段校验，文件应大于 5 MiB、小于 25 MiB。加密归档与旧库升级的独立自检见[备份演练](BACKUP.md)。

### 使用自备测试库

在独立的 PostgreSQL 17 或以上版本测试实例上，由管理员按[初始化脚本](sql/init-roles.sql)的角色定义和成员授权部分准备 `anon`、`authenticated`、`service_role`、`erp_migration`、`erp_app`。已有角色先核对，勿重复创建。两个登录账号都使用非管理员身份，应用账号还需 `GRANT service_role TO erp_app` 授权。新建账号后，在 psql 中分别用 `\password erp_migration` 和 `\password erp_app` 设置不同口令。

跳过脚本中建立 `erp` 库的部分，改为创建专用空库。以下 SQL 仅在隔离测试实例执行。

```sql
CREATE DATABASE erp_integration_test OWNER erp_migration;
REVOKE CONNECT, TEMPORARY ON DATABASE erp_integration_test FROM PUBLIC;
GRANT CONNECT ON DATABASE erp_integration_test TO erp_app;
```

在当前终端导出 `TEST_DATABASE_URL`（`erp_app`）和 `TEST_MIGRATION_DATABASE_URL`（`erp_migration`）。两个 PostgreSQL URL 须指向相同的回环地址、端口和以 `_test` 结尾的库，口令中的特殊字符要做 URL 编码，不能追加查询参数。测试不加载 `.env` 和 `.env.migration`。关闭其他到目标库的连接，保留空库，测试命令会先检查实例、授权和已有对象，再自动迁移。

```sh
node scripts/audit-cloud-coverage.js --backend vps
npm --prefix vps run build
npm --prefix vps test
```

每次测试会留下数据。重跑或改用编译包联调时，请另建空库并更新两个连接串。不要使用备份恢复、升级演练或开发联调的副本。

开发者工具的本机联调使用可选 TLS 证书配置。不要将生产证书或数据库凭据写进小程序目录。

### 检查小程序打包结果

先在仓库根目录执行 `node scripts/check-miniprogram.js`，检查 WXML、WXSS、WXS、页面事件、动态主题图标与跨包引用。修改分包或引用关系后，还要确认微信编译器裁剪后的文件齐全。

```sh
# 首次安装到本机忽略的独立目录。已有相同版本时可用 MINIPROGRAM_CI_DIR 指向含 node_modules 的目录。
npm install --prefix .local/mini-ci --ignore-scripts --no-fund --no-audit miniprogram-ci@2.1.31
node scripts/check-miniprogram-package.js
```

脚本用 `WebProject` 和 `getCompiledResult` 分别编译 VPS 与云函数版临时副本。只复制公开项目配置与小程序代码，后端地址使用保留的无效域名。无需微信上传密钥，不发起预览或上传。工具可能请求微信的公开文件扩展名清单。脚本逐个核实编译文件、入口、页面和组件，输出各包内文件的字节数之和。正式上传体积仍以开发者工具为准。

若已经执行 `npm --prefix vps run build` 并在当前终端设置了指向**独立空白测试库**的 `TEST_DATABASE_URL` 和 `TEST_MIGRATION_DATABASE_URL`，可改用 `node scripts/check-miniprogram-package.js --test-vps`。它会在副本销毁前用编译后的页面控制器运行 VPS 集成测试，调用实际接口和 PostgreSQL。这个入口不加载任何本机环境文件。微信宿主能力由测试驱动提供，扫码、分享和蓝牙仍需真机验收。
