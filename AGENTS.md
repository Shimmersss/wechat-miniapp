# AGENTS.md — 二手数码零售微信小程序

给后续实现功能的编码代理（Codex 等）的工作说明。先读完本文件再动手。

其他文档的位置见 `docs/README.md`，开发与验收流水账在 `docs/WORKLOG.md`。

## 需求来源（唯一事实依据）

- `小程序与ERP整体框架_V0.3.md`：角色、价格体系、库存状态机、接口安全底线、实施顺序。**有冲突时以它为准。**
- `高保真交互原型_V0.3.html`：13 个核心界面的交互与文案。
- `assets/early_mockups/*.png`、`assets/mockups/*.png`：早期视觉稿，仅作布局参考。现行界面使用石青主操作色与浅色、深色、零售绿三套主题。统一样式变量在 `miniprogram/styles/theme.wxss`，原生导航配色在 `utils/theme.js`。
- 文档“十三、上线前确认事项”已于 2026-11-03 定案（第 8 项品牌信息暂缓），按定案实现：代理加价归代理、固定金额上限、按单记账线下转账；同行只发意向；借还首期不收费；快递首期手动录入不查轨迹；不做 Excel 导入；不存开机密码；代理只转发标记“允许代理转发”的设备。其他未定事项仍做成可配置并写 `TODO(confirm):`，不要自行拍板。

## 运行

1. 微信开发者工具 → 导入项目 → 选择本仓库根目录（`project.config.json` 已指定 `miniprogramRoot: miniprogram/`）。
2. **AppID 不进版本库**：`project.config.json` 固定为占位 `touristappid`，真实 AppID 写在已忽略的 `project.private.config.json`（开发者工具优先读它）。
   本机设置：`./scripts/appid.sh wx…`（用自己微信有开发者权限的那个），`./scripts/appid.sh` 查看，`./scripts/appid.sh clear` 去掉。
   不要把真实 AppID 写进任何被跟踪的文件，上传前核对本机配置和构建目标。
3. **双后端，按本机配置切换**：同一套小程序代码可连云函数版或 VPS 版，`miniprogram/config/index.js` 按已忽略的本机配置文件决定 `backend`：
   - 云函数版：`node scripts/configure-cloud-preview.js <网关域名>` 生成 `cloud.local.js`，请求经 HTTPS 网关 POST 到 `/xiamu-<函数名>`。
   - VPS 版：`node scripts/configure-vps.js <HTTPS 域名>` 生成 `vps.local.js`，请求按原 HTTP 方法直连 `<域名>/api/v1`，上传、报表下载只接受同一域名。
   - 两个脚本互斥，运行一个会删除另一个的配置；两份同时存在或都不存在时请求明确报错，不回退默认云环境。上传体验版或正式版前核对当前生成的是哪一份。
   - 两种后端的登录令牌、访客 ID 用不同存储键（云函数版为 `xm_*`，VPS 版为 `vps_*`），切换后需重新登录。
   - 员工统一用预先绑定的微信登录，须由管理员预先绑定在职员工；小程序已不含短信登录入口。开发者工具尚未放行 request 合法域名时，需设置 `urlCheck: false`；体验版和正式版须在微信公众平台放行当前后端的 request 与 downloadFile 域名。服务端需配置 `WX_APP_ID` 和 `WX_APP_SECRET` 验证微信登录凭证。
   - 新增接口要两边都能用：前端路径第一段须登记在 `utils/request.js` 的 `CLOUD_FUNCTIONS`；VPS 版按云函数里的路由表自动注册，新增业务云函数时还要加进 `vps/src/modules.js`。
4. 本机需要 `project.config.json` 的 `watchOptions.ignore` 排除 `.local/`、`server/node_modules/`、`vps/`、`.git/`：桌面程序占满了 inotify 额度，不排除会卡在初始化文件监听。

## 云函数版后端（CloudBase，正式环境）

