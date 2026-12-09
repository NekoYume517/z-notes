/**
 * Ambient declaration for KaTeX's shipped stylesheet, which the N27 math
 * renderer pulls in lazily alongside the JS module. Kept scoped to this exact
 * path so it cannot mask real CSS module typing elsewhere.
 */
declare module 'katex/dist/katex.min.css';
