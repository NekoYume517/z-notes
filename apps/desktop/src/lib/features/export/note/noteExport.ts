/**
 * Lazy export entry point: picks the renderer for a format and returns bytes.
 *
 * Every heavy dependency lives behind a dynamic import inside the renderer, so
 * importing this module from the shell only pulls in the tiny format metadata.
 */
import {
  buildExportMarkdown,
  encodeUtf8,
  exportFormatInfo,
  normalizeNoteTitle,
  type ExportFormat,
  type NoteExportInput,
  type NoteExportRenderDeps,
  type RenderedExport,
} from './formats';

export async function renderNoteExport(
  format: ExportFormat,
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
): Promise<RenderedExport> {
  const info = exportFormatInfo(format);
  const noteInput: NoteExportInput = {
    title: normalizeNoteTitle(input.title),
    markdown: input.markdown ?? '',
  };
  switch (format) {
    case 'md':
      return {
        format,
        bytes: encodeUtf8(buildExportMarkdown(noteInput)),
        mime: info.mime,
      };
    case 'txt': {
      const { renderTextNote } = await import('./renderText');
      return {
        format,
        bytes: encodeUtf8(await renderTextNote(noteInput, deps)),
        mime: info.mime,
      };
    }
    case 'html': {
      const { renderHtmlNote } = await import('./renderHtml');
      return {
        format,
        bytes: encodeUtf8(await renderHtmlNote(noteInput, deps)),
        mime: info.mime,
      };
    }
    case 'docx': {
      const { renderDocxNote } = await import('./renderDocx');
      return { format, bytes: await renderDocxNote(noteInput, deps), mime: info.mime };
    }
    case 'pdf': {
      const { renderPdfNote } = await import('./renderPdf');
      return { format, bytes: await renderPdfNote(noteInput, deps), mime: info.mime };
    }
  }
}

export * from './formats';
