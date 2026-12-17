/**
 * LaTeX completion for the formula editor, built on the open-source
 * `codemirror-lang-latex` package (GitHub TeXlyre/codemirror-lang-latex, AGPL-3.0-or-later).
 *
 * Its `latexCompletionSource` supplies the command, environment, package and
 * argument completions from the package's own LaTeX command/symbol tables. This
 * module only adapts it to a *math* formula field:
 *
 *  - the editor content is implicitly math mode (no `$` delimiters), so the
 *    package's math-only commands (`latexCompletions.mathCommands`) are merged
 *    into the command results;
 *  - a small Chinese keyword alias layer (分数, 根号, 矩阵 …) maps everyday
 *    Chinese words onto the same package commands, preserving the Chinese
 *    association feature without maintaining a separate command catalog.
 */
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import {
  commandIndex,
  latexCompletionSource,
  latexCompletions,
  latexEnvironments,
} from 'codemirror-lang-latex';

/** Initial source inserted by the toolbar/context menu/slash commands. */
export const DEFAULT_MATH_BLOCK_SOURCE = '\\frac{a}{b}';
export const DEFAULT_MATH_INLINE_SOURCE = 'x^2';

interface ChineseAlias {
  words: readonly string[];
  label: string;
  template: string;
}

/**
 * Everyday Chinese names for common LaTeX commands. Small on purpose: the
 * command catalog itself comes from `codemirror-lang-latex`; this table only
 * adds search words and an argument template.
 */
export const CHINESE_LATEX_ALIASES: readonly ChineseAlias[] = [
  { words: ['分数', '分式', '分数线'], label: '\\frac', template: '\\frac{}{}' },
  { words: ['根号', '平方根', '开方'], label: '\\sqrt', template: '\\sqrt{}' },
  { words: ['次根号', 'n次根号'], label: '\\sqrt[n]', template: '\\sqrt[]{}' },
  { words: ['求和', '求和符号'], label: '\\sum', template: '\\sum_{}^{}' },
  { words: ['积分', '积分号'], label: '\\int', template: '\\int_{}^{}' },
  { words: ['连乘', '连乘符号'], label: '\\prod', template: '\\prod_{}^{}' },
  { words: ['极限'], label: '\\lim', template: '\\lim_{}' },
  { words: ['二项式', '组合数'], label: '\\binom', template: '\\binom{}{}' },
  { words: ['矩阵'], label: '\\begin{matrix}', template: '\\begin{matrix}\n  \n\\end{matrix}' },
  { words: ['圆括号矩阵'], label: '\\begin{pmatrix}', template: '\\begin{pmatrix}\n  \n\\end{pmatrix}' },
  { words: ['方括号矩阵'], label: '\\begin{bmatrix}', template: '\\begin{bmatrix}\n  \n\\end{bmatrix}' },
  { words: ['分段', '分段函数'], label: '\\begin{cases}', template: '\\begin{cases}\n  \n\\end{cases}' },
  { words: ['对齐', '多行对齐'], label: '\\begin{aligned}', template: '\\begin{aligned}\n  \n\\end{aligned}' },
  { words: ['文本', '文字'], label: '\\text', template: '\\text{}' },
  { words: ['粗体'], label: '\\mathbf', template: '\\mathbf{}' },
  { words: ['黑板粗体', '集合'], label: '\\mathbb', template: '\\mathbb{}' },
  { words: ['花体'], label: '\\mathcal', template: '\\mathcal{}' },
  { words: ['向量'], label: '\\vec', template: '\\vec{}' },
  { words: ['上划线'], label: '\\overline', template: '\\overline{}' },
  { words: ['下划线'], label: '\\underline', template: '\\underline{}' },
  { words: ['尖帽'], label: '\\hat', template: '\\hat{}' },
  { words: ['横线'], label: '\\bar', template: '\\bar{}' },
  { words: ['波浪号'], label: '\\tilde', template: '\\tilde{}' },
  { words: ['无穷', '无穷大'], label: '\\infty', template: '\\infty' },
  { words: ['乘号', '乘以'], label: '\\times', template: '\\times' },
  { words: ['除号', '除以'], label: '\\div', template: '\\div' },
  { words: ['点乘'], label: '\\cdot', template: '\\cdot' },
  { words: ['不等号', '不等于'], label: '\\neq', template: '\\neq' },
  { words: ['小于等于'], label: '\\leq', template: '\\leq' },
  { words: ['大于等于'], label: '\\geq', template: '\\geq' },
  { words: ['约等于'], label: '\\approx', template: '\\approx' },
  { words: ['属于'], label: '\\in', template: '\\in' },
  { words: ['子集'], label: '\\subseteq', template: '\\subseteq' },
  { words: ['箭头'], label: '\\to', template: '\\to' },
  { words: ['阿尔法'], label: '\\alpha', template: '\\alpha' },
  { words: ['贝塔'], label: '\\beta', template: '\\beta' },
  { words: ['伽马'], label: '\\gamma', template: '\\gamma' },
  { words: ['德尔塔'], label: '\\delta', template: '\\delta' },
  { words: ['西塔'], label: '\\theta', template: '\\theta' },
  { words: ['拉姆达'], label: '\\lambda', template: '\\lambda' },
  { words: ['派'], label: '\\pi', template: '\\pi' },
  { words: ['西格玛'], label: '\\sigma', template: '\\sigma' },
  { words: ['欧米伽'], label: '\\omega', template: '\\omega' },
];

