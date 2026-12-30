import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import product from '../app/product.cjs';
import { checkData, claimData, claimDeployment } from '../app/product-data.cjs';
import { DEPLOYMENT, seed } from '../core/seed.ts';

const editions = [
  ['tina-self-evolution', 'Tina Self Evolution'],
  ['tina-learning', 'Tina Learning'],
  ['tina-personal', 'Tina Personal'],
].map(([name, productName]) => product.productOf({ name, productName }));
const [original, learning, personal] = editions;

describe('Coexisting Tina distributions', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tina-products-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('uses distinct identities, labels and preferred ports', () => {
    expect(editions.map(e => e.slug)).toEqual(product.products);
    expect(new Set(editions.map(e => e.appId)).size).toBe(3);
    expect(new Set(editions.flatMap(e => [e.port, e.petPort, e.mobilePort, e.peerPort])).size).toBe(12);
    expect(() => product.productOf({ name: learning.slug, productName: personal.label })).toThrow();
    expect(() => product.productOf({ name: 'unknown', productName: personal.label })).toThrow();
  });

  it('claims fresh profiles, keeps explicit ports and refuses a second owner before seeding', () => {
    const home = join(root, 'home'), deploy = join(home, DEPLOYMENT);
    claimData(root);
    seed(home, 'en');
    const path = join(deploy, 'config.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    expect(config.web.port).toBe(product.port);
    expect(config.worlds['desktop-pet'].port).toBe(product.petPort);
    expect(config.worlds['milkcoo-app']).toMatchObject({ enabled: false, host: '127.0.0.1', port: product.mobilePort });
    expect(config.worlds['peer-stream']).toMatchObject({ enabled: false, port: product.peerPort });
    config.web.port = 35893;
    writeFileSync(path, JSON.stringify(config));
    seed(home, 'zh');
    expect(JSON.parse(readFileSync(path, 'utf8')).web.port).toBe(35893);
    for (const other of editions.filter(e => e.slug !== product.slug)) {
      expect(() => claimData(root, other)).toThrow('TINA_PRODUCT_MISMATCH');
      expect(() => claimDeployment(deploy, other)).toThrow('TINA_PRODUCT_MISMATCH');
    }
    for (const folder of [root, deploy]) {
      expect(readFileSync(join(folder, '.tina-product'), 'utf8')).toBe(product.appId + '\n');
    }
  });

  it('leaves unmarked files alone and allows only the original build to inherit a pre-split deployment', () => {
    const deploy = join(root, 'home', DEPLOYMENT);
    mkdirSync(deploy, { recursive: true });
    writeFileSync(join(root, 'mine'), 'mine');
    for (const owner of editions) expect(() => claimData(root, owner)).toThrow();
    const record = join(deploy, 'deployment.json');
    writeFileSync(record, '{"bot":"cormini"}');
    for (const owner of [learning, personal]) {
      expect(() => claimData(root, owner)).toThrow();
      expect(() => claimDeployment(deploy, owner)).toThrow();
    }
    expect(readdirSync(root).sort()).toEqual(['home', 'mine']);
    expect(readdirSync(deploy)).toEqual(['deployment.json']);
    claimData(root, original);
    claimDeployment(deploy, original);
    expect(checkData(root, original)).toBe(true);
    expect(readFileSync(join(root, 'mine'), 'utf8')).toBe('mine');
  });

  it('does not inherit a mismatched or truncated profile through the desktop data locator', () => {
    const deploy = join(root, 'home', DEPLOYMENT);
    claimData(root, learning);
    mkdirSync(deploy, { recursive: true });
    const marker = join(deploy, '.tina-product');
    for (const bytes of ['', learning.appId, original.appId + '\n', personal.appId + '\n']) {
      writeFileSync(marker, bytes);
      expect(checkData(root, learning)).toBe(false);
      expect(() => claimDeployment(deploy, learning)).toThrow();
      expect(readFileSync(marker, 'utf8')).toBe(bytes);
    }
  });
});
