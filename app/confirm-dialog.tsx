'use client';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  /** Red confirm button, for removing people or anything else hard to undo. */
  danger?: boolean;
}

/**
 * In-app replacement for window.confirm, which on phones shows the site's
 * address ("example.com says…") and can't be styled. A native <dialog> opened
 * with showModal(): focus is trapped inside, Esc cancels, and focus goes back
 * to the button that opened it. Focus starts on "Cancel", the safe choice.
 *
 *   const [confirm, dialog] = useConfirm();
 *   if (await confirm({ title: 'Remove Asha?', confirmLabel: 'Remove', danger: true })) ...
 *   return <>{dialog}...</>;
 */
export function useConfirm(): [(options: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const titleId = useId();
  const bodyId = useId();

  const ask = useCallback(
    (next: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        resolver.current?.(false); // a second ask replaces the first
        resolver.current = resolve;
        setOptions(next);
      }),
    [],
  );

  useEffect(() => {
    const dialog = ref.current;
    if (options && dialog && !dialog.open) {
      dialog.showModal();
      cancelRef.current?.focus();
    }
  }, [options]);

  useEffect(() => () => resolver.current?.(false), []);

  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    if (ref.current?.open) ref.current.close();
    setOptions(null);
  };

  const dialog = (
    <dialog
      ref={ref}
      className="cdlg"
      aria-labelledby={titleId}
      aria-describedby={options?.body ? bodyId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        finish(false);
      }}
      // A click on the backdrop lands on the <dialog> itself.
      onClick={(e) => e.target === e.currentTarget && finish(false)}
    >
      {options && (
        <div className="cdlg-inner">
          <h2 id={titleId} className="cdlg-title">
            {options.title}
          </h2>
          {options.body && (
            <div id={bodyId} className="cdlg-body">
              {options.body}
            </div>
          )}
          <div className="cdlg-actions">
            <button ref={cancelRef} type="button" className="cdlg-btn" onClick={() => finish(false)}>
              Cancel
            </button>
            <button type="button" className={options.danger ? 'cdlg-btn cdlg-btn--danger' : 'cdlg-btn cdlg-btn--primary'} onClick={() => finish(true)}>
              {options.confirmLabel}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );

  return [ask, dialog];
}
