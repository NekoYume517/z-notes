import { Fragment, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { isHexColor, isPromptValuesSubmittable, promptKeyAction, type ResolvedPromptConfig } from './promptDialog';
import DialogTree from './DialogTree';
import Select from './Select';
import './Dialog.css';
import './DialogTree.css';

interface Props {
  config: ResolvedPromptConfig;
  onconfirm: (value: string, extra: string[]) => void;
  oncancel: () => void;
}

const COMPOSITION_GRACE_MS = 50;

export default function Dialog({ config, onconfirm, oncancel }: Props) {
  const titleId = useId();
  const hintId = useId();
  const fieldId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const ignoreEnterUntil = useRef(0);
  const pressStartedOnLayer = useRef(false);
  const [values, setValues] = useState(() => [
    config.initialValue, ...config.fields.map(field => field.initialValue),
  ]);
  const submittable = isPromptValuesSubmittable(config, values);

  function update(index: number, next: string) {
    setValues(current => current.map((value, position) => position === index ? next : value));
  }

  function compositionGraceActive() {
    return composing.current || Date.now() < ignoreEnterUntil.current;
  }

  function submit() {
    if (!submittable || compositionGraceActive()) return;
    onconfirm(values[0], values.slice(1));
  }

  function focusables() {
    const controls = panelRef.current?.querySelectorAll<HTMLElement>('input, select, textarea, button, [href], [tabindex]');
    return Array.from(controls ?? []).filter(control => !control.hasAttribute('disabled') && control.tabIndex >= 0);
  }

  useLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const controls = focusables();
    const first = controls[0];
    first?.focus();
    if (first instanceof HTMLInputElement) first.select();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  useLayoutEffect(() => {
    function onDocumentKeydown(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const action = promptKeyAction(event.key);
      if (action === 'cancel') {
        event.preventDefault();
        oncancel();
      }
    }
    document.addEventListener('keydown', onDocumentKeydown);
    return () => document.removeEventListener('keydown', onDocumentKeydown);
  }, [oncancel]);

  function trapFocus(event: KeyboardEvent) {
    const controls = focusables();
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    const active = document.activeElement;
    const panel = panelRef.current;
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || active === panel)) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') trapFocus(event);
    if (promptKeyAction(event.key) !== 'confirm') return;
    if (compositionGraceActive()) {
      event.preventDefault();
      return;
    }
    // Enter on a tree row picks it and submits in one go: a keyboard user tabs
    // into the tree, arrows to a folder and presses Enter. (Left to the native
    // button it would only re-pick the row without ever confirming.)
    if (event.target instanceof HTMLElement) {
      const option = event.target.closest<HTMLElement>('.dialog-tree-option');
      if (option && option.dataset.value !== undefined) {
        event.preventDefault();
        const next = option.dataset.value;
        const nextValues = [next, ...values.slice(1)];
        if (!isPromptValuesSubmittable(config, nextValues)) return;
        update(0, next);
        onconfirm(next, values.slice(1));
        return;
      }
    }
    if (event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    submit();
  }

  function handleLayerPointerDown(event: PointerEvent) {
    pressStartedOnLayer.current = event.target === event.currentTarget;
  }

  function handleLayerPointerUp(event: PointerEvent) {
    const releasedOnLayer = event.target === event.currentTarget;
    const pressedOnLayer = pressStartedOnLayer.current;
    pressStartedOnLayer.current = false;
    if (pressedOnLayer && releasedOnLayer) oncancel();
  }

  return (
    <div className="dialog-layer" onPointerDown={handleLayerPointerDown} onPointerUp={handleLayerPointerUp}>
      <div className="dialog-scrim" aria-hidden="true" />
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        aria-describedby={config.hint ? hintId : undefined} ref={panelRef} tabIndex={-1}
        onKeyDown={handleKeydown} onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => {
          composing.current = false;
          ignoreEnterUntil.current = Date.now() + COMPOSITION_GRACE_MS;
        }}>
        <form onSubmit={event => { event.preventDefault(); submit(); }}>
          <h2 id={titleId}>{config.title}</h2>
          {config.control === 'swatch' ? (
            <fieldset className="dialog-swatches">
              <legend>{config.label || '颜色'}</legend>
              {['', ...config.swatches ?? []].map(swatch => (
                <button key={swatch} type="button" className="dialog-swatch"
                  aria-label={swatch || '无颜色'} title={swatch || '无颜色'}
                  aria-pressed={values[0] === swatch} style={{ backgroundColor: swatch }}
                  onClick={() => update(0, swatch)} />
              ))}
              <label className="dialog-custom">
                <input type="color" className="dialog-color" aria-label="自定义颜色"
                  value={isHexColor(values[0]) ? values[0] : '#000000'}
                  onInput={event => update(0, event.currentTarget.value)} />
                自定义
              </label>
            </fieldset>
          ) : config.control === 'tree' ? (
            <DialogTree
              label={config.label}
              nodes={config.tree ?? []}
              value={values[0]}
              onPick={(next) => update(0, next)}
            />
          ) : (
            <>
              {config.label && <label htmlFor={fieldId}>{config.label}</label>}
              {config.control === 'select' ? (
                <Select
                  className="dialog-select"
                  triggerClassName="dialog-field"
                  id={fieldId}
                  value={values[0]}
                  options={config.options?.map(option => ({ value: option.value, label: option.label })) ?? []}
                  listLabel={config.label ?? undefined}
                  onChange={next => update(0, next)}
                />
              ) : (
                <input className="dialog-field" type="text" id={fieldId} value={values[0]}
                  placeholder={config.placeholder ?? undefined} autoComplete="off" spellCheck={false}
                  onInput={event => update(0, event.currentTarget.value)} />
              )}
            </>
          )}
          {config.fields.map((extra, index) => (
            <Fragment key={index}>
              <label htmlFor={fieldId + index}>{extra.label}</label>
              <input type="text" className="dialog-field" id={fieldId + index}
                value={values[index + 1]} placeholder={extra.placeholder ?? undefined}
                autoComplete="off" spellCheck={false} onInput={event => update(index + 1, event.currentTarget.value)} />
            </Fragment>
          ))}
          {config.hint && <p id={hintId}>{config.hint}</p>}
          <div className="dialog-actions">
            <button type="button" onClick={oncancel}>{config.cancelLabel}</button>
            <button type="submit" className={config.danger ? 'danger' : undefined} disabled={!submittable}>{config.confirmLabel}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
