import { existsSync } from 'node:fs';
import { MOBILE_TEMPLATE_NAME } from '../src/apk-bootstrap.mjs';

// Use the selected Companion slot, independently of the optional workbench.
export const neutral = new URL('../client/' + MOBILE_TEMPLATE_NAME, import.meta.url);
export const companion = existsSync(neutral) ? neutral : new URL('../client/CooDock-0.6.0-beta.1-companion-debug.apk', import.meta.url);
export const workbench = new URL('../client/CooDock-0.6.0-beta.1-workbench-debug.apk', import.meta.url);
export const iosSource = new URL('../client/MilkCoo-iOS-0.2.2-source.zip', import.meta.url);
export const iosUnsigned = new URL('../client/MilkCoo-unsigned-0.2.2.ipa', import.meta.url);

export function needsClients(...templates) {
  const missing = templates.filter(url => !existsSync(url)).map(url => url.pathname.split('/').at(-1));
  return { skip: missing.length ? 'Optional client assets missing: ' + missing.join(', ') : false };
}
