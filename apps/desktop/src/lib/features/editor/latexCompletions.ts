/**
 * LaTeX completion catalog + pure matching/insertion helpers for the math
 * editor. Kept DOM-free so the completion menu, bracket pairing and tests can
 * share one implementation.
 *
 * Templates use `$0` to mark where the caret lands after insertion (for
 * example `\frac{$0}{}` puts the caret inside the numerator braces).
 */

export interface LatexCompletionItem {
  /** Command shown in the menu, e.g. `\frac`. */
  label: string;
  /** Text inserted when accepted. */
  insert: string;
  /** Caret offset inside `insert` after accepting. */
  cursorOffset: number;
  /** Short Chinese description shown on the right. */
  detail: string;
  /** Extra search terms (Chinese names, aliases). */
  keywords: readonly string[];
}

function item(
  label: string,
  template: string,
  detail: string,
  keywords: readonly string[] = [],
): LatexCompletionItem {
  const marker = template.indexOf('$0');
  const insert = marker === -1 ? template : template.replace('$0', '');
  return {
    label,
    insert,
    cursorOffset: marker === -1 ? insert.length : marker,
    detail,
    keywords,
  };
}

const GREEK_LOWER = [
  ['alpha', 'α', '阿尔法'],
  ['beta', 'β', '贝塔'],
  ['gamma', 'γ', '伽马'],
  ['delta', 'δ', '德尔塔'],
  ['epsilon', 'ε', '艾普西龙'],
  ['zeta', 'ζ', '泽塔'],
  ['eta', 'η', '伊塔'],
  ['theta', 'θ', '西塔'],
  ['iota', 'ι', '约塔'],
  ['kappa', 'κ', '卡帕'],
  ['lambda', 'λ', '拉姆达'],
  ['mu', 'μ', '缪'],
  ['nu', 'ν', '纽'],
  ['xi', 'ξ', '克西'],
  ['pi', 'π', '派'],
  ['rho', 'ρ', '柔'],
  ['sigma', 'σ', '西格玛'],
  ['tau', 'τ', '陶'],
  ['upsilon', 'υ', '宇普西龙'],
  ['phi', 'φ', '斐'],
  ['chi', 'χ', '卡'],
  ['psi', 'ψ', '普西'],
  ['omega', 'ω', '欧米伽'],
] as const;

const GREEK_UPPER = [
  ['Gamma', 'Γ', '大写伽马'],
  ['Delta', 'Δ', '大写德尔塔'],
  ['Theta', 'Θ', '大写西塔'],
  ['Lambda', 'Λ', '大写拉姆达'],
  ['Xi', 'Ξ', '大写克西'],
  ['Pi', 'Π', '大写派'],
  ['Sigma', 'Σ', '大写西格玛'],
  ['Phi', 'Φ', '大写斐'],
  ['Psi', 'Ψ', '大写普西'],
  ['Omega', 'Ω', '大写欧米伽'],
] as const;

const OPERATORS = [
  ['times', '×', '乘号'],
  ['cdot', '·', '点乘'],
  ['div', '÷', '除号'],
  ['pm', '±', '正负号'],
  ['mp', '∓', '负正号'],
  ['le', '≤', '小于等于'],
  ['leq', '≤', '小于等于'],
  ['ge', '≥', '大于等于'],
  ['geq', '≥', '大于等于'],
  ['ne', '≠', '不等于'],
  ['neq', '≠', '不等于'],
  ['approx', '≈', '约等于'],
  ['equiv', '≡', '恒等于'],
  ['sim', '∼', '相似'],
  ['propto', '∝', '正比于'],
  ['to', '→', '趋于'],
  ['rightarrow', '→', '右箭头'],
  ['leftarrow', '←', '左箭头'],
  ['leftrightarrow', '↔', '双向箭头'],
  ['Rightarrow', '⇒', '推出'],
  ['Leftarrow', '⇐', '反向推出'],
  ['in', '∈', '属于'],
  ['notin', '∉', '不属于'],
  ['subset', '⊂', '子集'],
  ['subseteq', '⊆', '子集或等于'],
  ['cup', '∪', '并集'],
  ['cap', '∩', '交集'],
  ['forall', '∀', '任意'],
  ['exists', '∃', '存在'],
  ['infty', '∞', '无穷'],
  ['partial', '∂', '偏导'],
  ['nabla', '∇', '梯度'],
] as const;

