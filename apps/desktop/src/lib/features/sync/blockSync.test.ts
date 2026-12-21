import { describe, expect, it } from 'vitest';
import {
  applyBlockOps,
  applyRemoteOps,
  blockTexts,
  cellHash,
  diffBlocks,
  findBlockIndex,
  mergeBlockText,
  parseBlockDoc,
  parseTableBlock,
  renderBlockDoc,
  updateTableCell,
  type BlockOp,
} from './blockSync';
import { textFingerprint } from './textPatch';

describe('blockSync document splitting', () => {
  it('splits and renders Markdown losslessly', () => {
    const md = '# 标题\n\n第一段\n\n- 项目一\n- 项目二\n\n> 引用\n>\n> 第二行\n';
    const doc = parseBlockDoc(md);
    expect(blockTexts(doc)).toEqual([
      '# 标题',
      '第一段',
      '- 项目一\n- 项目二',
      '> 引用\n>\n> 第二行',
    ]);
    expect(renderBlockDoc(doc)).toBe(md);
  });

  it('keeps blank lines inside fences, callouts and details', () => {
    const md =
      '前\n\n```rust\nfn a() {}\n\nfn b() {}\n```\n\n:::info\n第一段\n\n第二段\n:::\n\n<details markdown="1">\n<summary>标题</summary>\n\n内容\n\n</details>\n\n尾';
    const doc = parseBlockDoc(md);
    expect(doc.nodes.length).toBe(5);
    expect(doc.nodes[1].text.startsWith('```rust')).toBe(true);
    expect(doc.nodes[1].text).toContain('\n\nfn b');
    expect(doc.nodes[2].text.startsWith(':::info')).toBe(true);
    expect(doc.nodes[2].text).toContain('\n\n第二段');
    expect(doc.nodes[3].text.startsWith('<details')).toBe(true);
    expect(doc.nodes[3].text).toContain('\n\n内容');
    expect(renderBlockDoc(doc)).toBe(md);
  });

  it('resolves repeated blocks by hint / proximity', () => {
    const blocks = ['重复', '其它', '重复'];
    const hash = textFingerprint('重复');
    expect(findBlockIndex(blocks, hash)).toBe(0);
    expect(findBlockIndex(blocks, hash, 2)).toBe(2);
    expect(findBlockIndex(blocks, hash, 1)).toBe(2);
  });
});

describe('blockSync tables', () => {
  it('parses escaped pipes and sidecars and updates cells', () => {
    const block =
      '| 名称 | 说明 |\n| --- | :---: |\n| a \\| b | 文本 |\n<!-- znotes-table {"cols":[100]} -->';
    const table = parseTableBlock(block)!;
    expect(table.header).toEqual(['名称', '说明']);
    expect(table.delimiter).toEqual(['---', ':---:']);
    expect(table.rows[0]).toEqual(['a \\| b', '文本']);
    expect(table.tail).toBe('\n<!-- znotes-table {"cols":[100]} -->');
    const updated = updateTableCell(block, 1, 0, 'c | d')!;
    // The pipe is escaped so the table stays parseable.
    expect(parseTableBlock(updated)!.rows[0][0]).toBe('c \\| d');
    expect(updated).toContain('<!-- znotes-table {"cols":[100]} -->');
  });

  it('treats different cells of the same table as independent units', () => {
    const baseBlock = '| 列一 | 列二 |\n| --- | --- |\n| A | B |';
    const doc = parseBlockDoc(baseBlock);
    const base = [baseBlock];
    const localA = '| 列一 | 列二 |\n| --- | --- |\n| A1 | B |';
    const localB = '| 列一 | 列二 |\n| --- | --- |\n| A | B1 |';
    const aOps = diffBlocks(base, [localA]);
    const bOps = diffBlocks(base, [localB]);
    expect(aOps[0].op).toBe('update_cell');
    expect(bOps[0].op).toBe('update_cell');
    const ra = applyBlockOps(doc, aOps);
    const rb = applyBlockOps(doc, bOps);
    expect(ra[0].status).toBe('ok');
    expect(rb[0].status).toBe('ok');
    expect(parseTableBlock(doc.nodes[0].text)!.rows[0]).toEqual(['A1', 'B1']);
  });
});

