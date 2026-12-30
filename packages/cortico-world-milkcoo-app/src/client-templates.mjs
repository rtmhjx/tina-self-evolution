import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { inspectNeutralApk, MOBILE_TEMPLATE_NAME, MOBILE_TEMPLATE_MAX_BYTES } from './apk-bootstrap.mjs';
import { clientText } from './client-strings.mjs';
import { MobileError } from './store.mjs';

const directory = new URL('../client/', import.meta.url);
const companion = 'CooDock-0.6.0-beta.1-companion-debug.apk';
const workbench = 'CooDock-0.6.0-beta.1-workbench-debug.apk';

function template(root, file, label, variant, limit) {
  const path = new URL(file, root);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size < 1024 * 1024 || stat.size > limit) return null;
    const current = file === MOBILE_TEMPLATE_NAME;
    return { path, size: stat.size, current, label, variant,
      route: variant === 'workbench' ? '/_coo/install-workbench.apk' : '/_coo/install.apk',
      filename: current ? 'Tina-Companion-v88' : variant === 'workbench' ? 'CooDock-workbench' : 'CooDock' };
  } catch { return null; }
}

// Record only the available assets at World start. An absent Companion
// template never prevents an installed client from using direct HTTP.
export function clientTemplates(root = directory) {
  const primary = existsSync(new URL(MOBILE_TEMPLATE_NAME, root))
    ? template(root, MOBILE_TEMPLATE_NAME, 'Tina Companion v88', 'companion', MOBILE_TEMPLATE_MAX_BYTES)
    : template(root, companion, 'CooDock Companion v71', 'companion', MOBILE_TEMPLATE_MAX_BYTES);
  const full = template(root, workbench, 'CooDock Workbench v71', 'workbench', 128 * 1024 * 1024);
  const android = [primary, full].filter(Boolean);
  return {
    android, companion: primary, workbench: full,
    ipa: existsSync(new URL('MilkCoo-unsigned-0.2.2.ipa', root)),
    iosSource: existsSync(new URL('MilkCoo-iOS-0.2.2-source.zip', root)),
  };
}

// Keep the authenticated output in the download response only. Recheck
// neutral structure before any account handoff or relay binding.
export function readTemplate(entry) {
  try {
    if (!entry) throw new Error();
    const stat = lstatSync(entry.path);
    if (!stat.isFile() || stat.size !== entry.size) throw new Error();
    const bytes = readFileSync(entry.path);
    if (bytes.length !== entry.size) throw new Error();
    inspectNeutralApk(bytes);
    if (entry.current && bytes.includes('assets/telemetry-server.txt')) throw new Error();
    return bytes;
  } catch { throw new MobileError('APP_NOT_AVAILABLE', 503); }
}

function reachableOrigin(endpoint) {
  try {
    const address = new URL(endpoint);
    if (address.protocol !== 'http:' || address.username || address.password || address.pathname !== '/' ||
        address.search || address.hash || /^(?:127\.|localhost$|0\.0\.0\.0$|\[::1?\]$)/i.test(address.hostname)) return '';
    return address.origin;
  } catch { return ''; }
}

export function devicePanel(html, clients, endpoint, language) {
  const words = clientText(language);
  const address = reachableOrigin(endpoint);
  const buttons = clients.android.map(app => `<a class="action" href="${app.route}">${words.download} · ${app.label}</a>`);
  if (!buttons.length) buttons.push(`<p>${words.missing}</p>`);
  if (clients.android.some(app => !app.current)) buttons.push(`<p>${words.legacy}</p>`);
  buttons.push(`<p>${words.manual}</p>`);
  if (address) buttons.push(`<p><code>${address}</code></p>`);
  const visible = { relay: clients.android.length > 0, ipa: clients.ipa, iosSource: clients.iosSource };
  return html.replace(/<!--if:(relay|ipa|iosSource)-->([\s\S]*?)<!--end-->/g, (_, name, body) => visible[name] ? body : '')
    .replace('<!--android-->', () => buttons.join('\n'));
}
