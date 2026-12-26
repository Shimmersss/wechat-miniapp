const { createPage } = require('../../../utils/page');
const { detailPage } = require('../../../utils/customer-request-detail');

createPage(detailPage(false));
