/** Explicit, reproducible build input for one optional, neutral Companion. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { MOBILE_TEMPLATE_MAX_BYTES, verifyMobileTemplate } from './mobile-template.ts';

/** Developer clients can carry pairing details. Never infer a release input from
 * a local download. The release builder verifies the SDK signature and pins the
 * digest. Copy these exact inspected bytes so the source cannot change in between. */
export function mobileInput(env: NodeJS.ProcessEnv) {
  const { TINA_ANDROID_TEMPLATE: file, TINA_ANDROID_SHA256: pin } = env;
  if (file === undefined && pin === undefined) return;
  if (!file || !isAbsolute(file) || !pin || !/^[a-f0-9]{64}$/.test(pin)) {
    throw new Error('Set TINA_ANDROID_TEMPLATE to an absolute path and TINA_ANDROID_SHA256 to its verified digest.');
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MOBILE_TEMPLATE_MAX_BYTES) throw new Error('APK_INVALID_FILE');
  const data = readFileSync(file);
  if (createHash('sha256').update(data).digest('hex') !== pin) throw new Error('APK_PIN_MISMATCH');
  return { data, ...verifyMobileTemplate(data) };
}
