// Small shared pieces: status pills and a native <dialog> wrapper.
import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import type { Tone } from "../format";

export function Pill({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`pill pill-${tone}`} title={title}>
      <span className="pill-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

interface ModalProps {
  /** Called when the user presses Escape. The parent must unmount the dialog. */
  onDismiss: () => void;
  /** Label for the dialog (the id of its heading). */
  titleId: string;
  className?: string;
  children: ReactNode;
}

/**
 * A modal built on the native <dialog>. It is mounted when open and unmounted when closed.
 * The element with `data-initial-focus` receives focus when it opens, or the first focusable element.
 */
export function Modal({ onDismiss, titleId, className, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismissRef = useRef(onDismiss);

  useEffect(() => {
    dismissRef.current = onDismiss;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const target = dialog.querySelector<HTMLElement>("[data-initial-focus]");
    target?.focus();

    const onCancel = (event: Event) => {
      event.preventDefault();
      dismissRef.current();
    };
    dialog.addEventListener("cancel", onCancel);
    return () => {
      dialog.removeEventListener("cancel", onCancel);
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog ref={ref} className={className ? `modal ${className}` : "modal"} aria-labelledby={titleId}>
      {children}
    </dialog>
  );
}

interface ConfirmProps {
  title: string;
  message: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** A yes/no confirmation. Cancel is focused first so Enter does not confirm by accident. */
export function ConfirmDialog({ title, message, confirmLabel, busy, error, danger, onConfirm, onCancel }: ConfirmProps) {
  const titleId = useId();
  return (
    <Modal titleId={titleId} onDismiss={onCancel} className="modal-small">
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) onConfirm();
        }}
      >
        <h3 id={titleId} className="modal-title">
          {title}
        </h3>
        <p className="modal-message">{message}</p>
        {error !== null && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="button" data-initial-focus onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={danger ? "button button-danger" : "button button-primary"} disabled={busy}>
            {busy ? "Working..." : confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
