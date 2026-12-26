const { operations, isId } = require('./operation-pending');
const { can } = require('./permission');
const { PERM, STAFF_ROLES } = require('../constants/roles');
const api = require('../api/index');

const titles = {
  create:'新增员工', edit:'调整员工资料', enable:'恢复员工', disable:'停用员工',
  bind:'绑定员工微信', unbind:'解绑员工微信', logout:'结束员工会话', role:'调整角色权限'
};
module.exports = {
  titles,
  ...operations({
    name:'员工管理', keyPrefix:'staff', titles,
    allowed:user=>can(user,PERM.STAFF_MANAGE),
    needsId:op=>op!=='role' && op!=='create',
    reconcile:body=>api.staff.reconcile(body),
    valid:(result,row)=>STAFF_ROLES.includes(result.roleKey) && Number.isInteger(result.version) && result.version>0 &&
      (row.operation==='role' || (row.operation==='create' ? isId(result.id) : result.id===row.id))
  })
};