- 2026-11-09 定案迁到 CloudBase 国内站，路线为“云函数 + PostgreSQL 共享实例”，架构与迁移记录见 `docs/WECHAT-CLOUDBASE-MIGRATION.md`。环境 ID、AppID、API Key 仅放本机忽略的 `docs/HANDOFF-*.md`。
- 共享 PG 不能 TCP 直连，只能经网关；小程序不直连 PG，所有读写经云函数，多表事务写成 PG 存储过程。
- PG 迁移放 `cloudbase/migrations/<14位版本>_<名称>.sql`，只新增，不改已执行的旧迁移。云函数放 `cloudfunctions/<名称>/`，共享代码改 `cloudfunctions/common/`（`shared/` 是生成产物，不要手改）。
- 部署用 `node scripts/deploy-cloudfunctions.js --env-id <环境ID> [函数名...]`。目标环境必须同时与本机私有函数配置的 `CLOUDBASE_ENV_ID` 和 `.local/cloudbase/single-env-gateway.json` 的 `envId` 一致；不要往小程序默认关联环境部署。
- 开发版、体验版和正式版 `useCloud: true` 均经 HTTPS 网关调用云函数，未迁移的路径会明确报错。
- 云托管（容器）方案已放弃，不要再加 Dockerfile 或容器部署。
- 正式环境验收使用只读请求或经确认的实际业务操作。已留下的历史验证数据用 `scripts/cleanup-verification-data.js` 清理：先预览、核对后再 `--apply`，不可恢复。

## VPS 版后端（与云函数版并存）

- 入口在 `vps/`，部署与运维见 `vps/README.md`。运行凭据写入本机忽略的 `vps/.env`，管理员迁移凭据写入 `vps/.env.migration`，二者禁止进入 `miniprogram/` 或版本库。
- VPS 不复制业务代码：构建时复用 `cloudfunctions/<名称>/`、`cloudfunctions/common/` 和 `cloudbase/migrations/`，只替换 `gateway.js`、`storage-provider.js` 和登录模块（`vps/src/platform/`）。改了云函数业务后，VPS 版执行 `npm --prefix vps run build`、应用迁移、`npm --prefix vps run doctor` 并重启 API；云函数版照常部署。`vps/.runtime/` 是生成目录。
- VPS 独有的数据库运维迁移放 `vps/sql/migrations/`，与共享目录的迁移按 14 位版本号合并执行，同一版本号只用一次。已执行文件只能追加后续迁移。迁移状态用 `npm --prefix vps run migrate:status` 核对。
- 共享代码里与平台相关的存储操作走 `storage-provider.js`（云函数版为 CloudBase 存储签名，VPS 版为本机 PostgreSQL），不要在业务代码里直接拼 CloudBase 存储地址。
- 应用账号、迁移账号和备份账号分开。整库加密备份与隔离恢复见 `vps/BACKUP.md`，备份和演练凭据分别放在已忽略的 `vps/.env.backup` 和 `vps/.env.restore`。旧版备份升新版用 `npm --prefix vps run upgrade:test -- "$ARCHIVE_DIR"`，只接受隔离实例的新空白 `_test` 库。HTTPS 反向代理是公开入口，PostgreSQL 与 Fastify 只监听本机。正式业务数据导入与切换须经过相应验证。

## 旧版 MySQL 后端（`server/`）与测试服务器

`server/` 是迁移前的 Fastify + MySQL 后端，独立于微信上传目录，现在只服务旧测试服务器，正式环境不使用。运行与凭据说明见 `server/README.md`。

- 本机项目专属数据库使用 `127.0.0.1:3307`，不要重置现有 3306 服务。
- **Mac**：`npm --prefix server run db:start` 启动 Homebrew MySQL，`npm --prefix server start` 启动 API。
- **Ubuntu**：用 `scripts/local-dev.sh`（`start` / `stop` / `restart` / `status` / `logs` / `open`），服务由 systemd 用户服务 `xiamu-api.service`、`xiamu-mysql.service` 管理，MySQL 跑在 Docker 容器 `xiamu-wechat-mysql` 里。这台机器上不要再手动 `npm --prefix server start`，会和 systemd 实例抢 3000 端口；`db:start` 依赖 Homebrew，在 Ubuntu 上不可用。
- API 没有热重载：改 `server/src` 或 `server/.env` 后要重启 API。
- 迁移执行 `npm --prefix server run migrate`；API 只加载 `server/.env`，迁移专用凭据放 `server/.env.migration`，二者都禁止进入 `miniprogram/` 或版本库。
- 本机新增表的迁移完成后执行 `npm --prefix server run db:grants`，为项目应用/报表/备份账号补充表级权限；此命令仅用于项目专属本机实例，不用于生产部署。
- `.local/mysql/` 和 `.local/files/` 是持久数据，不是构建缓存。
- 文件存储由 `server/src/file-store.js` 切换：`COS_BUCKET`、`COS_REGION`、`COS_SECRET_ID`、`COS_SECRET_KEY` 四项全填才走腾讯云 COS，否则用本地磁盘。存储桶保持私有，读取由后端判权后跳转到临时签名地址。

