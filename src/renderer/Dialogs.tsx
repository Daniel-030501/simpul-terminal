import { useEffect, useRef, type ReactNode } from 'react';

/** Native modal dialog: traps focus, Esc cancels, and focus returns to the trigger on close. */
export function Modal({ labelId, onClose, children, className }: { labelId: string; onClose(): void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    // Unmounting (rather than close()) skips the browser's own focus restore.
    return () => {
      requestAnimationFrame(() => {
        if (trigger?.isConnected) trigger.focus();
      });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog${className ? ` ${className}` : ''}`}
      aria-labelledby={labelId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

export interface ConfirmProps {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onDone(ok: boolean): void;
}

export function ConfirmDialog({ title, body, confirmLabel, danger, onDone }: ConfirmProps) {
  return (
    <Modal labelId="confirm-title" onClose={() => onDone(false)}>
      <h2 id="confirm-title">{title}</h2>
      {body}
      <div className="dialog-actions">
        <button type="button" autoFocus onClick={() => onDone(false)}>
          Cancel
        </button>
        <button type="button" className={danger ? 'danger' : 'primary'} onClick={() => onDone(true)}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
