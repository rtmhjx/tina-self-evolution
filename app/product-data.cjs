/** The desktop owns a data root. A direct Core owns only the companion deployment
 * below CORTICO_HOME. Check both markers before working in either location, even
 * when someone overrides the paths or the installer points to an older profile. */
const { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const product = require('./product.cjs');
const { readTextFile } = require('./read-text.cjs');

const marker = '.tina-product';
const deploymentIn = data => join(data, 'home', 'companion');
function matches(dir, identity) {
  const file = join(dir, marker);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  // Refuse links and malformed markers. A damaged label never authorizes a migration.
  return stat.isFile() && stat.size < 128 && readFileSync(file, 'utf8') === identity.appId + '\n';
}

function legacy(deploy) {
  try {
    const meta = JSON.parse(readTextFile(join(deploy, 'deployment.json')));
    return meta?.bot === 'cormini';
  } catch { return false; }
}

function checkData(data, identity = product) {
  const deploy = deploymentIn(data);
  const top = matches(data, identity), nested = matches(deploy, identity);
  if (top === false || nested === false) return false;
  if (top || nested || !existsSync(data) || !readdirSync(data).length) return true;
  // Before separate products shipped, only the original app wrote unmarked profiles.
  return identity.base && legacy(deploy);
}

/** Never replace an existing marker. A second process racing to initialize the same
 * directory must see the same owner or stop before writing any application data. */
function claim(dir, identity) {
  if (matches(dir, identity)) return;
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, marker), identity.appId + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!matches(dir, identity)) throw new Error('TINA_PRODUCT_MISMATCH');
  }
}

function claimData(data, identity = product) {
  if (!checkData(data, identity)) throw new Error('TINA_PRODUCT_MISMATCH');
  claim(data, identity);
}

/** A standalone Core may share a deployments root with other bots. Only its own
 * deployment is claimed. An app launched through Electron already owns the parent. */
function claimDeployment(deploy, identity = product) {
  const owner = matches(deploy, identity);
  if (owner === false || matches(join(deploy, '..', '..'), identity) === false) throw new Error('TINA_PRODUCT_MISMATCH');
  if (!owner && !identity.base && legacy(deploy)) throw new Error('TINA_LEGACY_PROFILE');
  claim(deploy, identity);
}

module.exports = { checkData, claimData, claimDeployment };
