#!/usr/bin/env node
/**
 * Restore a folder made by backup-db.js into a database. Refuses to write into
 * a database that already has data unless --force is given (it then replaces
 * the collections that are in the backup).
 *
 *   node scripts/restore-db.js <backup-folder> <mongodb-uri-with-db> [--force]
 *
 * After restoring, start the server once: it rebuilds the summary collections
 * (rollups, search index) on its own.
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const readline = require("readline");
const { MongoClient } = require("mongodb");
const { EJSON } = require("bson");

(async () => {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const force = process.argv.includes("--force");
  const [dir, uri] = args;
  if (!dir || !uri) {
    console.error("usage: node scripts/restore-db.js <backup-folder> <mongodb-uri-with-db> [--force]");
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const client = await MongoClient.connect(uri);
  const db = client.db();
  const existing = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  if (existing.length && !force) {
    console.error(`Target database "${db.databaseName}" already has ${existing.length} collections. Use --force to replace the ones in the backup.`);
    process.exit(2);
  }
  for (const [name, info] of Object.entries(manifest.collections)) {
    if (existing.includes(name)) await db.collection(name).drop();
    const coll = db.collection(name);
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, `${name}.ndjson.gz`)).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    let batch = [];
    let n = 0;
    for await (const line of rl) {
      if (!line) continue;
      batch.push(EJSON.parse(line, { relaxed: false }));
      if (batch.length >= 2000) {
        await coll.insertMany(batch, { ordered: false });
        n += batch.length;
        batch = [];
      }
    }
    if (batch.length) {
      await coll.insertMany(batch, { ordered: false });
      n += batch.length;
    }
    for (const idx of info.indexes) {
      const { key, name: iname, v, ns, ...opts } = idx;
      await coll.createIndex(key, { name: iname, ...opts });
    }
    console.log(`  ${name}: ${n}${n === info.count ? "" : "  <-- COUNT MISMATCH (backup had " + info.count + ")"}`);
  }
  await client.close();
  console.log(`Restored ${Object.keys(manifest.collections).length} collections into ${db.databaseName}`);
})().catch((e) => {
  console.error("Restore failed:", e.message);
  process.exit(1);
});