/** Every completion candidate, roughly ordered by everyday usefulness. */
export const LATEX_COMPLETIONS: readonly LatexCompletionItem[] = [
  item('\\frac', '\\frac{$0}{}', '分数', ['fraction', 'fenshu', '分子', '分母']),
  item('\\sqrt', '\\sqrt{$0}', '平方根', ['sqrt', '根号', 'genhao']),
  item('\\sqrt[n]', '\\sqrt[$0]{}', 'n 次根号', ['root', '根式']),
  item('\\sum', '\\sum_{$0}^{}', '求和', ['sum', '求和符号', 'qiuhe']),
  item('\\int', '\\int_{$0}^{}', '积分', ['integral', 'jifen']),
  item('\\prod', '\\prod_{$0}^{}', '连乘', ['product', 'liancheng']),
  item('\\lim', '\\lim_{$0 \\to }', '极限', ['limit', 'jixian']),
  item('\\binom', '\\binom{$0}{}', '二项式系数', ['choose', '组合数']),
  item('\\left(', '\\left( $0 \\right)', '自适应圆括号', ['括号', 'kuohao']),
  item('\\left[', '\\left[ $0 \\right]', '自适应方括号', ['方括号']),
  item('\\left\\{', '\\left\\{ $0 \\right\\}', '自适应花括号', ['花括号']),
  item('\\begin{matrix}', '\\begin{matrix}\n  $0\n\\end{matrix}', '矩阵', ['matrix', 'juzhen']),
  item('\\begin{pmatrix}', '\\begin{pmatrix}\n  $0\n\\end{pmatrix}', '圆括号矩阵', ['pmatrix']),
  item('\\begin{bmatrix}', '\\begin{bmatrix}\n  $0\n\\end{bmatrix}', '方括号矩阵', ['bmatrix']),
  item('\\begin{cases}', '\\begin{cases}\n  $0\n\\end{cases}', '分段函数', ['cases', 'fenduan']),
  item('\\begin{aligned}', '\\begin{aligned}\n  $0\n\\end{aligned}', '多行对齐', ['aligned', '对齐']),
  item('\\text', '\\text{$0}', '文本', ['text', 'wenben']),
  item('\\mathbf', '\\mathbf{$0}', '粗体', ['mathbf', '粗体']),
  item('\\mathbb', '\\mathbb{$0}', '黑板粗体', ['mathbb', '集合']),
  item('\\mathcal', '\\mathcal{$0}', '花体', ['mathcal', '花体']),
  item('\\overline', '\\overline{$0}', '上划线', ['overline', '上划线']),
  item('\\underline', '\\underline{$0}', '下划线', ['underline']),
  item('\\vec', '\\vec{$0}', '向量', ['vec', '向量']),
  item('\\hat', '\\hat{$0}', '尖帽', ['hat']),
  item('\\bar', '\\bar{$0}', '横线', ['bar']),
  item('\\dot', '\\dot{$0}', '点', ['dot']),
  item('\\ddot', '\\ddot{$0}', '双点', ['ddot']),
  item('\\tilde', '\\tilde{$0}', '波浪号', ['tilde']),
  item('\\sin', '\\sin($0)', '正弦', ['sin']),
  item('\\cos', '\\cos($0)', '余弦', ['cos']),
  item('\\tan', '\\tan($0)', '正切', ['tan']),
  item('\\log', '\\log_{$0}', '对数', ['log']),
  item('\\ln', '\\ln($0)', '自然对数', ['ln']),
  item('\\exp', '\\exp($0)', '指数函数', ['exp']),
  item('\\dots', '\\dots', '省略号', ['dots', '省略号']),
  item('\\quad', '\\quad', '空一格', ['quad', '空格']),
  item('\\qquad', '\\qquad', '空两格', ['qquad']),
  ...GREEK_LOWER.map(([name, glyph, zh]) =>
    item(`\\${name}`, `\\${name}`, `${glyph} ${zh}`, [name, glyph, zh]),
  ),
  ...GREEK_UPPER.map(([name, glyph, zh]) =>
    item(`\\${name}`, `\\${name}`, `${glyph} ${zh}`, [name, glyph, zh]),
  ),
  ...OPERATORS.map(([name, glyph, zh]) =>
    item(`\\${name}`, `\\${name}`, `${glyph} ${zh}`, [name, glyph, zh]),
  ),
];

