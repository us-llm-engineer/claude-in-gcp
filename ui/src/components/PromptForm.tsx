import { useId, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { api, errorMessage } from "../api";

interface PromptFormProps {
  sessionId: string;
  running: boolean;
}

export function PromptForm({ sessionId, running }: PromptFormProps) {
  const inputId = useId();
  const hintId = useId();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [interrupting, setInterrupting] = useState(false);
  const [interruptError, setInterruptError] = useState<string | null>(null);

  const canSend = text.trim().length > 0 && !sending;

  async function send() {
    const body = text.trim();
    if (body.length === 0 || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await api.prompt(sessionId, body);
      setText("");
    } catch (err) {
      setSendError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  async function interrupt() {
    setInterrupting(true);
    setInterruptError(null);
    try {
      await api.interrupt(sessionId);
    } catch (err) {
      setInterruptError(errorMessage(err));
    } finally {
      setInterrupting(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send();
  }

  // Enter sends; Shift+Enter inserts a newline; IME composition keeps its own Enter.
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <section className="card prompt-card" aria-labelledby={`${inputId}-title`}>
      <form onSubmit={onSubmit} className="prompt-form">
        <div className="field">
          <h2 id={`${inputId}-title`} className="section-title">
            <label htmlFor={inputId}>Send a prompt</label>
          </h2>
          <p id={hintId} className="hint">
            Enter sends. Shift+Enter adds a new line.
          </p>
          <textarea
            id={inputId}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            aria-describedby={hintId}
          />
        </div>

        <div className="prompt-actions">
          <button
            type="button"
            className={running ? "button button-interrupt" : "button"}
            disabled={interrupting}
            onClick={() => void interrupt()}
          >
            {interrupting ? "Interrupting..." : "Interrupt"}
          </button>
          <button type="submit" className="button button-primary" disabled={!canSend}>
            {sending ? "Sending..." : "Send"}
          </button>
        </div>
      </form>

      {running && <p className="hint">The session is running. Interrupt stops the current turn.</p>}
      {sendError !== null && (
        <p className="form-error" role="alert">
          Send failed: {sendError}
        </p>
      )}
      {interruptError !== null && (
        <p className="form-error" role="alert">
          Interrupt failed: {interruptError}
        </p>
      )}
    </section>
  );
}