测试服务器：

- 部署信息与凭据只写在本机的 `docs/HANDOFF-*.md`（已被 `.gitignore` 排除），不要把服务器密码、COS 密钥、固定验证码、员工手机号写进被跟踪的文件。
- 服务器配置了 `OTP_DEV_CODE`：非 `production` 环境下用固定验证码登录，跳过短信校验和微信 openid 换取，验证码接口还会返回该固定码。知道在职员工手机号即可登录，**这台服务器只放测试数据**。
- 若改作正式用途，必须先把 `NODE_ENV` 改为 `production` 并删除 `OTP_DEV_CODE`，同时关闭公网 3000 端口，改由 HTTPS 反向代理访问。
- 改 `server/src` 后要重新部署并重启服务器上的 API；部署步骤见交接文档，目前没有自动化。下线前保留最终备份（迁移第 7 步）。

## 目录结构

```
miniprogram/
  app.js / app.json / app.wxss   入口、路由（主包 + shop/agent/staff 三个分包，共 68 页）、全局样式
  config/index.js                环境配置（后端选择与网关地址、品牌文案、storage key）
  constants/
    roles.js                     角色、权限点 PERM、默认角色权限、敏感字段可见角色
    status.js                    单机状态 + 状态流转表、采购/维修/出借/销售/代理/结算状态、渠道、四套价格
    routes.js                    所有页面路径常量
  utils/
    page.js                      createPage 页面工厂（登录/权限守卫、PV 埋点、金额遮挡、$go/$toast）
    request.js                   请求层（信封解包、令牌、渠道头、访客 ID、上传）
    media.js                     选图和视频、按用途压缩、顺序上传、失败重试
    auth.js                      静默登录、员工登录、登出
    channel.js                   分享来源捕获（s=shareId，scene 解析）
    track.js                     UV/PV/事件批量上报
    permission.js                isStaff / isAgent / can / canSeeField
    confirm.js                   敏感操作二次确认（以弹窗标题记原因）
    sales-pending.js / ticket-pending.js / inbound-pending.js / purchase-pending.js / stocktake-pending.js / loan-pending.js / repair-pending.js / staff-pending.js  开单、退款、小票导出、入库、采购、验收、盘点、借还、维修与员工管理先写核对编号。无回执只能核对原提交，禁止自动重发
    format.js / filters.wxs      JS 与 WXML 两套格式化（金额、遮挡、百分比、IMEI 脱敏、状态 label/tone）
    theme.js                     主题管理（浅色 / 深色 / 零售绿），由 theme-shell 组件应用
    validate.js / scan.js / router.js / events.js
  api/index.js + api/modules/*   按业务域划分的接口函数（每个函数都有接口注释）
  components/                    brand-header, section-card, status-pill, price-tag, metric-item,
                                 empty-state, product-card, staff-tabbar, template-fields,
                                 theme-shell, shop-filter（首页与搜索共用的排序、型号选择和条件筛选）
  custom-tab-bar/                顾客端自定义 tabBar（图标 + 较大字号）
  assets/icons/                  公共 SVG 图标（新导航用 ui-*，-on 表示选中，-light 用于深色底）
  assets/images/                 商品及首页入口占位图，16 张品牌插画发布到 xiamu-brand-assets
  pages/                         主包：顾客端 tabBar 四页 + 员工登录
  packages/shop                  顾客端分包：搜索、单机详情、收藏与对比、咨询预约、分享记录、分享海报
  packages/agent                 代理端分包：申请、代理中心、加价、订单、收益明细、邀请
  packages/staff                 员工经营端分包：工作台、采购/验收、入库、模板、库存、收银、销售、
                                 维修、出借、分享、代理审核与收益转账、统计、员工权限、审计日志、我的
```

## 必须遵守的约定

