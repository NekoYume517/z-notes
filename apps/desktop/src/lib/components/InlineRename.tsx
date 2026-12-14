import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import './InlineRename.css';

interface Props {
  /** The current displayed name, prefilled and fully selected on mount. */
  initialValue: string;
  ariaLabel?: string;
  /** Extra class for the host layout (tree row / note list title). */
  className?: string;
  /** Called with the trimmed new title when the edit actually changed it. */
  onCommit: (title: string) => void;
  /** Called on Esc / blur-cancel / empty / unchanged title. */
  onCancel: () => void;
}

/** Keep the Enter that ends a WebKit IME composition from submitting. */
const COMPOSITION_GRACE_MS = 50;

/**
 * Explorer-style in-place rename input.
 *
 * Enter commits, Escape cancels, blur commits (and an empty / unchanged title
 * cancels instead of renaming). While an IME composition is active — or right
 * after `compositionend` on WebKit, which reports a plain Enter — Enter is
 * ignored so the pinyin is not submitted as the name.
 *
 * All key/click events are stopped here: the input lives inside the tree and
 * note list, whose containers listen for arrow keys / Escape / Ctrl+A, and
 * those must not hijack typing while a row is being renamed.
 */
export default function InlineRename({
  initialValue,
  ariaLabel,
  className,
  onCommit,
  onCancel,
}: Props) {
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const ignoreEnterUntil = useRef(0);
  const settled = useRef(false);
  const [value, setValue] = useState(initialValue);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element) {
      return;
    }
    element.focus();
    element.select();
  }, []);

  function settle(commit: boolean): void {
    if (settled.current) {
      return;
    }
    settled.current = true;
    if (!commit) {
      onCancel();
      return;
    }
    const next = value.trim();
    if (next === '' || next === initialValue.trim()) {
      onCancel();
      return;
    }
    onCommit(next);
  }

  function handleKeydown(event: KeyboardEvent<HTMLInputElement>): void {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (composing.current || Date.now() < ignoreEnterUntil.current) {
        return;
      }
      settle(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      settle(false);
    }
  }

  return (
    <input
      ref={input}
      className={'inline-rename-input' + (className ? ' ' + className : '')}
      type="text"
      value={value}
      aria-label={ariaLabel ?? '重命名'}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={handleKeydown}
      onBlur={() => settle(true)}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
        ignoreEnterUntil.current = Date.now() + COMPOSITION_GRACE_MS;
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
    />
  );
}