/** Insert a template and put the caret inside its first `{}` group. */
export function applyLatexTemplate(template: string): Completion['apply'] {
  return (view, _completion, from, to) => {
    const group = template.indexOf('{}');
    const offset = group === -1 ? template.length : group + 1;
    view.dispatch({
      changes: { from, to, insert: template },
      selection: { anchor: from + offset },
    });
  };
}

/** Build a completion option from the OSS command table. */
function commandCompletion(command: string, boost = 1): Completion {
  const info = commandIndex.get(command);
  return {
    label: command,
    type: info?.detail ? 'variable' : 'function',
    detail: info?.detail ?? info?.package ?? '数学符号',
    apply: info?.template ? applyLatexTemplate(info.template) : command,
    boost,
  };
}

const baseCompletion = latexCompletionSource(true);
const commandSet = new Set(latexCompletions.commands);
const MATH_ONLY_COMMANDS = [...new Set(latexCompletions.mathCommands)].filter(
  (command) => !commandSet.has(command),
);
const MATH_ONLY_OPTIONS: readonly Completion[] = MATH_ONLY_COMMANDS.map((command) =>
  commandCompletion(command),
);

/** Math-only environments the OSS source hides outside explicit math mode. */
const MATH_ONLY_ENVIRONMENTS = latexEnvironments.filter(
  (environment) => environment.mathOnly,
);

/**
 * Apply an environment completion. Mirrors the OSS package's behaviour for
 * `\begin{env}` (closes the brace and appends `\end{env}`) and `\end{env}`.
 */
function environmentCompletion(
  name: string,
  packageName: string | undefined,
  isBegin: boolean,
): Completion {
  return {
    label: name,
    type: 'class',
    detail: packageName,
    boost: 1,
    apply: (view, _completion, from, to) => {
      const line = view.state.doc.lineAt(from);
      const nextChar = view.state.sliceDoc(to, to + 1);
      const effectiveTo = nextChar === '}' ? to + 1 : to;
      if (!isBegin) {
        view.dispatch({
          changes: { from, to: effectiveTo, insert: `${name}}` },
          selection: { anchor: from + name.length + 1 },
        });
        return;
      }
      const indent = /^(\s*)/.exec(line.text)?.[1] ?? '';
      const inner = `${indent}  `;
      view.dispatch({
        changes: {
          from,
          to: effectiveTo,
          insert: `${name}}\n${inner}\n${indent}\\end{${name}}`,
        },
        selection: { anchor: from + name.length + 1 + inner.length + 1 },
      });
    },
  };
}

function chineseCompletions(query: string): Completion[] {
  const starts: ChineseAlias[] = [];
  const includes: ChineseAlias[] = [];
  for (const alias of CHINESE_LATEX_ALIASES) {
    if (alias.words.some((word) => word.startsWith(query))) starts.push(alias);
    else if (alias.words.some((word) => word.includes(query) || query.includes(word))) {
      includes.push(alias);
    }
  }
  const seen = new Set<string>();
  const options: Completion[] = [];
  for (const alias of [...starts, ...includes]) {
    if (seen.has(alias.label)) continue;
    seen.add(alias.label);
    const info = commandIndex.get(alias.label);
    options.push({
      label: alias.label,
      type: 'function',
      detail: alias.words[0],
      info: info?.template,
      apply: applyLatexTemplate(alias.template),
      boost: 2,
    });
  }
  return options;
}

/**
 * CodeMirror completion source for the formula editor: the OSS LaTeX
 * completions plus math-only commands and the Chinese alias layer.
 */
export function mathCompletionSource(): (
  context: CompletionContext,
) => CompletionResult | null {
  return (context) => {
    const cjk = context.matchBefore(/[\u4e00-\u9fff]+$/);
    if (cjk) {
      const options = chineseCompletions(cjk.text);
      if (options.length === 0) return null;
      return {
        from: cjk.from,
        options,
        validFor: /^[\u4e00-\u9fff]*$/,
        // Chinese keywords deliberately match commands whose labels are
        // ASCII; the alias table already did the ranking.
        filter: false,
      };
    }

    const command = context.matchBefore(/\\([a-zA-Z]*)$/);
    const result = baseCompletion(context);

    // `\begin{…` / `\end{…`: the formula field is always in math mode, so add
    // the math-only environments the OSS source would otherwise omit.
    const environment = context.matchBefore(/\\(begin|end)\{([a-zA-Z*]*)$/);
    if (environment) {
      const isBegin = environment.text.startsWith('\\begin');
      const envFrom = environment.from + environment.text.lastIndexOf('{') + 1;
      const mathEnvs = MATH_ONLY_ENVIRONMENTS.map((entry) =>
        environmentCompletion(entry.name, entry.package, isBegin),
      );
      if (!result) {
        return { from: envFrom, options: mathEnvs, validFor: /^[a-zA-Z*]*$/ };
      }
      const labels = new Set(result.options.map((option) => option.label));
      const extras = mathEnvs.filter((option) => !labels.has(option.label));
      if (extras.length === 0) return result;
      return { ...result, options: [...result.options, ...extras] };
    }

    if (!command) return result;
    if (!result) {
      return {
        from: command.from,
        options: [...MATH_ONLY_OPTIONS],
        validFor: /^\\?[a-zA-Z]*$/,
      };
    }
    const labels = new Set(result.options.map((option) => option.label));
    const extras = MATH_ONLY_OPTIONS.filter((option) => !labels.has(option.label));
    if (extras.length === 0) return result;
    return { ...result, options: [...result.options, ...extras] };
  };
}