### 页面
- 所有页面用 `createPage({...})`（`utils/page.js`），不要直接调用 `Page()`。
- 每个页面的 WXML 用 `<theme-shell>` 包住全部内容，否则主题变量不生效。
- 联网恢复时只对当前页面调用 `onReconnect()`，受限页面先复核会话。该回调只做读取，不能重放写入、发起付款或自动核销待确认编号。断网时可用 `onDisconnect()` 撤销过期报价，勿在此发送请求。
- 需要保护未提交表单时用 `this.$warnOnLeave(提示文字)`，保存或清空后用 `this.$warnOnLeave()` 取消。`utils/leave-guard.js` 在上传、切页和权限变更时统一管理原生提醒，页面不要直接开关原生提醒。
- 工作台和员工“我的”共用 `staff/dashboard/tools.js` 的工具清单和权限条件，图标放同目录 `tools/<key>.svg`。常用工具布局按账号存本机（`storageKeys.workbenchTools`）。快捷查单在 `staff/lookup/`，查询页只传业务编号到原单页。新增工具同步维护 `staff/guide/entries.js` 的岗位操作指南，执行 `node scripts/staff-guide.js --write` 更新 `docs/STAFF-GUIDE.md`。
- 员工页加 `requireStaff: true` + `permission: PERM.xxx`；代理页加 `requireAgent: true`。受限页面最外层使用 `<theme-shell wx:if="{{!accessBlocked}}" session-state="{{sessionState}}" bind:verify="onVerifySession">`，身份或权限变更时由页面工厂撤下内容、清理轮询并负责跳转。
- 跳转用 `ROUTES` 常量 + `this.$go(path, query)`；WXML 里可用 `bindtap="onNavigate" data-url="..."`。
- 员工端一级页（工作台/库存/收银/报表/我的）底部放 `<staff-tabbar active="..." />`，容器加 `has-staff-tabbar`。
- 正式版页面只展示可用入口和真实业务状态，不放测试角色、测试数据或功能占位提示。

### 数据与接口
- 分类有串码方式 `identifierMode`（`imei` / `serial` / `serial_imei`，见 `constants/status.js` 的 `IDENTIFIER_MODES`），已有设备的分类不能改。完整序列号与完整 IMEI 同级裁剪，公开页面只给 `serialMasked`；页面显示串码统一用 `filters.wxs` 的 `f.code(unit)`。
- 新增接口：①在 `api/modules/<域>.js` 加函数并写注释（参数、返回）；②实现和验证对应的服务端路由及权限；③页面只通过 `api.<域>.<fn>()` 调用。
- 后端响应信封固定为 `{ code: 0, data, message }`；列表统一 `{ list, total, page, pageSize }`。
- 金额单位前端统一为“元”。
- 真实业务切换必须以对应接口、事务和权限验证为依据，不得让未实现接口回退假成功。

### 安全底线（框架文档 二、十一）
- **价格由服务端计算**：前端不计算零售价/同行价/代理分享价，提交的金额只是意图；代理加价只提交 `markup`，由服务端校验范围并返回 `sharePrice`。
- **字段裁剪在服务端**：成本、供应商、内部备注、完整 IMEI、毛利，服务端按角色不返回；前端字段为 `undefined` 时显示“无权限查看”，不要在前端用角色判断去“隐藏”已经拿到的数据。
- 公开页面只能显示 `imeiMasked`，完整 IMEI 不进入任何顾客/同行/代理页面。
- 商城筛选的数量、起价和各选项数字由服务端按当前身份计算。普通商城同批无串码按一款展示，分享集合只按已核验的单件和渠道快照统计。列表、目录和筛选须使用相同可见范围，未公开配置不能作为检索条件或参与计数。
- 收藏只在普通商城使用，按账号与零售/同行渠道隔离，基准价和差额由服务端给出。对比只保留本次浏览的选择，最多三台。分享渠道不复用普通商城的收藏、对比或价格。公开卡片缓存不可含个人收藏状态。
- 分享链接、小程序码只带 `s=<shareId>`（scene 限 32 字符），不带价格。仅商品分享写入 `X-Channel`。代理申请页的 s 由 `/agent/invitations/:id` 核实，不能写入或覆盖商品渠道。
- 顾客咨询、预约、代理下单用详情返回的 `contactVersion` 核对渠道价。用 `utils/contact-receipt.js` 先按账号保存核对编号，丢回执只调用 `/shop/requests/reconcile`。不可缓存联系人或咨询正文。预约是意向，只有代理订单可锁定设备。
- 退款、改价、导出、代理收益标记转账、权限变更必须走 `confirmSensitive({ needReason: true })`：二次点击确认，不要求手动输入文字，以弹窗标题作为原因随请求提交（2026-11-17 用户定案）。
- 单机库存修改和批量转发设置携带 `view: 'work'` 与 `requestKey`，回执不明时用 `utils/unit-pending.js` 核对原编号。发生版本冲突时不自动覆盖，保留本次输入，按最新表单逐项对照，再经用户确认提交。复检冲突后重选结论。
- 金额遮挡（`privacy`）只遮屏幕，不能替代授权。
- 设备照片（`scope: 'public'`）与收货凭证（`scope: 'internal'`）分开上传。
- **品牌信息不进版本库**：店名、英文名、口号、单字标只从已忽略的 `miniprogram/config/brand.local.js` 读取（`node scripts/configure-brand.js <品牌名> [--en 英文名] [--slogan 口号] [--logo 字]` 生成，`--clear` 删除），未配置时显示中性名称「数码门店」。页面用注入的 `brand` / `config.brandTitle`，不要在代码、文案、测试或文档里写真实店名、口号、店主信息或个人路径。服务端分享标题和报表文件名的品牌取环境变量 `BRAND_NAME`（云函数版写进本机私有函数配置，由部署脚本下发；VPS 版写进 `vps/.env`），未配置时不带品牌。
- 小程序代码里禁止出现任何密钥。根目录 `.env` 存的是本地开发用密钥，**绝不能**复制或引用到 `miniprogram/` 下（该目录会被打包上传，可被反编译）。

