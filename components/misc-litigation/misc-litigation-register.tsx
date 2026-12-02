"use client";

import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useRegisterEditAccess, viewOnlyRegisterMessage } from "@/lib/use-register-access";

type MiscRow = {
  id: string;
  name: string;
  task_nature: string;
  status: string;
  due_date: string;
  fees: string;
  billing: string;
  engaged_counsel: string;
  engaged_counsel_fees: string;
  forum: string;
};

const apiPath = "/api/misc-litigation";
const taskNatureOptions = ["Legal Notice", "Legal Notice Reply", "Recovery Suit", "Civil Suit", "Arbitration", "Trial-GST"];
const statusOptions = ["Open", "In Progress", "Closed"];
const billingOptions = ["Yes", "No"];
const columnHeads: Array<{ key: keyof MiscRow; label: string; width: string }> = [
  { key: "name", label: "Name", width: "minmax(11rem,1.4fr)" },
  { key: "task_nature", label: "Task Nature", width: "minmax(9.5rem,1fr)" },
  { key: "status", label: "Status", width: "minmax(7rem,0.7fr)" },
  { key: "due_date", label: "Due Date", width: "minmax(7rem,0.7fr)" },
  { key: "fees", label: "Fees", width: "minmax(6rem,0.6fr)" },
  { key: "billing", label: "Billing", width: "minmax(5.5rem,0.5fr)" },
  { key: "engaged_counsel", label: "Engaged Counsel", width: "minmax(9rem,1fr)" },
  { key: "engaged_counsel_fees", label: "Engaged Counsel Fees", width: "minmax(7rem,0.7fr)" },
  { key: "forum", label: "Forum", width: "minmax(8rem,0.9fr)" }
];

const cellClass =
  "h-8 w-full rounded-md border border-transparent bg-transparent px-2 text-sm font-semibold text-slate-900 outline-none transition focus:border-navy-400 focus:bg-white disabled:cursor-not-allowed";

