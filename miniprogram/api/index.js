/**
 * API 聚合入口：页面统一 `const api = require('/api/index')` 后按域调用，如 api.shop.units()
 * 新增接口时在 modules/ 下对应文件添加，并实现对应的服务端路由。
 * 保留字面量路径供微信识别依赖。按需读取，由 require 缓存模块，工作台等业务只在首次使用时订阅事件。
 */
module.exports = {
  get file() { return require('./modules/file'); },
  get auth() { return require('./modules/auth'); },
  get shop() { return require('./modules/shop'); },
  get customerRequest() { return require('./modules/customer-request'); },
  get share() { return require('./modules/share'); },
  get agent() { return require('./modules/agent'); },
  get visit() { return require('./modules/visit'); },
  get dashboard() { return require('./modules/dashboard'); },
  get purchase() { return require('./modules/purchase'); },
  get supplier() { return require('./modules/supplier'); },
  get inbound() { return require('./modules/inbound'); },
  get template() { return require('./modules/template'); },
  get inventory() { return require('./modules/inventory'); },
  get sales() { return require('./modules/sales'); },
  get repair() { return require('./modules/repair'); },
  get loan() { return require('./modules/loan'); },
  get adminAgent() { return require('./modules/admin-agent'); },
  get stats() { return require('./modules/stats'); },
  get staff() { return require('./modules/staff'); },
  get audit() { return require('./modules/audit'); }
};
