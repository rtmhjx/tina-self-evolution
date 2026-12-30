// A quiet update failure leaves a UTF-16LE notice next to the program, even
// when the user keeps their active profile in a different data directory.
const { lstatSync, unlinkSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { samePath } = require('./data-dir.cjs');
const product = require('./product.cjs');
const { checkData } = require('./product-data.cjs');
const { readTextFile } = require('./read-text.cjs');

/** Consume only a notice written for this program, directory and product. */
function takeInstallerFailure(programDir) {
  const data = join(programDir, 'data');
  const logs = join(data, 'logs');
  const marker = join(logs, 'last-update-error.txt');
  try {
    if (!lstatSync(data).isDirectory() || !lstatSync(logs).isDirectory()) return null;
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size > 8192 || !checkData(data)) return null;
    const lines = readTextFile(marker).split('\r\n');
    if (lines.pop() !== '') return null;
    const [owner, version, appId] = lines;
    // The original product wrote two lines before the installer knew about siblings.
    const ours = lines.length === 2 ? product.base : lines.length === 3 && appId === product.appId;
    if (!ours || !version || !isAbsolute(owner) || !samePath(programDir, owner)) return null;
    unlinkSync(marker);
    return { version, logFile: join(logs, 'installer.log') };
  } catch {
    return null;
  }
}

module.exports = { takeInstallerFailure };
