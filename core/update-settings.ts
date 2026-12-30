/** Consent is scoped to the recipient and the reporting product or update signing key. */
import { createHash } from 'node:crypto';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import product from '../app/product.cjs';
import { serviceOrigin } from '../app/service-origin.cjs';
import { coreText } from './i18n/index.ts';

export interface UpdateConfig { companion: Record<string, boolean> }
export interface Service {
  readonly key: string;
  readonly origin: string;
  readonly fingerprint?: string;
}

export interface TelemetryTarget extends Service {
  readonly reportPath: `/v3/${typeof product.slug}/report`;
}

function service(prefix: 'usage' | 'updates', raw: string | undefined, binding: string, slug: typeof product.slug): Service | undefined {
  const origin = serviceOrigin(raw);
  if (!origin) return;
  if (!product.products.includes(slug)) return;
  // Retain existing grants for the base app. Sibling apps sharing an origin
  // and publisher must still ask for their own opt-in.
  const scope = slug === 'tina-self-evolution' ? '' : `\0${slug}`;
  const id = createHash('sha256').update(origin).update(binding).update(scope).digest('hex').slice(0, 32);
  return { key: `${prefix}_${id}`, origin, ...(prefix === 'updates' ? { fingerprint: binding } : {}) };
}

/** Only the original desktop may retain the origin-only v2 grant and retry file. */
export function telemetryTarget(raw: string | undefined, slug: typeof product.slug): TelemetryTarget | undefined {
  const target = service('usage', raw, '', slug);
  return target && { ...target, reportPath: `/v3/${slug}/report` };
}

export function services(env: NodeJS.ProcessEnv = process.env, slug: typeof product.slug = product.slug) {
  const fingerprint = env.TINA_OTA_FINGERPRINT ?? '';
  return {
    telemetry: telemetryTarget(env.TINA_TELEMETRY_ORIGIN, slug),
    autoUpdate: env.COOPANION_SELF_UPDATE === '1' && /^[a-f0-9]{64}$/.test(fingerprint)
      ? service('updates', env.TINA_OTA_ORIGIN, fingerprint, slug) : undefined,
  };
}
export type Services = ReturnType<typeof services>;

export function serviceDefaults(targets: Services): UpdateConfig['companion'] {
  return Object.fromEntries(Object.values(targets).flatMap((target) => target ? [[target.key, false]] : []));
}

export function serviceProperties(targets: Services, language: Language): ConfigGroup['schema']['properties'] {
  const fields: ConfigGroup['schema']['properties'] = {};
  for (const name of ['telemetry', 'autoUpdate'] as const) {
    const target = targets[name];
    if (!target) continue;
    const { title, description } = coreText(language).settings[name];
    const path = 'reportPath' in target ? target.reportPath : '';
    const publisher = target.fingerprint ? `\nSHA-256 ${target.fingerprint}` : '';
    fields['companion.' + target.key] = {
      type: 'boolean', title, description: `${description}\n${target.origin}${path}${publisher}`, 'x-hot': true,
    };
  }
  return fields;
}

/** Cortico writes the configured leaf in place. Revocation must take effect before the next timer tick. */
export function watchService(config: UpdateConfig, target: Service | undefined, change: (on: boolean) => void): void {
  if (!target) return;
  let enabled = config.companion[target.key] === true;
  Object.defineProperty(config.companion, target.key, {
    enumerable: true,
    configurable: true,
    get: () => enabled,
    set: (next: unknown) => {
      if ((next === true) === enabled) return;
      enabled = next === true;
      change(enabled);
    },
  });
  change(enabled);
}
