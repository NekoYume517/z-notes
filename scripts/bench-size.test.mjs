// scripts/bench-size.test.mjs — N49: installer 门禁不得静默跳过
//
// 用子进程跑真实 CLI，断言退出码与 --json 输出，覆盖：
//   1. --bundle 递归能找到嵌套目录里的安装包（模拟 CI artifact 解压后的
//      ci-artifacts/nsis/target/release/bundle/nsis/*.exe）
//   2. 空目录 + --require-installer → exit 1，gates.installer=fail
//   3. 空目录不带开关 → exit 0，gates.installer=skipped（向后兼容）
//   4. 文件名含 setup/installer 的 .exe 优先于更新的无关 .exe

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'bench-size.mjs');

/** 造一个最小可用的 --root：apps/desktop/dist/index.html + 一个小 js。 */
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'bench-size-root-'));
  const dist = join(root, 'apps', 'desktop', 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'assets', 'index-abc.js'), 'console.log("hi");\n');
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><script type="module" src="./assets/index-abc.js"></script></head><body></body></html>',
  );
  return root;
}

function run(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // 非 --json 模式或解析失败时保持 null
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function makeBundleTree(base, { nested = true } = {}) {
  const dir = nested ? join(base, 'target', 'release', 'bundle', 'nsis') : join(base, 'nsis');
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, 'Z-Notes_0.1.0_x64-setup.exe');
  writeFileSync(exe, Buffer.alloc(4096, 7));
  return exe;
}

const roots = [];
function trackedRoot() {
  const root = makeRoot();
  roots.push(root);
  return root;
}

test.after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

test('嵌套目录中的安装包能被递归找到（--require-installer 通过）', () => {
  const root = trackedRoot();
  const bundle = join(root, 'ci-artifacts', 'nsis');
  const exe = makeBundleTree(bundle, { nested: true });
  const { status, json, stderr } = run([
    '--root', root,
    '--bundle', bundle,
    '--require-installer',
    '--json',
  ]);
  assert.equal(status, 0, `stderr=${stderr}`);
  assert.equal(json.gates.installer, 'pass');
  assert.equal(json.gates.initialJs, 'pass');
  assert.equal(json.installer.file, 'Z-Notes_0.1.0_x64-setup.exe');
  assert.equal(json.installer.path, exe);
  assert.equal(json.installer.bytes, 4096);
  assert.equal(json.ok, true);
  // 新增字段不破坏旧字段：既有消费者依赖的键仍在
  assert.equal(typeof json.initialJsGzipKb, 'number');
  assert.equal(json.initialJsLimitKb, 150);
  assert.equal(json.installerLimitBytes, 6 * 1024 * 1024);
});

test('空目录 + --require-installer → exit 1 且 installer=fail', () => {
  const root = trackedRoot();
  const bundle = join(root, 'empty-bundle');
  mkdirSync(bundle, { recursive: true });
  const { status, json, stderr } = run([
    '--root', root,
    '--bundle', bundle,
    '--require-installer',
    '--json',
  ]);
  assert.equal(status, 1);
  assert.equal(json.gates.installer, 'fail');
  assert.equal(json.installer, null);
  assert.equal(json.ok, false);
  assert.equal(json.requireInstaller, true);
  assert.equal(json.bundleRoots[0], bundle);
  assert.equal(typeof json.bundleScanMaxDepth, 'number');
  assert.match(stderr, /require-installer/);
});

test('目录不存在 + --require-installer → exit 1', () => {
  const root = trackedRoot();
  const { status, json } = run([
    '--root', root,
    '--bundle', join(root, 'does-not-exist'),
    '--require-installer',
    '--json',
  ]);
  assert.equal(status, 1);
  assert.equal(json.gates.installer, 'fail');
});

test('空目录不带开关 → exit 0 且 installer=skipped（向后兼容）', () => {
  const root = trackedRoot();
  const bundle = join(root, 'empty-bundle');
  mkdirSync(bundle, { recursive: true });
  const { status, json } = run(['--root', root, '--bundle', bundle, '--json']);
  assert.equal(status, 0);
  assert.equal(json.gates.installer, 'skipped');
  assert.equal(json.installer, null);
  assert.equal(json.requireInstaller, false);
  assert.equal(json.ok, true);
});

test('setup/installer 命名的 .exe 优先于更新的无关 .exe', () => {
  const root = trackedRoot();
  const bundle = join(root, 'bundle');
  mkdirSync(join(bundle, 'a', 'b'), { recursive: true });
  writeFileSync(join(bundle, 'a', 'b', 'Z-Notes-setup.exe'), Buffer.alloc(1024, 1));
  // 更新但无关的 exe：不应被选中
  writeFileSync(join(bundle, 'some-helper.exe'), Buffer.alloc(2048, 2));
  const { status, json } = run(['--root', root, '--bundle', bundle, '--require-installer', '--json']);
  assert.equal(status, 0);
  assert.equal(json.installer.file, 'Z-Notes-setup.exe');
});

test('超过深度上限的安装包不被扫描到（require 模式下 fail）', () => {
  const root = trackedRoot();
  const bundle = join(root, 'bundle');
  const deep = join(bundle, ...Array.from({ length: 8 }, (_, i) => `d${i}`));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'Z-Notes-setup.exe'), Buffer.alloc(1024, 3));
  const { status, json } = run(['--root', root, '--bundle', bundle, '--require-installer', '--json']);
  assert.equal(status, 1);
  assert.equal(json.gates.installer, 'fail');
});
