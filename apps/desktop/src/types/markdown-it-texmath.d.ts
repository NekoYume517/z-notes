/**
 * Minimal typings for `markdown-it-texmath` (MIT, goessner/markdown-it-texmath).
 * We only use its tokenizer rules (`texmath.rules.dollars`, `texmath.inline`,
 * `texmath.block`) and register them on our own markdown-it instance.
 */
declare module 'markdown-it-texmath' {
  import type MarkdownIt from 'markdown-it';

  interface TexmathRule {
    name: string;
    rex: RegExp;
    tmpl: string;
    tag: string;
    displayMode?: boolean;
    pre?: (str: string, outerSpace: boolean, pos: number) => boolean;
    post?: (str: string, outerSpace: boolean, pos: number) => boolean;
  }

  interface TexmathDelimiters {
    inline: TexmathRule[];
    block: TexmathRule[];
  }

  interface TexmathStatic {
    (md: MarkdownIt, options?: Record<string, unknown>): void;
    rules: Record<string, TexmathDelimiters>;
    inline(rule: TexmathRule): (state: unknown, silent: boolean) => boolean;
    block(
      rule: TexmathRule,
    ): (state: unknown, startLine: number, endLine: number, silent: boolean) => boolean;
  }

  const texmath: TexmathStatic;
  export default texmath;
}
