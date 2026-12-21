/**
 * KaTeX woff2 fonts embedded as data URLs for self-contained HTML export.
 *
 * The fonts are imported with Vite's `?inline` asset query so the export
 * renderer chunk (lazily loaded) carries the base64 payload and the exported
 * HTML file never references a relative `fonts/…` path.
 */
import amsRegular from 'katex/dist/fonts/KaTeX_AMS-Regular.woff2?inline';
import caligraphicBold from 'katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2?inline';
import caligraphicRegular from 'katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2?inline';
import frakturBold from 'katex/dist/fonts/KaTeX_Fraktur-Bold.woff2?inline';
import frakturRegular from 'katex/dist/fonts/KaTeX_Fraktur-Regular.woff2?inline';
import mainBold from 'katex/dist/fonts/KaTeX_Main-Bold.woff2?inline';
import mainBoldItalic from 'katex/dist/fonts/KaTeX_Main-BoldItalic.woff2?inline';
import mainItalic from 'katex/dist/fonts/KaTeX_Main-Italic.woff2?inline';
import mainRegular from 'katex/dist/fonts/KaTeX_Main-Regular.woff2?inline';
import mathBoldItalic from 'katex/dist/fonts/KaTeX_Math-BoldItalic.woff2?inline';
import mathItalic from 'katex/dist/fonts/KaTeX_Math-Italic.woff2?inline';
import sansSerifBold from 'katex/dist/fonts/KaTeX_SansSerif-Bold.woff2?inline';
import sansSerifItalic from 'katex/dist/fonts/KaTeX_SansSerif-Italic.woff2?inline';
import sansSerifRegular from 'katex/dist/fonts/KaTeX_SansSerif-Regular.woff2?inline';
import scriptRegular from 'katex/dist/fonts/KaTeX_Script-Regular.woff2?inline';
import size1Regular from 'katex/dist/fonts/KaTeX_Size1-Regular.woff2?inline';
import size2Regular from 'katex/dist/fonts/KaTeX_Size2-Regular.woff2?inline';
import size3Regular from 'katex/dist/fonts/KaTeX_Size3-Regular.woff2?inline';
import size4Regular from 'katex/dist/fonts/KaTeX_Size4-Regular.woff2?inline';
import typewriterRegular from 'katex/dist/fonts/KaTeX_Typewriter-Regular.woff2?inline';

const KATEX_FONT_DATA_URLS: Record<string, string> = {
  'KaTeX_AMS-Regular': amsRegular,
  'KaTeX_Caligraphic-Bold': caligraphicBold,
  'KaTeX_Caligraphic-Regular': caligraphicRegular,
  'KaTeX_Fraktur-Bold': frakturBold,
  'KaTeX_Fraktur-Regular': frakturRegular,
  'KaTeX_Main-Bold': mainBold,
  'KaTeX_Main-BoldItalic': mainBoldItalic,
  'KaTeX_Main-Italic': mainItalic,
  'KaTeX_Main-Regular': mainRegular,
  'KaTeX_Math-BoldItalic': mathBoldItalic,
  'KaTeX_Math-Italic': mathItalic,
  'KaTeX_SansSerif-Bold': sansSerifBold,
  'KaTeX_SansSerif-Italic': sansSerifItalic,
  'KaTeX_SansSerif-Regular': sansSerifRegular,
  'KaTeX_Script-Regular': scriptRegular,
  'KaTeX_Size1-Regular': size1Regular,
  'KaTeX_Size2-Regular': size2Regular,
  'KaTeX_Size3-Regular': size3Regular,
  'KaTeX_Size4-Regular': size4Regular,
  'KaTeX_Typewriter-Regular': typewriterRegular,
};

/**
 * Rewrite KaTeX's `@font-face` `src` declarations so every woff2 file is an
 * embedded data URL and the woff/ttf fallbacks are dropped. The result has no
 * external `fonts/…` references and renders offline.
 */
export function inlineKatexFontCss(rawCss: string): string {
  let css = rawCss.replace(
    /src:url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\),url\(fonts\/[^)]+\.woff\) format\("woff"\),url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g,
    (match, name: string) => {
      const dataUrl = KATEX_FONT_DATA_URLS[name];
      if (!dataUrl || !dataUrl.startsWith('data:')) return match;
      return `src:url("${dataUrl}") format("woff2")`;
    },
  );
  // Defensive fallback: replace any leftover woff2 references individually and
  // drop remaining external font URLs.
  css = css.replace(/url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\)/g, (match, name: string) => {
    const dataUrl = KATEX_FONT_DATA_URLS[name];
    return dataUrl && dataUrl.startsWith('data:')
      ? `url("${dataUrl}") format("woff2")`
      : match;
  });
  css = css.replace(/,?url\(fonts\/[^)]+\) format\("(?:woff|truetype)"\)/g, '');
  return css;
}
