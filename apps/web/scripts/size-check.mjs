#!/usr/bin/env node
/**
 * First-paint JavaScript budget (N70).
 *
 * The browser client must stay at or below 150 KB gzip before the login screen
 * paints. Only the assets referenced by `dist/index.html` count: the module
 * entry plus any `modulepreload` dependency. Everything behind a successful
 * login is a dynamic import and is deliberately excluded.
 */
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve } from 'node:path';

const LIMIT_BYTES = 150 * 1024;
const dist = resolve(process.cwd(), 'dist');
const html = readFileSync(resolve(dist, 'index.html'), 'utf8');

const refs = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map((match) => match[1]);
if (refs.length === 0) {
  console.error('size-check: dist/index.html references no JavaScript');
  process.exit(1);
}

let total = 0;
const rows = [];
for (const ref of refs) {
  const file = resolve(dist, ref.replace(/^\//, ''));
  const bytes = readFileSync(file);
  const gzip = gzipSync(bytes, { level: 9 }).length;
  total += gzip;
  rows.push({ ref, raw: bytes.length, gzip });
}

for (const row of rows) {
  console.log(
    `  ${row.ref.padEnd(48)} ${(row.raw / 1024).toFixed(2)} KB raw / ${(row.gzip / 1024).toFixed(2)} KB gzip`,
  );
}
console.log(
  `first-paint JS: ${(total / 1024).toFixed(2)} KB gzip (limit ${(LIMIT_BYTES / 1024).toFixed(0)} KB)`,
);

if (total > LIMIT_BYTES) {
  console.error('size-check: first-paint JavaScript exceeds the 150 KB gzip budget');
  process.exit(1);
}