### 样式
- 颜色、圆角、阴影只用 `styles/theme.wxss` 中的 CSS 变量，变量挂在 `.theme-root` 上，不是 `page`；墨色块上的文字用 `--c-on-ink`，选中态用 `--c-selected` / `--c-on-selected`；通用类见 `app.wxss`（`.card` `.btn-*` `.chip` `.field` `.list-item` `.footer-bar` 等）。
- 图标用 `assets/icons/<名称>.svg`（深色）、`-gray.svg`（未选中/次要）、`-white.svg`（深色底），不要用 Unicode 符号充当图标。
- 顾客端 tabBar 为自定义组件 `custom-tab-bar/`（原生 tabBar 字号不可调），选中项由 `createPage` 的 `onShow` 同步；顾客和员工底栏清单在 `constants/navigation.js`，新增顾客 tab 页同时改 `app.json`。
- 单位用 `rpx`；组件样式隔离，组件内不要依赖 `app.wxss` 的类。
- 自定义组件的布尔属性写成 `dark="{{true}}"`，不要写无值属性。
- `.container` 自带层叠上下文，光晕垫在内容之下，不要给子元素统一写 `position: relative`，否则里面的 fixed 元素会失效。多列网格用 `minmax(0, 1fr)`，防止长文本撑破。
- `.footer-bar` 是悬浮胶囊底栏，内容区用 `.footer-space` 留位；`.notice` 是中性灰提示条，不用来表达错误或告警。
- 主包上限 2 MB。大图放 CDN 或分包，`assets/images` 只放占位图和通用分享封面。微信打包会按静态依赖裁剪代码，混入页面方法时先用常量接收 `require()` 再展开，避免直接 `...require()` 丢失依赖。

## 待实现功能清单（按框架文档“十二、实施顺序”）

**页面与接口已接通**记 `[x]`；仅剩外部实机条件（真机、蓝牙、正式微信/SMS/小程序码）或缺口的记 `[ ]` 并注明。勾选依据是页面控制器中的实际调用，不是文档里的历史记录。

