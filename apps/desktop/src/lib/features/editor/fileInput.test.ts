/**
 * N45 rework — file-picker and clipboard behavior tests.
 *
 * These call the exact functions `Editor.svelte` runs (`takePickedFiles`,
 * `handleFileInput`, `clipboardFiles`) instead of asserting on the component
 * source. The fake input reproduces the browser behavior that caused the bug:
 * assigning `value` empties the *same* live `FileList` object in place, so
 * reading `input.files` after the reset returns nothing.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  clipboardFiles,
  handleFileInput,
  takePickedFiles,
  type ClipboardCarrier,
  type FilePicker,
} from './Editor.svelte';
import type { AttachmentFile } from './attachment';

/* -------------------------------------------------------------------------- */
/* Fakes                                                                       */
/* -------------------------------------------------------------------------- */

function fileOf(name: string, type = 'image/png'): AttachmentFile {
  return {
    name,
    type,
    size: 3,
    arrayBuffer: async () => new ArrayBuffer(3),
  };
}

/** A mutable `FileList` stand-in that can be emptied in place. */
type FakeFileList = ArrayLike<AttachmentFile> & { clear(): void };

function fakeFileList(files: AttachmentFile[]): FakeFileList {
  let items = [...files];
  const list = {
    get length() {
      return items.length;
    },
    clear() {
      items = [];
    },
    [Symbol.iterator]() {
      return items[Symbol.iterator]();
    },
  } as FakeFileList;
  for (let index = 0; index < files.length; index += 1) {
    Object.defineProperty(list, index, {
      enumerable: true,
      get: () => items[index],
    });
  }
  return list;
}

/**
 * An `<input type="file">` stand-in whose `value` setter empties `files`,
 * exactly like Chromium / WebView2 do when the picker is reset.
 */
function fakeFileInput(files: AttachmentFile[]): FilePicker & { list: FakeFileList } {
  const list = fakeFileList(files);
  let value = 'C:\\fakepath\\picked.png';
  const input = {
    files: list,
    list,
    get value(): string {
      return value;
    },
    set value(next: string) {
      value = next;
      list.clear();
    },
  };
  return input;
}

/* -------------------------------------------------------------------------- */
/* File picker                                                                 */
/* -------------------------------------------------------------------------- */

describe('takePickedFiles', () => {
  it('returns every picked file even though resetting the input clears the live list', () => {
    const input = fakeFileInput([fileOf('a.png'), fileOf('b.pdf', 'application/pdf')]);

    const files = takePickedFiles(input);

    // The bug being fixed: the list object is emptied by the reset...
    expect(input.files?.length).toBe(0);
    expect(input.value).toBe('');
    // ...but the snapshot still holds both files.
    expect(files.map((file) => file.name)).toEqual(['a.png', 'b.pdf']);
  });

  it('documents the failure mode of reading the live list after the reset', () => {
    const input = fakeFileInput([fileOf('a.png'), fileOf('b.png')]);
    const live = input.files;

    input.value = '';

    // The old code held `live` across the reset and saw zero files.
    expect(live?.length).toBe(0);
  });

  it('tolerates an input with no files', () => {
    const input: FilePicker = {
      files: null,
      value: '',
    };
    expect(takePickedFiles(input)).toEqual([]);
    expect(input.value).toBe('');
  });
});

describe('handleFileInput', () => {
  it('imports the picked files after the input has been cleared', () => {
    const input = fakeFileInput([fileOf('one.png'), fileOf('two.png')]);
    const importFiles = vi.fn();

    handleFileInput(input, importFiles);

    expect(importFiles).toHaveBeenCalledTimes(1);
    const passed = importFiles.mock.calls[0][0] as readonly AttachmentFile[];
    expect(passed).toHaveLength(2);
    expect(passed.map((file) => file.name)).toEqual(['one.png', 'two.png']);
    expect(input.value).toBe('');
    expect(input.files?.length).toBe(0);
  });

  it('does not import when the picker was cancelled', () => {
    const input = fakeFileInput([]);
    const importFiles = vi.fn();

    handleFileInput(input, importFiles);

    expect(importFiles).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Clipboard                                                                   */
/* -------------------------------------------------------------------------- */

function fileItem(file: AttachmentFile | null): { kind: string; getAsFile: () => AttachmentFile | null } {
  return { kind: 'file', getAsFile: () => file };
}

describe('clipboardFiles', () => {
  it('uses clipboardData.files when present', () => {
    const carrier: ClipboardCarrier = {
      files: [fileOf('direct.png')],
      items: [fileItem(fileOf('from-item.png'))],
    };

    const files = clipboardFiles(carrier);

    expect(files.map((file) => file.name)).toEqual(['direct.png']);
  });

  it('falls back to file items when files is empty', () => {
    const carrier: ClipboardCarrier = {
      files: [],
      items: [fileItem(fileOf('screenshot.png')), { kind: 'string' }],
    };

    const files = clipboardFiles(carrier);

    expect(files.map((file) => file.name)).toEqual(['screenshot.png']);
  });

  it('skips items without a file and returns an empty list for text pastes', () => {
    const carrier: ClipboardCarrier = {
      files: [],
      items: [{ kind: 'string' }, fileItem(null)],
    };
    expect(clipboardFiles(carrier)).toEqual([]);
    expect(clipboardFiles(null)).toEqual([]);
  });
});
