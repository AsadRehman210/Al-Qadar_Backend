#!/usr/bin/env node
/**
 * Backup a MongoDB database to a folder of gzip-compressed NDJSON files (one
 * per collection, Extended JSON so ObjectIds/dates round-trip) plus the index
 * definitions. Needs only this project's `mongodb` package (no mongodump).
 *
 *   node scripts/backup-db.js <mongodb-uri-with-db> <output-folder>
 *   e.g. node scripts/backup-db.js mongodb://127.0.0.1:27017/al_qadar_erp D:/backups/2026-12-21
 *
 * Read-only on the source. Summary collections (rollups, search index) are
 * skipped by default because the server rebuilds them; pass --all to keep them.
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");
const { MongoClient } = require("mongodb");
const { EJSON } = require("bson");

const REBUILDABLE = /^(ledger_rollup|cashflow_rollup|open_invoice|stock_summary|sale_day|sale_day_customer|sale_day_variant|sale_month_variant|sale_variant_total|purchase_day|purchase_day_supplier|purchase_day_variant|search_gram)(_meta|_ref)?$/;

(async () => {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const all = process.argv.includes("--all");
  const [uri, out] = args;
  if (!uri || !out) {
    console.error("usage: node scripts/backup-db.js <mongodb-uri-with-db> <output-folder> [--all]");
    process.exit(1);
  }
  const client = await MongoClient.connect(uri);
  const db = client.db();
  fs.mkdirSync(out, { recursive: true });
  const manifest = { database: db.databaseName, createdAt: new Date().toISOString(), collections: {} };
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith("system."));
  for (const name of names) {
    if (!all && REBUILDABLE.test(name)) continue;
    const coll = db.collection(name);
    const indexes = (await coll.indexes()).filter((i) => i.name !== "_id_");
    let n = 0;
    const cursor = coll.find({}).batchSize(2000);
    const lines = Readable.from(
      (async function* () {
        for await (const doc of cursor) {
          n += 1;
          yield EJSON.stringify(doc, { relaxed: false }) + "\n";
        }
      })()
    );
    await pipeline(lines, zlib.createGzip(), fs.createWriteStream(path.join(out, `${name}.ndjson.gz`)));
    manifest.collections[name] = { count: n, indexes };
    console.log(`  ${name}: ${n}`);
  }
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  await client.close();
  console.log(`Backup of ${manifest.database} written to ${out}`);
})().catch((e) => {
  console.error("Backup failed:", e.message);
  process.exit(1);
});
