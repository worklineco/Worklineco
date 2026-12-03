"use client";

import { ArrowDown, ArrowUp, Download, Filter, Pencil, Plus, ReceiptText, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx-js-style";
import { filterOptionHighlightClass, useFilterMenuKeys } from "@/components/shared/filter-menu-keys";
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
const statusOptions = ["Open", "In Progress", "Filed", "Closed"];
const billingOptions = ["Yes", "No"];
const billingTeamOptions = ["Team 01", "Team 02", "Team 03", "Team 04", "Team 05", "Team 06", "Team 07", "Team 08"];
const voucherTypeOptions = ["Proforma Invoice", "Tax Invoice", "Debit Note", "Credit Note"];
const gstinStateByCode: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka",
  "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory"
};

function stateFromGstin(value: unknown) {
  return gstinStateByCode[String(value ?? "").trim().slice(0, 2)] ?? "";
}

function normalizeGstin(value: unknown) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function normalizeClientName(value: unknown) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

type ClientRegisterRow = Record<string, string>;

function getClientEmails(rows: ClientRegisterRow[]) {
  const emails: string[] = [];
  for (const row of rows) {
    for (const part of String(row?.["Email ID"] ?? "").split(/[,;\s]+/)) {
      const email = part.trim();
      if (email.includes("@") && !emails.includes(email)) {
        emails.push(email);
      }
    }
  }
  return emails;
}

// Mirrors the Litigation push-to-billing draft: same fields, same mandatory
// GSTIN and POC Email, and the same Draft record sent to /api/billing.
type BillDraft = {
  client: string;
  description: string;
  group_name: string;
  gstin: string;
  include_ope_in_fees: string;
  ope: string;
  ope_remarks: string;
  owner_team: string;
  place_of_supply: string;
  poc_email: string;
  poc_email_options: string[];
  professional_fee: string;
  remarks: string;
  rowId: string;
  rowLabel: string;
  voucher_type: string;
};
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
const blanksLabel = "(Blanks)";
const numericColumns = new Set<keyof MiscRow>(["fees", "engaged_counsel_fees"]);

/** Sort key: dates become yyyymmdd, numbers pad, blanks always sort last. */
function sortValue(row: MiscRow, key: keyof MiscRow) {
  const raw = String(row[key] ?? "").trim();
  if (!raw) {
    return "";
  }
  if (key === "due_date") {
    const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw);
    return match ? `${match[3]}${match[2]}${match[1]}` : raw.toLowerCase();
  }
  if (numericColumns.has(key)) {
    const numeric = Number.parseFloat(raw.replace(/[^0-9.-]/g, ""));
    return Number.isFinite(numeric) ? String(numeric).padStart(16, "0") : raw.toLowerCase();
  }
  return raw.toLowerCase();
}

function filterLabel(value: string) {
  return value.trim() || blanksLabel;
}

type RowFields = Omit<MiscRow, "id">;

const emptyForm: RowFields = {
  name: "",
  task_nature: "",
  status: "Open",
  due_date: "",
  fees: "",
  billing: "",
  engaged_counsel: "",
  engaged_counsel_fees: "",
  forum: ""
};

/** Form checks mirroring the registers: name needed, date dd-mm-yyyy, fees numeric. */
function validateForm(form: RowFields) {
  if (!form.name.trim()) {
    return "Name is required.";
  }
  if (form.due_date.trim() && !/^\d{2}-\d{2}-\d{4}$/.test(form.due_date.trim())) {
    return "Due Date must be dd-mm-yyyy.";
  }
  for (const [label, value] of [["Fees", form.fees], ["Engaged Counsel Fees", form.engaged_counsel_fees]] as const) {
    if (value.trim() && !Number.isFinite(Number.parseFloat(value.replace(/[^0-9.-]/g, "")))) {
      return `${label} must be a number.`;
    }
  }
  return "";
}

const formControlClass =
  "h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-sm font-semibold text-slate-900 outline-none focus:border-navy-400";