describe('blockSync operations and merge', () => {
  it('applies concurrent edits on different blocks', () => {
    const base = ['块一', '块二', '块三'];
    const aOps = diffBlocks(base, ['块一改', '块二', '块三']);
    const bOps = diffBlocks(base, ['块一', '块二', '块三改']);
    const doc = parseBlockDoc('块一\n\n块二\n\n块三\n');
    expect(applyBlockOps(doc, aOps)[0].status).toBe('ok');
    expect(applyBlockOps(doc, bOps)[0].status).toBe('ok');
    expect(blockTexts(doc)).toEqual(['块一改', '块二', '块三改']);
  });

  it('applies insert and delete anchored on surviving blocks', () => {
    const doc = parseBlockDoc('甲\n\n乙\n\n丙\n');
    const ops: BlockOp[] = [
      { op: 'insert', after_hash: textFingerprint('甲'), content: '新' },
      { op: 'delete', base_hash: textFingerprint('乙'), hint: 1 },
    ];
    const results = applyBlockOps(doc, ops);
    expect(results[0]).toMatchObject({ status: 'ok', index: 1 });
    expect(results[1].status).toBe('ok');
    expect(blockTexts(doc)).toEqual(['甲', '新', '丙']);
    expect(renderBlockDoc(doc)).toBe('甲\n\n新\n\n丙\n');
  });

  it('merges non-overlapping lines of one block and flags true conflicts', () => {
    expect(mergeBlockText('第一行\n第二行\n第三行', '第一行改\n第二行\n第三行', '第一行\n第二行\n第三行改')).toEqual({
      text: '第一行改\n第二行\n第三行改',
      conflict: false,
    });
    expect(mergeBlockText('同一行', '本地改', '远端改')).toEqual({
      text: '本地改',
      conflict: true,
    });
    expect(mergeBlockText('abcdef', 'Xbcdef', 'abcdeY')).toEqual({
      text: 'XbcdeY',
      conflict: false,
    });
  });

  it('merges remote ops while local edits on other blocks are pending', () => {
    const localDoc = parseBlockDoc('本地改一\n\n块二\n\n块三\n');
    const baseline = ['块一', '块二', '块三'];
    const ops = diffBlocks(baseline, ['块一', '块二', '块三改']);
    const outcome = applyRemoteOps(localDoc, baseline, ops);
    expect(outcome).toEqual({ localChanged: true, needResync: false, conflicts: 0 });
    expect(blockTexts(localDoc)).toEqual(['本地改一', '块二', '块三改']);
    expect(baseline).toEqual(['块一', '块二', '块三改']);
  });

  it('merges remote ops into the same block the local user edited', () => {
    const localDoc = parseBlockDoc('第一行本地\n第二行\n第三行\n');
    const baseline = ['第一行\n第二行\n第三行'];
    const ops = diffBlocks(baseline, ['第一行\n第二行\n第三行远端']);
    const outcome = applyRemoteOps(localDoc, baseline, ops);
    expect(outcome.localChanged).toBe(true);
    expect(outcome.conflicts).toBe(0);
    expect(localDoc.nodes[0].text).toBe('第一行本地\n第二行\n第三行远端');
  });

  it('moves blocks and keeps extra blank lines / repeated blocks', () => {
    const doc = parseBlockDoc('甲\n\n乙\n\n丙\n');
    const results = applyBlockOps(doc, [{
      op: 'move',
      base_hash: textFingerprint('丙'),
      after_hash: textFingerprint('甲'),
      hint: 2,
    }]);
    expect(results[0]).toMatchObject({ status: 'ok', index: 1 });
    expect(blockTexts(doc)).toEqual(['甲', '丙', '乙']);
    expect(renderBlockDoc(doc)).toBe('甲\n\n丙\n\n乙\n');

    const spaced = '甲\n\n\n\n甲\n\n乙\n';
    const parsed = parseBlockDoc(spaced);
    expect(blockTexts(parsed)).toEqual(['甲', '甲', '乙']);
    expect(renderBlockDoc(parsed)).toBe(spaced);
  });

  it('keeps both cell edits when the same table receives two remote cell ops', () => {
    const baseBlock = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    const localDoc = parseBlockDoc(baseBlock);
    const baseline = [baseBlock];
    const ops: BlockOp[] = [
      {
        op: 'update_cell',
        base_hash: textFingerprint(baseBlock),
        row: 1,
        col: 0,
        base_cell_hash: cellHash('1'),
        content: '1x',
      },
      {
        op: 'update_cell',
        base_hash: textFingerprint(baseBlock),
        row: 1,
        col: 1,
        base_cell_hash: cellHash('2'),
        content: '2y',
      },
    ];
    const outcome = applyRemoteOps(localDoc, baseline, ops);
    expect(outcome.needResync).toBe(false);
    expect(parseTableBlock(localDoc.nodes[0].text)!.rows[0]).toEqual(['1x', '2y']);
  });
});
