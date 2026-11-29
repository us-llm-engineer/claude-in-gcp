import { useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { COMPUTE_CHOICES } from "../contract";
import type { DaemonStatus } from "../contract";
import { useDaemon } from "../daemon";
import { ChevronDownIcon } from "../icons";

/** A dropdown with the compute size and the Start and Stop VM actions. */
export function VmMenu({ status }: { status: DaemonStatus | null }) {
  const { setStatus } = useDaemon();
  const [open, setOpen] = useState(false);
  const [compute, setCompute] = useState<string>(COMPUTE_CHOICES[0]);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const selectId = useId();

  const currentCompute = status?.vm.compute;
  useEffect(() => {
    if (currentCompute) setCompute(currentCompute);
  }, [currentCompute]);

  // Close on Escape and on a click outside the menu.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onPointer = (e: MouseEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  async function run(kind: "start" | "stop") {
    setBusy(kind);
    setError(null);
    try {
      const next = kind === "start" ? await api.vmStart(compute) : await api.vmStop();
      setStatus(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="vm-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        VM
        <ChevronDownIcon />
      </button>
      <div id={panelId} className="vm-menu-panel card" hidden={!open}>
        <div className="field">
          <label htmlFor={selectId}>Compute size</label>
          <input id={selectId} list={`${selectId}-presets`} value={compute} spellCheck={false} onChange={(e) => setCompute(e.target.value.trim())} />
          <datalist id={`${selectId}-presets`}>
            {COMPUTE_CHOICES.map((choice) => (
              <option key={choice} value={choice} />
            ))}
          </datalist>
          <small>A preset, or any Compute Engine machine type.</small>
        </div>
        <div className="vm-menu-actions">
          <button type="button" className="button button-primary" disabled={busy !== null} onClick={() => run("start")}>
            {busy === "start" ? "Starting..." : "Start VM"}
          </button>
          <button type="button" className="button button-danger" disabled={busy !== null} onClick={() => run("stop")}>
            {busy === "stop" ? "Stopping..." : "Stop VM"}
          </button>
        </div>
        {error !== null && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
