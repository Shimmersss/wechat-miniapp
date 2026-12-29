const { createPage } = require('../../../utils/page');
const { registerPage } = require('./book');
createPage(registerPage(false));
