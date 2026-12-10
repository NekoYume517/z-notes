// Fixed-seed 10k-note fixture generator for the N11 search benchmark.
//
//   node scripts/gen-fixture.mjs <outDir> [count]
//
// Writes a vault-shaped directory (`<outDir>/.znotes/index.db`) containing
// `count` notes (default 10000), three body blocks per note, and tags on a
// tenth of them. The base tables come from the crate's own migration DDL,
// extracted from `crates/znotes-core/src/db/schema.rs`, so the fixture cannot
// drift from the real schema; the FTS mirrors are created by the Rust test
// when it opens the database (`open_db` runs migrations 2 and 3, whose
// `rebuild`/backfill index every pre-existing row in one pass). Keeping the
// fixture at version 1 is deliberate: it exercises the upgrade path that an
// existing vault takes.
//
// The PRNG is a fixed-seed mulberry32: re-running the script produces the same
// rows, so timing numbers are comparable between runs.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(here, '..', 'crates', 'znotes-core', 'src', 'db', 'schema.rs');

const outDir = process.argv[2];
const count = Number(process.argv[3] ?? 10000);
if (!outDir) {
  console.error('usage: node scripts/gen-fixture.mjs <outDir> [count]');
  process.exit(2);
}
if (!Number.isInteger(count) || count <= 0) {
  console.error(`count must be a positive integer, got ${process.argv[3]}`);
  process.exit(2);
}

/** Pull a `pub const NAME: &str = r#"..."#;` block out of schema.rs. */
function extractSchema(name) {
  const source = readFileSync(schemaPath, 'utf8');
  const start = source.indexOf(`pub const ${name}: &str = r#"`);
  if (start < 0) throw new Error(`schema.rs has no ${name}`);
  const bodyStart = source.indexOf('r#"', start) + 3;
  const end = source.indexOf('"#;', bodyStart);
  if (end < 0) throw new Error(`${name} is not terminated`);
  return source.slice(bodyStart, end);
}

// Deleting the output directory is destructive; refuse anything that looks
// like a source tree so a mistyped argument (e.g. the repo root) cannot wipe
// the working copy.
const resolvedOut = resolve(outDir);
for (const marker of ['.git', 'package.json']) {
  if (existsSync(join(resolvedOut, marker))) {
    console.error(
      `refusing to delete ${resolvedOut}: it contains ${marker}; ` +
        'pass a dedicated fixture directory instead',
    );
    process.exit(2);
  }
}

const dbDir = join(resolvedOut, '.znotes');
rmSync(resolvedOut, { recursive: true, force: true });
mkdirSync(dbDir, { recursive: true });

const db = new DatabaseSync(join(dbDir, 'index.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = OFF;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(extractSchema('SCHEMA_V1'));
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_version (
    version    INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  INSERT OR IGNORE INTO schema_version (version) VALUES (1);
`);

// Deterministic PRNG (mulberry32, fixed seed).
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = mulberry32(0x5eed_1234);
const pick = (items) => items[Math.floor(random() * items.length)];

const english = [
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'theta', 'lambda',
  'search', 'index', 'query', 'vault', 'note', 'graph', 'editor', 'sync',
  'cache', 'block', 'node', 'link', 'markdown', 'database', 'archive',
];
const cjk = [
  '搜索', '索引', '笔记', '知识', '图谱', '编辑器', '同步', '缓存', '查询',
  '链接', '中文', '内容', '标题', '数据库', '全文', '研究', '项目', '记录',
];
const tags = ['work', 'work/projects', 'research', 'research/papers', 'personal', 'archive'];

function body(index) {
  const parts = [`note ${index}`];
  for (let i = 0; i < 28; i += 1) {
    parts.push(random() < 0.4 ? pick(cjk) : pick(english));
  }
  return parts.join(' ');
}

const insertNode = db.prepare(
  "INSERT INTO nodes (uid, parent_id, type, title, sort, created_at, updated_at) \
   VALUES (?, NULL, 'note', ?, ?, ?, ?)",
);
const insertBlock = db.prepare(
  "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
   VALUES (?, ?, NULL, 'paragraph', ?, ?, '{}')",
);
const insertTagAttr = db.prepare(
  "INSERT OR IGNORE INTO attributes (uid, name, type, options) \
   VALUES ('tags-attr', 'tags', 'multiselect', '[]')",
);
const tagAttrId = db.prepare("SELECT id FROM attributes WHERE name = 'tags'");
const insertTagValue = db.prepare(
  'INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?, ?, ?)',
);

const started = Date.now();
db.exec('BEGIN');
insertTagAttr.run();
const attributeId = tagAttrId.get().id;
for (let i = 0; i < count; i += 1) {
  const hex = i.toString(16).padStart(8, '0');
  const uid = `${hex}${hex}${hex}${hex}`.slice(0, 32);
  const title = `Note ${i} ${pick(english)} ${pick(cjk)}`;
  const stamp = `2026-01-${String(1 + (i % 28)).padStart(2, '0')}T` +
    `${String(Math.floor(i / 60) % 24).padStart(2, '0')}:` +
    `${String(i % 60).padStart(2, '0')}:00.000Z`;
  insertNode.run(uid, title, i, stamp, stamp);
  const nodeId = db.prepare('SELECT last_insert_rowid() AS id').get().id;
  for (let block = 0; block < 3; block += 1) {
    insertBlock.run(
      `${uid.slice(0, 30)}${block.toString(16).padStart(2, '0')}`,
      nodeId,
      block,
      body(i * 3 + block),
    );
  }
  if (i % 10 === 0) {
    insertTagValue.run(nodeId, attributeId, JSON.stringify([pick(tags), pick(tags)]));
  }
}
db.exec('COMMIT');
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
db.close();

const bytes = statSync(join(dbDir, 'index.db')).size;
console.log(
  `fixture: ${count} notes, ${count * 3} blocks, ${Math.floor(count / 10)} tagged\n` +
    `path: ${join(dbDir, 'index.db')}\n` +
    `size: ${(bytes / 1024 / 1024).toFixed(1)} MiB (before FTS build)\n` +
    `seeded in ${Date.now() - started} ms`,
);
