#!/usr/bin/env node
/**
 * bench-size.mjs — 首屏 JS（gzip）与安装包体积门禁
 *
 * 口径（见 docs/BENCHMARK.md）：
 *   - 首屏 JS：apps/desktop/dist/index.html 中初始加载的 <script type="module">
 *     与 <link rel="modulepreload"> 指向的 .js，逐个 gzip 后求和（不含动态 import）。
 *   - 安装包：--bundle 指定目录（默认 target/release/bundle/nsis 与
 *     apps/desktop/src-tauri/target/release/bundle/nsis）下最新的 .exe。
 *     CI 下载 artifact 后路径可能嵌套（如 target/release/bundle/nsis/*.exe），
 *     因此查找是递归的，最大深度 BUNDLE_SCAN_MAX_DEPTH 层，并跳过 node_modules/.git。
 *
 * 门禁：
 *   initial_js_gzip_kb > 150        → exit 1
 *   installer_bytes   > 6 * 1024**2 → exit 1
 *   未找到安装包：默认跳过（向后兼容）；带 --require-installer 时 exit 1
 *
 * 用法：node scripts/bench-size.mjs [--root <仓库根>] [--bundle <nsis 目录>] [--require-installer] [--json]
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const INITIAL_JS_LIMIT_KB = 150;
const INSTALLER_LIMIT_BYTES = 6 * 1024 * 1024;
const BUNDLE_SCAN_MAX_DEPTH = 6;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git']);
const KB = 1024;

function parseArgs(argv) {
  const opts = { root: resolve(__dirname, '..'), json: false, bundle: null, requireInstaller: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] ?? '.');
    else if (a === '--bundle') opts.bundle = resolve(argv[++i] ?? '.');
    else if (a === '--require-installer') opts.requireInstaller = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        '用法: node scripts/bench-size.mjs [--root <仓库根>] [--bundle <nsis 目录>] [--require-installer] [--json]',
      );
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

/**
 * 递归收集 root 下的 .exe，最多下探 maxDepth 层（root 自身为第 0 层）。
 * 跳过 node_modules / .git 与不可读目录；不跟随符号链接（避免环）。
 */
function collectExeFiles(root, maxDepth) {
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // 目录不存在或不可读：跳过，由调用方汇总为“未找到”
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIR_NAMES.has(ent.name)) continue;
        if (depth + 1 <= maxDepth) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!ent.isFile()) continue; // 符号链接/设备文件不计
      if (!ent.name.toLowerCase().endsWith('.exe')) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      out.push({ file: full, name: ent.name, bytes: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

/**
 * 在候选目录（递归，深度上限 BUNDLE_SCAN_MAX_DEPTH）中查找最新的 NSIS .exe。
 * 优先文件名含 setup/installer 的 .exe；没有则退回任意 .exe（兼容自定义产物名）。
 * CI 的 upload-artifact 会把多条路径取公共祖先打包，下载后变成
 * `ci-artifacts/nsis/target/release/bundle/nsis/*.exe`，因此必须递归查找。
 */
function findLatestInstaller(nsisDirs) {
  const entries = [];
  for (const dir of nsisDirs) {
    if (!existsSync(dir)) continue;
    entries.push(...collectExeFiles(dir, BUNDLE_SCAN_MAX_DEPTH));
  }
  if (entries.length === 0) return null;
  const preferred = entries.filter((e) => /setup|installer/i.test(e.name));
  const pool = preferred.length > 0 ? preferred : entries;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return pool[0] ?? null;
}

function fmtKb(n) {
  return `${n.toFixed(2)} KB`;
}

function fmtBytes(n) {
  return `${(n / KB).toFixed(2)} KB (${n} B)`;
}

function installerNotFoundMessage(nsisDirs) {
  return [
    '未找到 NSIS 安装包，但已指定 --require-installer，门禁判定为失败。',
    `已扫描根目录（递归深度 ${BUNDLE_SCAN_MAX_DEPTH} 层）:`,
    ...nsisDirs.map((d) => `  - ${d}`),
    '提示: 需先执行 tauri build 生成 NSIS 安装包；CI 上下载 artifact 后路径可能为 <根>/target/release/bundle/nsis/*.exe。',
  ].join('\n');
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
  const installerMissing = installer === null;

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
    // 新增字段（向后兼容）：调用方据此区分“未找到但允许跳过”与“必须找到”。
    requireInstaller: opts.requireInstaller,
    bundleRoots: nsisDirs,
    bundleScanMaxDepth: BUNDLE_SCAN_MAX_DEPTH,
  };

  const initialFail = totalGzipKb > INITIAL_JS_LIMIT_KB;
  const installerFail = installer ? installer.bytes > INSTALLER_LIMIT_BYTES : false;
  const installerSkipped = installerMissing && !opts.requireInstaller;
  const installerMissingRequired = installerMissing && opts.requireInstaller;

  result.gates = {
    initialJs: initialFail ? 'fail' : 'pass',
    installer: installerMissingRequired ? 'fail' : installerSkipped ? 'skipped' : installerFail ? 'fail' : 'pass',
  };
  result.ok = !initialFail && !installerFail && !installerMissingRequired;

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
    } else if (!installerMissingRequired) {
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
      if (installerMissingRequired) {
        console.error('  - installer 未找到，但已指定 --require-installer');
      }
    } else {
      console.log('[bench-size] ✅ 通过');
    }
  }

  // 无论 --json 与否都把“缺安装包”的定位信息写到 stderr，CI 日志才能看出扫过哪些根。
  if (installerMissingRequired) {
    console.error(`\n[bench-size] ${installerNotFoundMessage(nsisDirs)}`);
  }

  process.exit(result.ok ? 0 : 1);
}

main();