### 阶段 A：营业与库存可信
- [x] 库存手动删除：老板可在详情作废无业务单据的自有设备，保留流水和审计，释放原串码后可重新入库。
- [x] 员工登录：预绑定微信、登录失败提示（`pages/login`，`utils/auth.js`），两种后端相同；正式环境使用对应 AppID 的官方凭据
- [x] 型号模板：每个分类一套模板（字段编辑、版本发布），型号单独配置容量/颜色，作为入库型号选择器回传 `modelId`（`staff/templates/*`）；入库/采购/验收统一读 `GET /models/:id/form`
- [x] 采购单：供应商选择、明细行增删、运单绑定与扫码（首期不查轨迹），老板可删除采购单（保留审计）（`staff/purchase/*`、`staff/suppliers`）
- [x] 批量签收（`staff/purchase/parcels`）。采购或验收人员可跨单核对 1～50 个实体包裹。承运商重号须选定，待处理项须明确移出或核实。签收只登记到店，按包裹留审计，不改变可售库存。核对丢失回执仍用原编号。
- [x] 到货验收：逐台验收表单、异常分支、数量比对（`staff/acceptance`）
- [x] 单台入库：按模板字段动态渲染（`staff/inbound/index`）；串码方式由分类决定：手机 IMEI，非手机推荐序列号、无序列号须说明原因，平板可另填 IMEI，无序列号时可按数量入库（同批共用 `lot_id`，一件一条记录）
- [x] 批量入库：与单台共用 `staff/inbound/form.js`，同型号连续扫码或逐行粘贴，整批核验与逐台差异。新提交必须带 `requestKey`，按原顺序生成同一批次，核对接口不得重新执行入库。
- [x] 补货提醒（`staff/inventory/levels`）。型号默认关闭，老板设置最低可售量，库存可见人员可查缺口。有采购或验收权限时单列未验数量。由提醒打开新采购单时重新核对缺口，仅预填型号和仍缺数量，不自动提交。
- [x] 库存：搜索/扫码查找、筛选、改价弹层、库存流水、分享开关（含批量代理转发）、手动/扫码出库、复检、盘点单（开单快照、边扫边勾、差异只记录不改库存，`staff/inventory/stocktake*`）、详情借还入口（`staff/inventory/*`）
- [x] 设备标签（工作台、库存多选、单台详情）：核对后按顺序导出 60 × 40 毫米 PDF，支持 203 / 300 DPI。未收到回执只查原核对号。样式编辑共用 `staff/showcase` 发布与版本记录。老板在标签样式里可调整行顺序、左/中/右位置、字号、字段和文字前缀。默认有效官保优先，支持单独选择官保到期与店保期限。条码优先使用有权限查看的完整 IMEI，否则使用内部设备编号。旧版开关样式读取时自动转换。
- [x] 收银与销售：顾客信息、优惠改价留痕、退款权限、收款凭证（开单可选上传/详情补传）、代理来源（`staff/pos`、`staff/sales/*`）
- [x] 销售顾客联（`staff/sales/ticket`）：成交与退款快照，58 / 80 毫米 PDF 导出，导出前核实退款版本并记录审计。销售总表和收银台可扫回原单。小票条码用 97 前缀，设备标签用 98 前缀，查单始终校验员工权限。临时挂单只在当前身份的运行内存里留选机与出价，不锁库存，不含顾客资料和凭证。
- [ ] 收款码和蓝牙直打仍需门店收款配置及真实打印机验收（发票首期不做，已定案）。
- [x] 经营统计：趋势图、维度拆分、库龄预警、代理收益对账（`staff/stats`）。报表的“销售与退款”内可展开按北京时间统计的逐台成交、退款与净收，趋势日期也可在同页打开对应明细。时段对照与曲线由服务端按北京时间生成，按实际区间去重 UV。动销率和期初可售库存与毛利同权限。导出时按确定的起止日期创建快照，只有本人在 15 分钟内可重新取用，每次重新校验权限。销售总表的“按销售单”按成交日归集后续退款，“按收退款”按收款和退款实际发生日统计，与经营报表净收一致。工作台点击净实收、成交单数分别进入对应视图。库存“已售设备”和“已归档”按单台最近一次成交筛选。老板可编辑已售设备的机况资料、归档和恢复，保留销售快照与审计。
- [x] 员工与权限：入职与绑定、退出员工会话、停用与在修交接、岗位权限对照与变更影响核对（`staff/staff/*`）。操作日志（`staff/audit/index`、`staff/audit/detail`）使用内部员工编号筛选，支持追溯同次操作与原业务，日志编号在前后端保持十进制文本。审计明细只返回 `cloudfunctions/common/audit-view.js` 允许的字段。
- [x] 商城排序（`staff/shop-sort`）：规则、品牌顺序和置顶设备共用版本，试排按顾客和同行渠道分别核对后统一发布。置顶只影响综合排序中该规则的优先级，同批设备合并展示。与首页海报共用 `staff/showcase` 的草稿、发布记录和回执核对。
- [x] 顾客端：首页 16 个入口左右滑动（品牌入口限定手机分类，另有其他手机、平板、配件、耳机耳麦、其他设备）、搜索页（历史、容量/颜色/成色/价格/电池/新旧筛选）、分类按型号精确筛选、详情检测报告与相似在售、咨询预约（`pages/*`、`packages/shop/*`）。工作台“首页海报”支持定时轮播、关联店内搜索及发布记录（`staff/shop-home`）。海报按北京时间展示，含开始分钟、不含结束分钟。只有普通商城可接收当前有效的海报，编辑器和顾客端共用 `templates/home-poster.wxml`。