/** Add/Edit form, same pattern as the other registers: labeled fields, pinned footer. */
function RowFormModal({
  initial,
  onClose,
  onSave,
  title
}: {
  initial: RowFields;
  onClose: () => void;
  onSave: (form: RowFields) => Promise<string>;
  title: string;
}) {
  const [form, setForm] = useState<RowFields>(initial);
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  function setField(key: keyof RowFields, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save() {
    const problem = validateForm(form);
    if (problem) {
      setError(problem);
      return;
    }
    setIsSaving(true);
    const failure = await onSave(form);
    if (failure) {
      setError(failure);
      setIsSaving(false);
      return;
    }
    onClose();
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/40 p-4">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h2 className="text-base font-black text-slate-950">{title}</h2>
          <button className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" onClick={onClose} type="button">
            <X className="size-4" />
          </button>
        </header>
        <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto p-5 sm:grid-cols-2">
          <label className="text-xs font-black uppercase tracking-wide text-slate-500 sm:col-span-2">
            Name
            <input autoFocus className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("name", event.target.value)} placeholder="Party / matter name" value={form.name} />
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Task Nature
            <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("task_nature", event.target.value)} value={form.task_nature}>
              <option value="">Select</option>
              {taskNatureOptions.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Status
            <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("status", event.target.value)} value={form.status}>
              <option value="">Select</option>
              {statusOptions.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Due Date
            <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("due_date", event.target.value)} placeholder="dd-mm-yyyy" value={form.due_date} />
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Fees
            <input className={`${formControlClass} mt-1 normal-case`} inputMode="decimal" onChange={(event) => setField("fees", event.target.value)} placeholder="0" value={form.fees} />
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Billing
            <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("billing", event.target.value)} value={form.billing}>
              <option value="">Select</option>
              {billingOptions.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Engaged Counsel
            <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("engaged_counsel", event.target.value)} placeholder="Counsel name" value={form.engaged_counsel} />
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Engaged Counsel Fees
            <input className={`${formControlClass} mt-1 normal-case`} inputMode="decimal" onChange={(event) => setField("engaged_counsel_fees", event.target.value)} placeholder="0" value={form.engaged_counsel_fees} />
          </label>
          <label className="text-xs font-black uppercase tracking-wide text-slate-500">
            Forum
            <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => setField("forum", event.target.value)} placeholder="Court / authority" value={form.forum} />
          </label>
        </div>
        {error ? <p className="border-t border-rose-100 bg-rose-50 px-5 py-2 text-sm font-bold text-rose-700">{error}</p> : null}
        <footer className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
          <button className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="rounded-xl bg-navy-700 px-4 py-2 text-sm font-black text-white hover:bg-navy-800 disabled:opacity-50"
            disabled={isSaving}
            onClick={() => void save()}
            type="button"
          >
            {isSaving ? "Saving..." : "Save"}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Excel-style column filter menu: search, tick values, Apply. */