export interface LatexCompletionQuery {
  /** Start of the text that accepting a completion replaces. */
  from: number;
  /** Caret position (exclusive end). */
  to: number;
  /** Query without the leading backslash. */
  query: string;
}

/**
 * The LaTeX command (or Chinese keyword) being typed at `caret`.
 * Returns `null` when the caret is not inside a completable token.
 */
export function latexCompletionQueryAt(
  value: string,
  caret: number,
): LatexCompletionQuery | null {
  const pos = Math.max(0, Math.min(value.length, caret));
  const before = value.slice(0, pos);
  // A single backslash (not an escaped `\\` line break) followed by ASCII
  // command letters. Placing `(^|[^\\])` before it keeps `\\` out.
  const slash = /(^|[^\\])\\([A-Za-z]*)$/.exec(before);
  if (slash) {
    const query = slash[2] ?? '';
    return { from: pos - query.length - 1, to: pos, query };
  }
  // Chinese keyword associations such as `分数` or `根号`.
  const cjk = /[\u4e00-\u9fff]+$/.exec(before);
  if (cjk) {
    return { from: pos - cjk[0].length, to: pos, query: cjk[0] };
  }
  return null;
}

/** Filter and rank completions for a query (prefix matches come first). */
export function filterLatexCompletions(
  query: string | null | undefined,
  limit = 12,
): readonly LatexCompletionItem[] {
  const needle = String(query ?? '').trim().replace(/^\\/, '').toLowerCase();
  if (needle === '') return LATEX_COMPLETIONS.slice(0, limit);
  const starts: LatexCompletionItem[] = [];
  const includes: LatexCompletionItem[] = [];
  for (const entry of LATEX_COMPLETIONS) {
    const label = entry.label.replace(/^\\/, '').toLowerCase();
    const haystack = [
      label,
      entry.label.toLowerCase(),
      entry.detail.toLowerCase(),
      ...entry.keywords,
    ];
    if (label.startsWith(needle)) starts.push(entry);
    else if (haystack.some((part) => part.toLowerCase().includes(needle))) {
      includes.push(entry);
    }
  }
  return [...starts, ...includes].slice(0, limit);
}

export interface LatexTextState {
  value: string;
  start: number;
  end: number;
}

/**
 * Apply a completion at the caret, replacing the active `\command` (or Chinese
 * keyword) token. Returns the new value + caret, or `null` when no query is
 * active.
 */
export function applyLatexCompletion(
  value: string,
  caret: number,
  entry: LatexCompletionItem,
): LatexTextState | null {
  const query = latexCompletionQueryAt(value, caret);
  if (!query) return null;
  const next = value.slice(0, query.from) + entry.insert + value.slice(query.to);
  const cursor = Math.max(0, Math.min(entry.insert.length, entry.cursorOffset));
  const position = query.from + cursor;
  return { value: next, start: position, end: position };
}

/** Initial source inserted by the toolbar/context menu/slash commands. */
export const DEFAULT_MATH_BLOCK_SOURCE = '\\frac{a}{b}';
export const DEFAULT_MATH_INLINE_SOURCE = 'x^2';