export function MiscLitigationRegister() {
  const { canDeleteRegister, canEditRegister } = useRegisterEditAccess();
  const [rows, setRows] = useState<MiscRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const rowsRef = useRef<MiscRow[]>([]);
  rowsRef.current = rows;
  // One in-flight save per row keeps quick edits from overwriting each other.
  const pendingSavesRef = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch(apiPath, { cache: "no-store" });
        const result = (await response.json().catch(() => null)) as { error?: string; rows?: MiscRow[] } | null;
        if (!response.ok) {
          setMessage(result?.error ?? "Could not load the register.");
          return;
        }
        setRows(result?.rows ?? []);
      } catch {
        setMessage("Could not load the register.");
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  async function addRow() {
    if (!canEditRegister) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    try {
      const response = await fetch(apiPath, {
        body: JSON.stringify({ action: "add", row: { status: "Open" } }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => null)) as { error?: string; row?: MiscRow } | null;
      if (!response.ok || !result?.row) {
        setMessage(result?.error ?? "Could not add a row.");
        return;
      }
      setRows((current) => [result.row as MiscRow, ...current]);
      setMessage("");
    } catch {
      setMessage("Could not add a row.");
    }
  }

  function updateCell(id: string, key: keyof MiscRow, value: string) {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, [key]: value } : row)));
  }

  /** Saves the row as it stands now, queued so edits never race. */
  function saveRow(id: string) {
    if (!canEditRegister) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    const previous = pendingSavesRef.current.get(id) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const row = rowsRef.current.find((item) => item.id === id);
        if (!row) {
          return;
        }
        const fields: Record<string, string> = { ...row };
        delete fields.id;
        const response = await fetch(apiPath, {
          body: JSON.stringify({ action: "update", id, row: fields }),
          headers: { "Content-Type": "application/json" },
          method: "POST"
        });
        if (!response.ok) {
          const result = (await response.json().catch(() => null)) as { error?: string } | null;
          setMessage(result?.error ?? "Could not save the change.");
        }
      })
      .catch(() => setMessage("Could not save the change."));
    pendingSavesRef.current.set(id, next);
  }

  async function deleteRow(row: MiscRow) {
    const label = row.name.trim() || "this row";
    if (!window.confirm(`Delete ${label}? This removes the row permanently.`)) {
      return;
    }
    const previous = rowsRef.current;
    setRows((current) => current.filter((item) => item.id !== row.id));
    try {
      const response = await fetch(`${apiPath}?id=${encodeURIComponent(row.id)}`, { method: "DELETE" });
      const result = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setRows(previous);
        setMessage(result?.error ?? "Could not delete the row.");
        return;
      }
      setMessage(`Deleted ${label}.`);
    } catch {
      setRows(previous);
      setMessage("Could not delete the row.");
    }
  }

  const query = search.trim().toLowerCase();
  const visibleRows = query
    ? rows.filter((row) => Object.values(row).some((value) => String(value).toLowerCase().includes(query)))
    : rows;
  const gridTemplate = `${columnHeads.map((column) => column.width).join(" ")} 4.5rem`;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          className="inline-flex items-center gap-1.5 rounded-xl bg-navy-700 px-3 py-2 text-sm font-black text-white transition hover:bg-navy-800 disabled:opacity-50"
          disabled={!canEditRegister}
          onClick={() => void addRow()}
          type="button"
        >
          <Plus className="size-4" />
          Add row
        </button>
        <input
          className="h-9 w-64 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold outline-none focus:border-navy-400"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search the register"
          value={search}
        />
        <span className="ml-auto text-xs font-bold text-slate-400">
          {visibleRows.length} of {rows.length} row{rows.length === 1 ? "" : "s"}
        </span>
      </div>

      {message ? (
        <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800">{message}</p>
      ) : null}

      <div className="overflow-x-auto">
        <div className="min-w-[72rem]">
          <div className="grid items-center gap-1 border-b-2 border-slate-200 pb-2" style={{ gridTemplateColumns: gridTemplate }}>
            {columnHeads.map((column) => (
              <p className="px-2 text-[11px] font-black uppercase tracking-wide text-slate-500" key={column.key}>
                {column.label}
              </p>
            ))}
            <p className="px-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Actions</p>
          </div>

          {isLoading ? (
            <p className="flex items-center gap-2 px-2 py-8 text-sm font-bold text-slate-500">
              <RotateCcw className="size-4 animate-spin" />
              Loading Misc Litigation rows...
            </p>
          ) : visibleRows.length ? (
            visibleRows.map((row) => (
              <div
                className="grid items-center gap-1 border-b border-slate-100 py-0.5 last:border-b-0 hover:bg-slate-50/60"
                key={row.id}
                style={{ gridTemplateColumns: gridTemplate }}
              >
                <input className={cellClass} disabled={!canEditRegister} onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "name", event.target.value)} placeholder="Party / matter name" value={row.name} />
                <select className={cellClass} disabled={!canEditRegister} onChange={(event) => { updateCell(row.id, "task_nature", event.target.value); saveRow(row.id); }} value={row.task_nature}>
                  <option value="">Select</option>
                  {taskNatureOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                  {row.task_nature && !taskNatureOptions.includes(row.task_nature) ? <option value={row.task_nature}>{row.task_nature}</option> : null}
                </select>
                <select className={cellClass} disabled={!canEditRegister} onChange={(event) => { updateCell(row.id, "status", event.target.value); saveRow(row.id); }} value={row.status}>
                  <option value="">Select</option>
                  {statusOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
                <input className={cellClass} disabled={!canEditRegister} onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "due_date", event.target.value)} placeholder="dd-mm-yyyy" value={row.due_date} />
                <input className={cellClass} disabled={!canEditRegister} inputMode="decimal" onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "fees", event.target.value)} placeholder="0" value={row.fees} />
                <select className={cellClass} disabled={!canEditRegister} onChange={(event) => { updateCell(row.id, "billing", event.target.value); saveRow(row.id); }} value={row.billing}>
                  <option value="">Select</option>
                  {billingOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
                <input className={cellClass} disabled={!canEditRegister} onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "engaged_counsel", event.target.value)} placeholder="Counsel name" value={row.engaged_counsel} />
                <input className={cellClass} disabled={!canEditRegister} inputMode="decimal" onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "engaged_counsel_fees", event.target.value)} placeholder="0" value={row.engaged_counsel_fees} />
                <input className={cellClass} disabled={!canEditRegister} onBlur={() => saveRow(row.id)} onChange={(event) => updateCell(row.id, "forum", event.target.value)} placeholder="Court / authority" value={row.forum} />
                <div className="flex items-center gap-1 px-1">
                  {canDeleteRegister ? (
                    <button
                      aria-label={`Delete ${row.name || "row"}`}
                      className="inline-flex size-7 items-center justify-center rounded border border-rose-200 text-rose-700 transition hover:bg-rose-50"
                      onClick={() => void deleteRow(row)}
                      title="Delete this row (Senior Manager / Partner only)"
                      type="button"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          ) : (
            <p className="px-2 py-8 text-sm font-bold text-slate-500">
              {rows.length ? "No rows match the search." : "No rows yet. Use Add row to create the first matter."}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