### 阶段 B：业务扩展
- [x] 维修：客户送修与库存送修核验、上次质保、在修跟进和待配件、交机结单试算、收支与分组凭证、取消前退清、库存复检。旧报价与配件接口兼容保留，入口隐藏（`staff/repair/*`）
- [x] 出借/借入：七日到期安排、完整串码核对与库存多选、交接快照、逾期提醒（首期不收押金/逾期费/赔偿）、逐台凭证与库存复检通过后完结，老板可删除借还记录（`staff/loans/*`）
- [x] 分渠道分享：选设备、合集分享（`staff/share`）、Canvas 海报绘制与保存（`shop/poster`）
- [ ] 正式小程序码与真机扫码/转发：缺 `WX_APP_ID`/`WX_APP_SECRET` 时后端返回 `qrcode: null` + `unconfigured`，页面明确禁用可扫码海报
- [x] 销售列表按销售员筛选（`staff/sales/list`）

### 阶段 C：代理增长（必须在库存锁定、订单快照、退款冲回完成后上线）
- [x] 代理申请协议、地区选择（`agent/apply`）
- [x] 代理订单、收益汇总（`agent/orders`、`agent/commission`）；顾客代理链接下单锁库（`shop/consult` mode=order）
- [x] 邀请码、直属代理列表、`open-type="share"` 邀请卡片（`agent/invite`）
- [ ] 邀请海报已接 `/agent/invite/poster` 和 Canvas，仍需正式凭据及真机扫码、保存相册验收。未配置时仅用邀请卡和邀请码。
- [x] 代理审核通过/拒绝（设固定金额加价上限）、代理订单、收益逐单标记已转账（`staff/agents/*`）

### 还需要的外部条件（非前端可完成）
- 正式微信凭据：`WX_APP_ID`、`WX_APP_SECRET`（云函数版写入本机私有函数配置，VPS 版写入 `vps/.env`，旧版写入 `server/.env`），缺配置时静默登录与小程序码返回明确错误，不伪造。
- VPS 版正式环境：部署 `vps/`，核对同源 API、媒体、备份与恢复；VPS 版的微信凭据写在 `vps/.env`。
- 正式发布前核对微信公众平台的 request、uploadFile 和 downloadFile 合法域名与当前后端的 HTTPS 地址一致。
- `getwxacodeunlimit` 小程序码（`cloudfunctions/common/wechat-code.js` 已实现，需正式凭据 + 已发布页面）。
- 旧测试服务器下线（迁移第 7 步）：保留最终备份后停用，并更新 `server/README.md`。

## 完成标准

- 两种后端都要核对路由覆盖：`node scripts/audit-cloud-coverage.js`（云函数版）和 `node scripts/audit-cloud-coverage.js --backend vps`；VPS 版用 `npm --prefix vps run test:local` 创建临时 PostgreSQL 核对接口与角色权限。自备库时用独立空白 `_test` 库运行 `npm --prefix vps test`，不要复用演练副本。验收记录追加到 `docs/WORKLOG.md`。
- 查询性能专项入口为 `npm --prefix vps run test:performance`，在临时 PostgreSQL 内比对报表、商城筛选、库存卡片与销售总表，说明见 `vps/README.md`。
- 用 `node scripts/check-miniprogram.js` 核对页面、组件、主题变量、主包源码体积与微信开发者工具编译诊断。工具非默认安装位置时设置 `WECHAT_WCC_DIR` 指向含 wcc / wcsc 的目录。微信开发者工具编译无报错、无 WXML 警告。涉及依赖、分包或上传配置时，用 `node scripts/check-miniprogram-package.js` 验证编译后的中性副本。安装和编译后联调见 `vps/README.md`。
