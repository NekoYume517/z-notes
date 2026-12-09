#!/usr/bin/env node
/**
 * bench-size.mjs — 首屏 JS（gzip）与安装包体积门禁
 *
 * 口径（见 docs/BENCHMARK.md）：
 *   - 首屏 JS：apps/desktop/dist/index.html 中初始加载的 <script type="module">
 *     与 <link rel="modulepreload"> 指向的 .js，逐个 gzip 后求和（不含动态 import）。
 *   - 安装包：apps/desktop/src-tauri/target/release/bundle/nsis/ 下最新的 .exe。
 *
 * 门禁：
 *   initial_js_gzip_kb > 150        → exit 1
 *   installer_bytes   > 6 * 1024**2 → exit 1
 *
 * 用法：node scripts/bench-size.mjs [--root <仓库根>] [--json]
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const INITIAL_JS_LIMIT_KB = 150;
const INSTALLER_LIMIT_BYTES = 6 * 1024 * 1024;
const KB = 1024;

function parseArgs(argv) {
  const opts = { root: resolve(__dirname, '..'), json: false, bundle: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] ?? '.');
    else if (a === '--bundle') opts.bundle = resolve(argv[++i] ?? '.');
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/bench-size.mjs [--root <仓库根>] [--bundle <nsis 目录>] [--json]');
      process.exit(0);
    } else {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

/** 从 index.html 抽取初始加载的 script 与 modulepreload 的 js 路径（去重、保持顺序）。 */
function extractInitialJsPaths(html) {
  const paths = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw) return;
    let p = raw.trim();
    if (!p || p.startsWith('http://') || p.startsWith('https://') || p.startsWith('data:')) return;
    // 去掉 query / hash
    p = p.split('#')[0].split('?')[0];
    if (!p.toLowerCase().endsWith('.js')) return;
    // 归一化为 dist 内相对路径
    p = p.replace(/^\.?\//, '');
    if (seen.has(p)) return;
    seen.add(p);
    paths.push(p);
  };

  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const m of html.matchAll(scriptRe)) {
    const tag = m[0];
    // 仅统计 module 脚本（Vite 产物均为 type="module"）；classic 脚本不计入首屏 JS 预算
    if (/\btype\s*=\s*["']module["']/i.test(tag)) push(m[1]);
  }

  const linkRe = /<link\b[^>]*>/gi;
  for (const m of html.matchAll(linkRe)) {
    const tag = m[0];
    if (!/\brel\s*=\s*["']modulepreload["']/i.test(tag)) continue;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (href) push(href[1]);
  }

  return paths;
}

function gzipKb(buf) {
  return gzipSync(buf).length / KB;
}

/** 在候选目录中查找最新的 NSIS .exe（工作区 target 与 src-tauri/target 均兼容）。 */
function findLatestInstaller(nsisDirs) {
  const entries = [];
  for (const dir of nsisDirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.toLowerCase().endsWith('.exe')) continue;
      const full = join(dir, f);
      const st = statSync(full);
      entries.push({ file: full, name: f, bytes: st.size, mtimeMs: st.mtimeMs });
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries[0] ?? null;
}

function fmtKb(n) {
  return `${n.toFixed(2)} KB`;
}

function fmtBytes(n) {
  return `${(n / KB).toFixed(2)} KB (${n} B)`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distDir = join(opts.root, 'apps', 'desktop', 'dist');
  const indexPath = join(distDir, 'index.html');
  // Cargo workspace 的 target 在仓库根；旧布局 / 单包布局在 src-tauri 下，两者都支持。
  const nsisDirs = opts.bundle
    ? [opts.bundle]
    : [
        join(opts.root, 'target', 'release', 'bundle', 'nsis'),
        join(opts.root, 'apps', 'desktop', 'src-tauri', 'target', 'release', 'bundle', 'nsis'),
      ];

  if (!existsSync(indexPath)) {
    console.error(`[bench-size] 找不到构建产物: ${indexPath}`);
    console.error('[bench-size] 请先运行 `pnpm --filter @znotes/desktop build`');
    process.exit(1);
  }

  const html = readFileSync(indexPath, 'utf8');
  const jsPaths = extractInitialJsPaths(html);

  if (jsPaths.length === 0) {
    console.error('[bench-size] index.html 中未找到初始加载的 .js（module script / modulepreload）');
    process.exit(1);
  }

  const chunks = [];
  let totalGzipKb = 0;
  for (const rel of jsPaths) {
    // rel 使用 posix 分隔符；在 Windows 上转换为本地分隔符
    const local = rel.split('/').join(process.platform === 'win32' ? '\\' : '/');
    const full = join(distDir, local);
    if (!existsSync(full)) {
      console.error(`[bench-size] 初始 JS 在 index.html 中引用但文件缺失: ${rel}`);
      process.exit(1);
    }
    const buf = readFileSync(full);
    const gz = gzipKb(buf);
    totalGzipKb += gz;
    chunks.push({ file: rel, rawBytes: buf.length, gzipKb: gz });
  }

  const installer = findLatestInstaller(nsisDirs);

  const result = {
    generatedAt: new Date().toISOString(),
    distDir,
    chunks,
    initialJsGzipKb: Number(totalGzipKb.toFixed(2)),
    initialJsLimitKb: INITIAL_JS_LIMIT_KB,
    installer: installer
      ? { file: installer.name, path: installer.file, bytes: installer.bytes, limitBytes: INSTALLER_LIMIT_BYTES }
      : null,
    installerLimitBytes: INSTALLER_LIMIT_BYTES,
  };

  const initialFail = totalGzipKb > INITIAL_JS_LIMIT_KB;
  const installerFail = installer ? installer.bytes > INSTALLER_LIMIT_BYTES : false;
  const installerSkipped = !installer;

  result.gates = {
    initialJs: initialFail ? 'fail' : 'pass',
    installer: installerSkipped ? 'skipped' : installerFail ? 'fail' : 'pass',
  };
  result.ok = !initialFail && !installerFail;

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('=== Z-Notes 体积基准 ===');
    console.log(`dist: ${distDir}`);
    console.log('');
    console.log('初始 JS（gzip）:');
    for (const c of chunks) {
      console.log(`  ${c.file.padEnd(40)} ${fmtKb(c.gzipKb).padStart(12)}  (raw ${fmtBytes(c.rawBytes)})`);
    }
    console.log(`  ${'合计'.padEnd(38)} ${fmtKb(totalGzipKb).padStart(12)} / 预算 ${INITIAL_JS_LIMIT_KB} KB`);
    console.log('');
    if (installer) {
      console.log(`安装包: ${installer.name}`);
      console.log(`  ${fmtBytes(installer.bytes)} / 预算 ${(INSTALLER_LIMIT_BYTES / KB / KB).toFixed(0)} MB`);
    } else {
      console.log(`安装包: 未找到（${nsisDirs.join(' | ')}），跳过 installer 门禁`);
      console.log('  提示: 需先执行 tauri build 生成 NSIS 安装包');
    }
    console.log('');
    console.log(`门禁: initial_js=${result.gates.initialJs} installer=${result.gates.installer}`);
    if (!result.ok) {
      console.error('\n[bench-size] ❌ 体积超出预算');
      if (initialFail) {
        console.error(`  - 初始 JS gzip ${totalGzipKb.toFixed(2)} KB > ${INITIAL_JS_LIMIT_KB} KB`);
      }
      if (installerFail) {
        console.error(
          `  - installer ${installer.bytes} B > ${INSTALLER_LIMIT_BYTES} B (${(INSTALLER_LIMIT_BYTES / KB / KB).toFixed(0)} MB)`,
        );
      }
    } else {
      console.log('[bench-size] ✅ 通过');
    }
  }

  process.exit(result.ok ? 0 : 1);
}

main();
