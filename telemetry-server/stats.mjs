/** A product owns its daily counters. Retries and v2 imports share the same merge rule. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { COUNTERS, RETRY_DAYS, utcDay } from '../core/usage-protocol.ts';

// The standalone collector ships without a desktop manifest.
export const LEGACY_PRODUCT = 'tina-self-evolution';
export const PRODUCTS = Object.freeze([LEGACY_PRODUCT, 'tina-learning', 'tina-personal']);

const columns = `digest, date, ${COUNTERS.join(', ')}`;
const productList = PRODUCTS.map((slug) => `'${slug}'`).join(', ');
const insert = `INSERT INTO usage_daily_v3 (product, ${columns})`;
const merge = `ON CONFLICT(product, digest, date) DO UPDATE SET
  ${COUNTERS.map((key) => `${key} = max(${key}, excluded.${key})`).join(', ')}`;

function transaction(db, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function initialize(db) {
  db.exec('PRAGMA journal_mode = WAL');
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_daily_v3 (
        product TEXT NOT NULL CHECK(product IN (${productList})),
        digest BLOB NOT NULL,
        date TEXT NOT NULL,
        ${COUNTERS.map((key) => `${key} INTEGER NOT NULL`).join(', ')},
        PRIMARY KEY (product, digest, date)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS usage_v3_by_date ON usage_daily_v3 (product, date);
    `);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'usage_daily_v2'").get()) {
      // WHERE separates the SELECT from SQLite's ON CONFLICT clause.
      db.prepare(`${insert} SELECT ?, ${columns} FROM usage_daily_v2 WHERE true ${merge}`).run(LEGACY_PRODUCT);
      db.exec('DROP TABLE usage_daily_v2');
    }
  });
}

export function openStats(file, now) {
  const db = new DatabaseSync(file);
  try {
    initialize(db);
    const upsert = db.prepare(`${insert} VALUES (?, ?, ?, ${COUNTERS.map(() => '?').join(', ')}) ${merge}`);
    const purge = db.prepare(`DELETE FROM usage_daily_v3 WHERE product IN (${productList}) AND date < ?`);
    const prune = (time) => purge.run(utcDay(time - (RETRY_DAYS - 1) * 86_400_000));
    prune(now);
    const sums = COUNTERS.map((key) => `total(${key}) AS ${key}`).join(', ');
    // Ignore future rows after a clock correction without destroying a previously accepted report.
    const scope = 'FROM usage_daily_v3 WHERE product = ? AND date <= ?';
    const totals = db.prepare(`SELECT count(DISTINCT digest) AS installs, ${sums} ${scope}`);
    const days = db.prepare(`SELECT date, count(*) AS installs, ${sums} ${scope} GROUP BY date ORDER BY date`);

    return {
      prune,
      record(product, { installId, days }) {
        // Preserve v2 digests for the original product. Other products use separate ID namespaces.
        const hash = createHash('sha256');
        if (product !== LEGACY_PRODUCT) hash.update(product).update('\0');
        const digest = hash.update(installId).digest();
        transaction(db, () => {
          for (const day of days) upsert.run(product, digest, day.date, ...COUNTERS.map((key) => day[key]));
        });
      },
      summary(product, time) {
        prune(time);
        const today = utcDay(time);
        return { totals: totals.get(product, today), days: days.all(product, today) };
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
