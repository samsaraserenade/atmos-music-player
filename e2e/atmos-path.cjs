'use strict';
// Where the Atmos checkout these checks drive is (they run the real Atmos, from source, with this repository's
// extensions): $ATMOS_REPO, else ~/Atmos/atmos-exp. Its node_modules has Electron and Playwright.
const os = require('node:os'), path = require('node:path');
module.exports = process.env.ATMOS_REPO || path.join(os.homedir(), 'Atmos', 'atmos-exp');
