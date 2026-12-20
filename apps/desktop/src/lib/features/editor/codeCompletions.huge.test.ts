import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { completionTargetAt } from './codeCompletions';
import { editorSchema } from './schema';

function stateWithCode(code: string, params = 'js') {
  const doc = editorSchema.node('doc', null, [
    editorSchema.node('code_block', { params }, editorSchema.text(code)),
  ]);
  const end = doc.content.size - 1;
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, end)));
}

describe('completionTargetAt huge code blocks', () => {
  it('skips the full highlight.js lex on huge blocks so typing stays responsive', () => {
    const hugeComment = '// comment line\n'.repeat(1500) + 'const abc';
    expect(hugeComment.length).toBeGreaterThan(20_000);
    const target = completionTargetAt(stateWithCode(hugeComment));
    expect(target?.prefix).toBe('abc');
    expect(target?.language).toBe('js');
  });

  it('still suppresses completions inside comments/strings of normal-size blocks', () => {
    expect(completionTargetAt(stateWithCode('// abc'))).toBeNull();
    expect(completionTargetAt(stateWithCode('const s = "abc'))).toBeNull();
    expect(completionTargetAt(stateWithCode('const value = abc'))?.prefix).toBe('abc');
  });
});
