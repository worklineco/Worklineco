"use client";

// Session-scoped Ctrl+Z / Cmd+Z undo for WorkLine registers.
//
// Each register pushes an "undo entry" after a successful mutation. The entry
// carries a label (for the toast) and a `run` closure that reverses the change
// by calling that register's own API and then refreshing its rows. The stack
// lives only in memory for the current browser session and is cleared on
// reload, which is exactly the behaviour we want: undo reaches back over what
// you changed since the page loaded, nothing older.
//
// The closures own all the reverse logic, so this module stays generic and
// needs no knowledge of any register's endpoints or data shapes.

import { useEffect, useRef, useState } from "react";

export type UndoEntry = {
  /** Short human label shown in the toast, e.g. "edit to Shree Jee Industries". */
  label: string;
  /** Reverses the change. May throw; the toast then reports the failure. */
  run: () => Promise<void> | void;
};

const MAX_STACK = 100;
const stack: UndoEntry[] = [];
const countSubscribers = new Set<(count: number) => void>();

let toastSink: ((message: string, kind: "info" | "error") => void) | null = null;
let isRunning = false;

function notifyCount() {
  for (const subscriber of countSubscribers) {
    subscriber(stack.length);
  }
}

/** Register a reversible change. Call this only after the change has succeeded. */
export function pushUndo(entry: UndoEntry) {
  stack.push(entry);
  while (stack.length > MAX_STACK) {
    stack.shift();
  }
  notifyCount();
}

/** Drop the whole stack (e.g. after a full reload where ids may have changed). */
export function clearUndo() {
  stack.length = 0;
  notifyCount();
}

/** Number of changes currently on the stack. */
export function undoDepth() {
  return stack.length;
}

async function runUndo() {
  if (isRunning) {
    return;
  }
  const entry = stack.pop();
  notifyCount();
  if (!entry) {
    toastSink?.("Nothing to undo", "info");
    return;
  }
  isRunning = true;
  toastSink?.(`Undoing ${entry.label}…`, "info");
  try {
    await entry.run();
    toastSink?.(`Undone: ${entry.label}`, "info");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not undo that change.";
    toastSink?.(`Undo failed: ${reason}`, "error");
  } finally {
    isRunning = false;
  }
}

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

/**
 * Mount once, globally. Listens for Ctrl+Z / Cmd+Z and runs the top undo entry.
 * When focus is inside a text field it steps aside so the browser's native
 * text undo keeps working while you are typing in a cell.
 */
export function GlobalUndo() {
  const [toast, setToast] = useState<{ message: string; kind: "info" | "error" } | null>(null);
  const hideTimer = useRef<number | null>(null);

  useEffect(() => {
    toastSink = (message, kind) => {
      setToast({ message, kind });
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
      }
      hideTimer.current = window.setTimeout(() => setToast(null), 3200);
    };
    return () => {
      toastSink = null;
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const isUndoChord =
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === "z" || event.key === "Z");
      if (!isUndoChord) {
        return;
      }
      // While typing in a field, leave Ctrl+Z to the browser's text undo.
      if (isEditableTarget(event.target)) {
        return;
      }
      if (!stack.length) {
        return;
      }
      event.preventDefault();
      void runUndo();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!toast) {
    return null;
  }

  return (
    <div
      aria-live="polite"
      role="status"
      style={{
        position: "fixed",
        bottom: "24px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 2147483000,
        maxWidth: "90vw",
        padding: "10px 16px",
        borderRadius: "10px",
        fontSize: "13px",
        fontWeight: 700,
        color: "#ffffff",
        background: toast.kind === "error" ? "#b42318" : "#1b2a5b",
        boxShadow: "0 10px 30px rgba(15,23,42,0.35)",
        pointerEvents: "none"
      }}
    >
      {toast.message}
    </div>
  );
}