function ColumnFilterMenu({
  onApply,
  onClose,
  selected,
  values
}: {
  onApply: (selected: string[] | null) => void;
  onClose: () => void;
  selected: string[] | null;
  values: string[];
}) {
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<Set<string>>(() => new Set(selected ?? values));
  const query = search.trim().toLowerCase();
  const visibleValues = query ? values.filter((value) => filterLabel(value).toLowerCase().includes(query)) : values;

  function toggleValue(value: string) {
    setDraft((current) => {
      const next = new Set(current);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
  }

  function applyDraft() {
    const chosen = values.filter((value) => draft.has(value));
    onApply(chosen.length === values.length ? null : chosen);
  }

  const { handleMenuKeyDown, highlight, setHighlight } = useFilterMenuKeys({
    itemCount: visibleValues.length,
    onApply: applyDraft,
    onToggleIndex: (index) => toggleValue(visibleValues[index])
  });

  return (
    <>
      <div className="fixed inset-0 z-[70]" onClick={onClose} />
      <div
        className="absolute left-0 top-full z-[75] mt-1 flex max-h-80 w-64 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white p-2 text-left shadow-xl"
        onKeyDown={handleMenuKeyDown}
      >
        <input
          autoFocus
          className="mb-2 h-8 w-full rounded-md border border-slate-200 px-2 text-xs font-semibold normal-case outline-none focus:border-navy-400"
          onChange={(event) => {
            setSearch(event.target.value);
            setHighlight(-1);
          }}
          placeholder="Search values"
          value={search}
        />
        <div className="mb-2 flex gap-2 text-[11px] font-bold">
          <button className="text-navy-700 hover:underline" onClick={() => setDraft(new Set(values))} type="button">
            Select all
          </button>
          <button className="text-slate-500 hover:underline" onClick={() => setDraft(new Set())} type="button">
            Clear
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {visibleValues.length ? (
            visibleValues.map((value, index) => (
              <label
                className={`flex cursor-pointer items-center gap-2 px-1 py-1 text-xs font-semibold normal-case text-slate-700${filterOptionHighlightClass(index === highlight)}`}
                data-filter-option={index}
                key={value || "__blank__"}
              >
                <input
                  checked={draft.has(value)}
                  className="size-3.5 accent-navy-700"
                  onChange={() => toggleValue(value)}
                  type="checkbox"
                />
                <span className="truncate">{filterLabel(value)}</span>
              </label>
            ))
          ) : (
            <p className="px-1 py-2 text-xs font-semibold text-slate-400">No values match.</p>
          )}
        </div>
        <div className="mt-2 flex justify-end gap-2 border-t border-slate-100 pt-2">
          <button
            className="rounded-md border border-slate-200 px-2.5 py-1 text-xs font-bold text-slate-600 hover:bg-slate-50"
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            className="rounded-md bg-navy-700 px-2.5 py-1 text-xs font-black text-white hover:bg-navy-800"
            onClick={applyDraft}
            type="button"
          >
            Apply
          </button>
        </div>
      </div>
    </>
  );
}

export function MiscLitigationRegister() {
  const { canDeleteRegister, canEditRegister } = useRegisterEditAccess();
  const [rows, setRows] = useState<MiscRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<keyof MiscRow | "">("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  // null/absent = no filter on that column; otherwise the ticked raw values.
  const [columnFilters, setColumnFilters] = useState<Partial<Record<keyof MiscRow, string[]>>>({});
  const [openFilterKey, setOpenFilterKey] = useState<keyof MiscRow | "">("");
  // "" = closed, "new" = add form, otherwise the row id being edited.
  const [formRowId, setFormRowId] = useState("");
  const [billDraft, setBillDraft] = useState<BillDraft | null>(null);
  const [isSavingBill, setIsSavingBill] = useState(false);
  const [billMessage, setBillMessage] = useState("");
  const [billErrorsVisible, setBillErrorsVisible] = useState(false);
  const myTeamRef = useRef("");
  const clientRowsRef = useRef<ClientRegisterRow[] | null>(null);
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
    // The creator's own team prefills the bill's Team, same idea as the
    // Litigation push carrying the row's team.
    void fetch("/api/me", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((me: { team?: string } | null) => {
        if (me?.team) {
          myTeamRef.current = String(me.team);
        }
      })
      .catch(() => undefined);
  }, []);

  async function loadClientRows() {
    if (clientRowsRef.current) {
      return clientRowsRef.current;
    }
    try {
      const response = await fetch("/api/client-records/managed", { cache: "no-store" });
      const result = (await response.json().catch(() => null)) as { rows?: ClientRegisterRow[] } | null;
      clientRowsRef.current = response.ok ? result?.rows ?? [] : [];
    } catch {
      clientRowsRef.current = [];
    }
    return clientRowsRef.current;
  }

  /** Same matching as Litigation: GSTIN first, then exact client name. */
  async function findBillingClients(gstin: string, clientName: string) {
    const normalizedGstin = normalizeGstin(gstin);
    const normalizedName = normalizeClientName(clientName);
    if (!normalizedGstin && !normalizedName) {
      return [];
    }
    const clientRows = await loadClientRows();
    const matchedByGstin = normalizedGstin
      ? clientRows.filter((row) => normalizeGstin(row["GSTIN/UIN"]) === normalizedGstin)
      : [];
    if (matchedByGstin.length > 0) {
      return matchedByGstin;
    }
    return normalizedName ? clientRows.filter((row) => normalizeClientName(row.Particulars) === normalizedName) : [];
  }

  async function openBillDraft(row: MiscRow) {
    if (!canEditRegister) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    if (row.billing.trim().toLowerCase() === "yes") {
      setMessage(`${row.name.trim() || "This row"} is already marked as billed.`);
      return;
    }
    const rowLabel = row.name.trim() || "Misc Litigation row";
    const description = `Professional Fees for ${row.task_nature.trim() || "Misc Litigation matter"}${
      row.name.trim() ? ` in the matter of ${row.name.trim()}` : ""
    }${row.forum.trim() ? ` before ${row.forum.trim()}` : ""}`;

    setBillMessage("");
    setBillErrorsVisible(false);
    setBillDraft({
      client: row.name.trim(),
      description,
      group_name: "",
      gstin: "",
      include_ope_in_fees: "No",
      ope: "",
      ope_remarks: "",
      owner_team: myTeamRef.current,
      place_of_supply: "",
      poc_email: "",
      poc_email_options: [],
      professional_fee: row.fees.trim(),
      remarks: "",
      rowId: row.id,
      rowLabel,
      voucher_type: "Proforma Invoice"
    });

    const matched = await findBillingClients("", row.name);
    if (matched.length > 0) {
      const emails = getClientEmails(matched);
      const matchedGstin = String(matched[0]["GSTIN/UIN"] ?? "").trim();
      setBillDraft((current) => {
        if (!current || current.rowId !== row.id) {
          return current;
        }
        const nextGstin = current.gstin || matchedGstin;
        return {
          ...current,
          client: String(matched[0].Particulars ?? "").trim() || current.client,
          group_name: String(matched[0].Group ?? "").trim() || current.group_name,
          gstin: nextGstin,
          place_of_supply: current.place_of_supply || stateFromGstin(nextGstin),
          poc_email: emails[0] ?? current.poc_email,
          poc_email_options: emails
        };
      });
    }
  }

  function updateBillDraft(field: keyof BillDraft, value: string) {
    setBillDraft((current) => (current ? { ...current, [field]: value } : current));
  }

  function updateBillGstin(value: string) {
    setBillDraft((current) =>
      current ? { ...current, gstin: value, place_of_supply: stateFromGstin(value) || current.place_of_supply } : current
    );
  }

  async function saveBillDraft() {
    if (!billDraft || isSavingBill) {
      return;
    }
    if (!billDraft.gstin.trim() || !billDraft.poc_email.trim()) {
      setBillErrorsVisible(true);
      setBillMessage("GSTIN and POC Email are mandatory before creating the bill.");
      return;
    }
    setBillErrorsVisible(false);
    setIsSavingBill(true);
    setBillMessage("Creating billing record...");
    try {
      const response = await fetch("/api/billing", {
        body: JSON.stringify({
          record: {
            amount: billDraft.professional_fee,
            billing_status: "Draft",
            cgst: 0,
            client: billDraft.client,
            description: billDraft.description,
            group_name: billDraft.group_name,
            gstin: billDraft.gstin,
            igst: 0,
            include_ope_in_fees: billDraft.include_ope_in_fees,
            ope: billDraft.ope,
            ope_remarks: billDraft.ope_remarks,
            owner_team: billDraft.owner_team,
            place_of_supply: billDraft.place_of_supply,
            poc_email: billDraft.poc_email,
            remarks: billDraft.remarks,
            sgst: 0,
            source_module: "misc_litigation",
            task_code: "",
            voucher_type: billDraft.voucher_type
          }
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; record?: { id?: string } };
      if (!response.ok || !result.record?.id) {
        setBillMessage(result.error ?? "Could not create billing record.");
        setIsSavingBill(false);
        return;
      }
      // Mark the register row as billed, like Litigation stamps its row.
      updateCell(billDraft.rowId, "billing", "Yes");
      saveRow(billDraft.rowId);
      setMessage(`Billing record created for ${billDraft.rowLabel}.`);
      setBillDraft(null);
      setIsSavingBill(false);
    } catch (error) {
      setBillMessage(error instanceof Error ? error.message : "Could not create billing record.");
      setIsSavingBill(false);
    }
  }

  /** Saves the Add/Edit form; returns an error message, or "" on success. */
  async function saveForm(form: RowFields) {
    try {
      const isNew = formRowId === "new";
      const response = await fetch(apiPath, {
        body: JSON.stringify(isNew ? { action: "add", row: form } : { action: "update", id: formRowId, row: form }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => null)) as { error?: string; row?: MiscRow } | null;
      if (!response.ok || !result?.row) {
        return result?.error ?? "Could not save the row.";
      }
      const saved = result.row as MiscRow;
      setRows((current) => (isNew ? [saved, ...current] : current.map((row) => (row.id === saved.id ? saved : row))));
      setMessage(isNew ? `Added ${saved.name.trim() || "the new row"}.` : `Saved ${saved.name.trim() || "the row"}.`);
      return "";
    } catch {
      return "Could not save the row.";
    }
  }

  /** Exports the current view (filters, search and sort applied) as Excel. */
  function exportView() {
    const exportRows = visibleRows.map((row, index) => ({
      "S.no.": index + 1,
      "Name": row.name,
      "Task Nature": row.task_nature,
      "Status": row.status,
      "Due Date": row.due_date,
      "Fees": row.fees,
      "Billing": row.billing,
      "Engaged Counsel": row.engaged_counsel,
      "Engaged Counsel Fees": row.engaged_counsel_fees,
      "Forum": row.forum
    }));
    const worksheet = XLSX.utils.json_to_sheet(exportRows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Misc Litigation");
    XLSX.writeFile(workbook, "workline-misc-litigation.xlsx");
    setMessage(`Exported ${exportRows.length} row${exportRows.length === 1 ? "" : "s"}.`);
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

  function toggleSort(key: keyof MiscRow) {
    if (sortKey === key) {
      if (sortDir === "asc") {
        setSortDir("desc");
      } else {
        setSortKey("");
        setSortDir("asc");
      }
      return;
    }
    setSortKey(key);
    setSortDir("asc");
  }

  const query = search.trim().toLowerCase();
  const activeFilters = Object.entries(columnFilters).filter(([, selected]) => Array.isArray(selected)) as Array<
    [keyof MiscRow, string[]]
  >;
  const visibleRows = useMemo(() => {
    let result = rows;
    if (activeFilters.length) {
      result = result.filter((row) =>
        activeFilters.every(([key, selected]) => selected.includes(String(row[key] ?? "").trim()))
      );
    }
    if (query) {
      result = result.filter((row) => Object.values(row).some((value) => String(value).toLowerCase().includes(query)));
    }
    if (sortKey) {
      const direction = sortDir === "asc" ? 1 : -1;
      result = [...result].sort((first, second) => {
        const a = sortValue(first, sortKey);
        const b = sortValue(second, sortKey);
        if (!a && !b) return 0;
        if (!a) return 1;
        if (!b) return -1;
        return a.localeCompare(b) * direction;
      });
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, query, sortKey, sortDir, columnFilters]);
  const gridTemplate = `${columnHeads.map((column) => column.width).join(" ")} 7rem`;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          className="inline-flex items-center gap-1.5 rounded-xl bg-navy-700 px-3 py-2 text-sm font-black text-white transition hover:bg-navy-800 disabled:opacity-50"
          disabled={!canEditRegister}
          onClick={() => (canEditRegister ? setFormRowId("new") : setMessage(viewOnlyRegisterMessage))}
          type="button"
        >
          <Plus className="size-4" />
          Add row
        </button>
        <button
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-600 transition hover:bg-slate-50"
          onClick={exportView}
          title="Download the current view (filters and sort applied) as Excel"
          type="button"
        >
          <Download className="size-4" />
          Export view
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
            {columnHeads.map((column) => {
              const filterActive = Array.isArray(columnFilters[column.key]);
              const distinctValues = Array.from(new Set(rows.map((row) => String(row[column.key] ?? "").trim()))).sort(
                (first, second) => filterLabel(first).localeCompare(filterLabel(second))
              );
              return (
                <div className="relative flex items-center gap-0.5 px-2" key={column.key}>
                  <button
                    className="flex min-w-0 items-center gap-1 text-left text-[11px] font-black uppercase tracking-wide text-slate-500 transition hover:text-navy-700"
                    onClick={() => toggleSort(column.key)}
                    title="Sort (click again to reverse, a third time to clear)"
                    type="button"
                  >
                    <span className="truncate">{column.label}</span>
                    {sortKey === column.key ? (
                      sortDir === "asc" ? <ArrowUp className="size-3 shrink-0" /> : <ArrowDown className="size-3 shrink-0" />
                    ) : null}
                  </button>
                  <button
                    aria-label={`Filter ${column.label}`}
                    className={`shrink-0 rounded p-0.5 transition ${filterActive ? "text-navy-700" : "text-slate-300 hover:text-navy-700"}`}
                    onClick={() => setOpenFilterKey((current) => (current === column.key ? "" : column.key))}
                    title={filterActive ? "Filter active" : "Filter this column"}
                    type="button"
                  >
                    <Filter className={`size-3 ${filterActive ? "fill-navy-700" : ""}`} />
                  </button>
                  {filterActive ? (
                    <button
                      aria-label={`Clear ${column.label} filter`}
                      className="shrink-0 rounded p-0.5 text-slate-400 hover:text-rose-600"
                      onClick={() =>
                        setColumnFilters((current) => {
                          const next = { ...current };
                          delete next[column.key];
                          return next;
                        })
                      }
                      title="Clear this filter"
                      type="button"
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                  {openFilterKey === column.key ? (
                    <ColumnFilterMenu
                      onApply={(selected) => {
                        setColumnFilters((current) => {
                          const next = { ...current };
                          if (selected === null) {
                            delete next[column.key];
                          } else {
                            next[column.key] = selected;
                          }
                          return next;
                        });
                        setOpenFilterKey("");
                      }}
                      onClose={() => setOpenFilterKey("")}
                      selected={columnFilters[column.key] ?? null}
                      values={distinctValues}
                    />
                  ) : null}
                </div>
              );
            })}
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
                  <button
                    aria-label={`Edit ${row.name || "row"}`}
                    className="inline-flex size-7 items-center justify-center rounded border border-sky-200 text-sky-700 transition hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-40"
                    disabled={!canEditRegister}
                    onClick={() => (canEditRegister ? setFormRowId(row.id) : setMessage(viewOnlyRegisterMessage))}
                    title="Edit in a form"
                    type="button"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    aria-label={`Create bill for ${row.name || "row"}`}
                    className="inline-flex size-7 items-center justify-center rounded border border-lime-200 text-lime-700 transition hover:bg-lime-50 disabled:cursor-not-allowed disabled:opacity-40"
                    disabled={!canEditRegister || row.billing.trim().toLowerCase() === "yes"}
                    onClick={() => void openBillDraft(row)}
                    title={row.billing.trim().toLowerCase() === "yes" ? "Already billed (Billing = Yes)" : "Create billing record"}
                    type="button"
                  >
                    <ReceiptText className="size-3.5" />
                  </button>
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

      {formRowId ? (
        <RowFormModal
          initial={
            formRowId === "new"
              ? emptyForm
              : (() => {
                  const row = rows.find((item) => item.id === formRowId);
                  if (!row) {
                    return emptyForm;
                  }
                  const fields: Record<string, string> = { ...row };
                  delete fields.id;
                  return fields as RowFields;
                })()
          }
          onClose={() => setFormRowId("")}
          onSave={saveForm}
          title={formRowId === "new" ? "Add Misc Litigation row" : "Edit Misc Litigation row"}
        />
      ) : null}

      {billDraft ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/40 p-4">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
            <header className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
              <h2 className="text-base font-black text-slate-950">Create billing record — {billDraft.rowLabel}</h2>
              <button className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" onClick={() => setBillDraft(null)} type="button">
                <X className="size-4" />
              </button>
            </header>
            <div className="grid min-h-0 flex-1 gap-3 overflow-y-auto p-5 sm:grid-cols-2">
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Client
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("client", event.target.value)} value={billDraft.client} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Group
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("group_name", event.target.value)} value={billDraft.group_name} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                GSTIN *
                <input
                  className={`${formControlClass} mt-1 normal-case ${billErrorsVisible && !billDraft.gstin.trim() ? "border-rose-400" : ""}`}
                  onChange={(event) => updateBillGstin(event.target.value)}
                  placeholder="Mandatory"
                  value={billDraft.gstin}
                />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                POC Email *
                <input
                  className={`${formControlClass} mt-1 normal-case ${billErrorsVisible && !billDraft.poc_email.trim() ? "border-rose-400" : ""}`}
                  list="misc-bill-poc-emails"
                  onChange={(event) => updateBillDraft("poc_email", event.target.value)}
                  placeholder="Mandatory"
                  value={billDraft.poc_email}
                />
                <datalist id="misc-bill-poc-emails">
                  {billDraft.poc_email_options.map((email) => (
                    <option key={email} value={email} />
                  ))}
                </datalist>
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Place of Supply
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("place_of_supply", event.target.value)} value={billDraft.place_of_supply} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Team
                <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("owner_team", event.target.value)} value={billDraft.owner_team}>
                  <option value="">Select</option>
                  {billingTeamOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                  {billDraft.owner_team && !billingTeamOptions.includes(billDraft.owner_team) ? (
                    <option value={billDraft.owner_team}>{billDraft.owner_team}</option>
                  ) : null}
                </select>
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Voucher Type
                <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("voucher_type", event.target.value)} value={billDraft.voucher_type}>
                  {voucherTypeOptions.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Professional Fee
                <input className={`${formControlClass} mt-1 normal-case`} inputMode="decimal" onChange={(event) => updateBillDraft("professional_fee", event.target.value)} value={billDraft.professional_fee} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                OPE
                <input className={`${formControlClass} mt-1 normal-case`} inputMode="decimal" onChange={(event) => updateBillDraft("ope", event.target.value)} value={billDraft.ope} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500">
                Include OPE in Fees
                <select className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("include_ope_in_fees", event.target.value)} value={billDraft.include_ope_in_fees}>
                  <option value="No">No</option>
                  <option value="Yes">Yes</option>
                </select>
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500 sm:col-span-2">
                OPE Remarks
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("ope_remarks", event.target.value)} value={billDraft.ope_remarks} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500 sm:col-span-2">
                Matter Description
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("description", event.target.value)} value={billDraft.description} />
              </label>
              <label className="text-xs font-black uppercase tracking-wide text-slate-500 sm:col-span-2">
                Remarks
                <input className={`${formControlClass} mt-1 normal-case`} onChange={(event) => updateBillDraft("remarks", event.target.value)} value={billDraft.remarks} />
              </label>
            </div>
            {billMessage ? (
              <p className="border-t border-amber-100 bg-amber-50 px-5 py-2 text-sm font-bold text-amber-800">{billMessage}</p>
            ) : null}
            <footer className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
              <button className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50" onClick={() => setBillDraft(null)} type="button">
                Cancel
              </button>
              <button
                className="rounded-xl bg-navy-700 px-4 py-2 text-sm font-black text-white hover:bg-navy-800 disabled:opacity-50"
                disabled={isSavingBill}
                onClick={() => void saveBillDraft()}
                type="button"
              >
                {isSavingBill ? "Creating..." : "Create bill"}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </section>
  );
}
