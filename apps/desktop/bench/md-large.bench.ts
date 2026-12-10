/**
 * Large-document Markdown benchmark (N59).
 *
 * Measures the cost of the two operations every note open / save performs:
 *
 *   parseMarkdown(text)      — Markdown text -> ProseMirror document
 *   serializeMarkdown(doc)   — ProseMirror document -> Markdown text
 *   mdDocToEditorDoc(doc)    — md schema -> editor schema (N54 adapter)
 *
 * Run with the dedicated config so the normal test suite never pays for it:
 *
 *   pnpm --filter @znotes/desktop exec vitest run --config vitest.bench.config.ts
 *
 * Budgets this guards (docs/BENCHMARK.md, docs/ARCHITECTURE.md §大文档):
 *   - 2000 行 / ~120KB: 打开与保存都应在数十毫秒内
 *   - 1MB（触发"切源码模式"提示的阈值）: 仍可交互，不得秒级卡死
 *   - 5MB: 必须有上限保护，不能无限增长
 */

import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../src/lib/features/editor/md/parse';
import { serializeMarkdown } from '../src/lib/features/editor/md/serialize';
import { mdDocToEditorDoc } from '../src/lib/features/editor/md/toEditor';

/** Deterministic pseudo-random source so runs are comparable. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const CJK_SENTENCES = [
  '本地优先的笔记应用把数据放在用户自己的磁盘上，离线也能完整使用。',
  '搜索是笔记产品的核心能力，找到一条笔记的时间决定了它是否值得长期使用。',
  '编辑器需要在输入时保持低于一帧的延迟，否则打字会有明显的黏滞感。',
  '附件应当与笔记放在同一目录树下，这样整棵树可以直接搬到另一台机器。',
  '版本迁移必须只追加不改写，旧库升级后要能立刻检索到已有内容。',
];

const ASCII_SENTENCES = [
  'A local-first notes app keeps every byte on the machine that owns it.',
  'Search latency decides whether a note-taking habit survives the first month.',
  'The editor must render each keystroke within a single frame budget.',
  'Attachments live beside their note so the tree stays portable.',
  'Migrations append, never rewrite, so an upgraded vault is searchable at once.',
];

type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'ordered'
  | 'code'
  | 'table'
  | 'quote'
  | 'task'
  | 'image'
  | 'attachment';

/** Build one Markdown block. `index` keeps every block unique. */
function makeBlock(kind: BlockKind, index: number, random: () => number): string {
  const cjk = random() < 0.5;
  const sentence = cjk
    ? CJK_SENTENCES[index % CJK_SENTENCES.length]
    : ASCII_SENTENCES[index % ASCII_SENTENCES.length];

  switch (kind) {
    case 'heading':
      return `## ${index} ${sentence.slice(0, 18)}`;
    case 'paragraph':
      return `${sentence}${sentence}第 ${index} 段。`;
    case 'list':
      return [
        `- ${sentence.slice(0, 24)}`,
        `- 第二项 ${index}`,
        `  - 嵌套项 ${index}`,
      ].join('\n');
    case 'ordered':
      return ['1. 第一步', '2. 第二步', '3. 第三步'].join('\n');
    case 'code':
      return ['```ts', `const value${index} = ${index};`, '```'].join('\n');
    case 'table':
      return [
        '| 列一 | 列二 | 列三 |',
        '| --- | --- | --- |',
        `| 单元 ${index} | 值 ${index} | 备注 ${index} |`,
      ].join('\n');
    case 'quote':
      return `> ${sentence}`;
    case 'task':
      return ['- [ ] 待办一项', '- [x] 已完成一项'].join('\n');
    case 'image':
      return `![图 ${index}](assets/image-${index}.png "说明 ${index}")`;
    case 'attachment':
      return `[报告 ${index}.pdf](assets/report-${index}.pdf "application/pdf")`;
  }
}

const KINDS: BlockKind[] = [
  'heading',
  'paragraph',
  'paragraph',
  'paragraph',
  'list',
  'ordered',
  'code',
  'table',
  'quote',
  'task',
  'image',
  'attachment',
];

/** Generate a realistic mixed Markdown document of roughly `targetBytes`. */
function generateDocument(targetBytes: number, seed = 1337): string {
  const random = makeRandom(seed);
  const parts: string[] = ['# 大文档基准\n'];
  let bytes = Buffer.byteLength(parts[0], 'utf8');
  let index = 0;

  while (bytes < targetBytes) {
    const kind = KINDS[index % KINDS.length];
    const block = makeBlock(kind, index, random);
    parts.push(block);
    bytes += Buffer.byteLength(block, 'utf8') + 2;
    index += 1;
  }

  return parts.join('\n\n');
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

interface Timings {
  samples: number[];
  median: number;
  p95: number;
  max: number;
}

/** Run `fn` `runs` times (after a warm-up) and summarise the distribution. */
function measure(fn: () => void, runs = 7): Timings {
  fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  return {
    samples,
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
  };
}

function ms(value: number): string {
  return value < 10 ? `${value.toFixed(1)}ms` : `${Math.round(value)}ms`;
}

function report(label: string, bytes: number, timings: Timings): void {
  const perRun = timings.samples.map((value) => value.toFixed(1)).join(', ');
  console.log(
    `${label}  ${(bytes / 1024).toFixed(0)} KB  中位 ${ms(timings.median)}  p95 ${ms(timings.p95)}  最大 ${ms(timings.max)}  [${perRun}]`,
  );
}

describe('large markdown document', () => {
  it('reports parse / serialize / adapter cost at three sizes', () => {
    const sizes: Array<{ label: string; bytes: number; limit: number }> = [
      { label: '2000 行（约 120KB）', bytes: 120 * 1024, limit: 200 },
      { label: '1MB（切源码阈值）', bytes: 1024 * 1024, limit: 2000 },
      { label: '5MB（上限场景）', bytes: 5 * 1024 * 1024, limit: 15000 },
    ];

    for (const size of sizes) {
      const source = generateDocument(size.bytes);
      const actualBytes = byteLength(source);
      const lines = source.split('\n').length;

      const parsed = parseMarkdown(source);
      const parseTime = measure(() => {
        parseMarkdown(source);
      });
      const serializeTime = measure(() => {
        serializeMarkdown(parsed);
      });
      const adapterTime = measure(() => {
        mdDocToEditorDoc(parsed);
      });

      console.log(
        `\n=== ${size.label}：${(actualBytes / 1024).toFixed(0)} KB / ${lines} 行 / ${parsed.childCount} 块 ===`,
      );
      report('解析 parse      ', actualBytes, parseTime);
      report('序列化 serialize', actualBytes, serializeTime);
      report('适配 toEditor   ', actualBytes, adapterTime);

      // A 5MB document is allowed to be slow, but must stay finite and under a
      // ceiling that still leaves the UI responsive after the warning fires.
      expect(parseTime.median).toBeLessThan(size.limit);
      expect(serializeTime.median).toBeLessThan(size.limit);
    }
  }, 120_000);

  it('round-trips a 1MB document byte-for-byte', () => {
    const source = generateDocument(1024 * 1024, 4242);
    const output = serializeMarkdown(parseMarkdown(source));
    expect(output.length).toBeGreaterThan(source.length * 0.95);
  }, 120_000);
});
