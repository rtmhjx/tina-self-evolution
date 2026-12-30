/**
 * The extension packages that come with the app. Each is installed into the extensions directory at
 * the version this build carries and loaded from there like any other extension
 * (builtin-packages.ts); the settings window lists it as built in, with no uninstall, update or
 * other version to install. The Core and the settings window both read this list.
 */
export interface BuiltinPackage {
  /** The npm name, as the extension market lists it. */
  name: string;
  kind: 'world' | 'provider';
  /**
   * The id of the package's default export. When the installed package did not load, the app
   * registers its own copy, which Cortico lists as `builtin:<kind>:<id>`.
   */
  id: string;
}

export const BUILTIN_PACKAGES: readonly BuiltinPackage[] = [
  { name: 'cortico-provider-coo', kind: 'provider', id: 'coo' },
];

// Linked from this checkout and shipped in the app itself, even if there is no npm release.
export const TINA_WORLDS = [
  { name: 'cortico-world-self-evolution', kind: 'world', id: 'workspace' },
  { name: 'cortico-world-peer-stream', kind: 'world', id: 'peer-stream' },
  { name: 'cortico-world-hot-change', kind: 'world', id: 'hot-change' },
  { name: 'cortico-world-fast-cua', kind: 'world', id: 'fast-cua' },
  { name: 'cortico-world-free-search', kind: 'world', id: 'free-search' },
  { name: 'cortico-world-milkcoo-app', kind: 'world', id: 'milkcoo-app' },
  { name: 'cortico-world-starpost', kind: 'world', id: 'starpost' },
  { name: 'cortico-world-bloom-kpect', kind: 'world', id: 'bloom' },
] as const satisfies readonly BuiltinPackage[];

// Keep the old names reserved. The settings UI only presents these when the deployment
// has a matching World. They remain bundled so an upgrade needs no registry access.
export const LEGACY_ADVISORIES = [
  { name: 'cortico-world-step45-advisory', kind: 'world', id: 'step45' },
  { name: 'cortico-world-step5-advisory', kind: 'world', id: 'step5' },
] as const satisfies readonly BuiltinPackage[];

export const APP_PACKAGES: readonly BuiltinPackage[] = [...BUILTIN_PACKAGES, ...TINA_WORLDS, ...LEGACY_ADVISORIES];
export const isBuiltinPackage = (name: string): boolean => APP_PACKAGES.some((pkg) => pkg.name === name);
