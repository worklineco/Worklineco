"use client";

import { downloadGstatPoa } from "@/lib/gstat/poa-document";
import { getCurrentUser } from "@/lib/supabase/session";
import { getCached, setCached } from "@/lib/data-cache";
import { useRegisterEditAccess, viewOnlyRegisterMessage } from "@/lib/use-register-access";
import { ViewOnlyAccessDialog } from "@/components/shared/view-only-access-dialog";
import { pushUndo } from "@/components/shared/undo";
import { filterOptionHighlightClass, useFilterMenuKeys } from "@/components/shared/filter-menu-keys";
import { readPrimaryTeam, readUserTeams, teamIsAllowed } from "@/lib/user-teams";
import { ArrowDown, ArrowLeft, ArrowUp, Bookmark, Check, ChevronDown, Pin, ChevronUp, Download, Expand, ExternalLink, FileSpreadsheet, FileText, Filter, History, Menu, Pencil, Plus, ReceiptText, Search, Settings2, Star, Trash2, Upload, X } from "lucide-react";
import { LoadingIndicator } from "@/components/shared/loading-indicator";
import Link from "next/link";
import { ChangeEvent, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import * as XLSX from "xlsx-js-style";

type Column = { group?: string; key: string; label: string };
type RowData = Record<string, string | number>;
type AppealRow = {
  data: RowData;
  id?: string;
  import_action?: string;
  row_number: number;
  updated_at?: string;
};
type ExportRow = { displayIndex: number; row: AppealRow };
type EditorState = { draft: RowData; isNew?: boolean; row: AppealRow; rowIndex: number };
type BillingDraft = {
  client: string;
  gstin: string;
  gstat_appeal_id: string;
  include_ope_in_fees: string;
  matter_description: string;
  ope: string;
  ope_remarks: string;
  place_of_supply: string;
  professional_fee: string;
  registration_type: string;
  remarks: string;
  rowIndex: number;
  rowLabel: string;
  voucher_type: string;
};
type ClientRegisterRow = Record<string, string | number>;
type UserAccess = { isPartner: boolean; team: string; teams: string[] };
type CellStyle = NonNullable<XLSX.CellObject["s"]>;
type SortDirection = "asc" | "desc";
type SortState = { columnKey: string; direction: SortDirection } | null;
type ColumnValueFilters = Record<string, string[]>;
type ColumnTextFilters = Record<string, string>;
// Saved views ("My Views"), the same feature the TaskLine registers have.
// They share the taskline_views table, so a GSTAT view is stored under a
// prefixed name and the two lists never show each other's views.
const gstatViewPrefix = "gstat::";
type GstatViewConfig = {
  columnTextFilters?: ColumnTextFilters;
  columnValueFilters?: ColumnValueFilters;
  globalSearch?: string;
  layout?: Partial<ColumnLayout>;
  showNtbdRows?: boolean;
  sortState?: SortState;
};
type GstatSavedView = { config: GstatViewConfig; id: string; is_default?: boolean; name: string };
type ColumnFilterOption = { key: string; label: string };
type FilterMenuPosition = { left: number; listMaxHeight: number; top: number };
type InlineEditorState = { columnKey: string; rowIndex: number; value: string };
type ColumnLayout = { frozenColumnKeys: string[]; hiddenColumnKeys: string[]; order: string[] };
type StatusSummaryItem = { color: string; count: number; key: string; label: string; percentage: number };

const actionColumnWidth = 152;
const columnFilterOptionLimit = 1000;
const blankColumnFilterValue = "__workline_column_blank__";
const maxBulkDeleteRows = 5;
const columnLayoutStorageKey = "workline:gstat-column-layout:v3";
const poaGptUrl = "https://chatgpt.com/g/g-6a1f3abf8d008191985119e155f67c5f-poa-vakalatnama-helper";
const statusSummaryColors = ["#14b8a6", "#0ea5e9", "#a855f7", "#f59e0b", "#ef4444", "#22c55e", "#64748b", "#ec4899"];

const baseColumns: Column[] = [
  "Sno",
  "Person handling",
  "Name",
  "Status",
  "Proceedings Status",
  "Bench",
  "Next Hearing Date",
  "GSTAT Case No.",
  "GSTAT Filing No.",
  "GSTIN",
  "Last Seen on Portal",
  "Source",
  "Entity Group",
  "Entity Name",
  "State Name",
  "Due Date",
  "FY",
  "State/Centre",
  "OIO No",
  "OIO Date",
  "DRC 07 No",
  "DRC 07 Date",
  "OIA No",
  "OIA Date",
  "APL 04 No",
  "APL 04 Date",
  "Appeal By",
  "Additional 10% compliances",
  "Issue in brief",
  "Determined Tax Amount",
  "Determined Interest Amount",
  "Determined Penalty Amount",
  "Refund / Fees",
  "Section No.",
  "Document Link",
  "Remark",
  "ARN of First Appeal",
  "Acknowledgment No.",
  "EL status",
  "GSTAT Login ID",
  "GSTAT Login Password",
  "Bill raised"
].map((label) => ({ key: label, label: label === "Sno" ? "Task Code" : label === "Person handling" ? "Team" : label }));

// Tax Demand, Penalty Demand and Pre Deposit Amount were dropped from the
// register. Nothing was deleted from the database, so putting a group back
// here brings its figures back with it.
const groupedColumns: { columns: string[]; label: string }[] = [];

const demandColumns: Column[] = groupedColumns.flatMap((group) =>
  group.columns.map((label) => ({
    group: group.label,
    key: `${group.label} - ${label}`,
    label
  }))
);
const billingColumns: Column[] = ["Billing amount", "Billing remarks"].map((label) => ({ key: label, label }));
const columns = [...baseColumns, ...demandColumns, ...billingColumns];
const importActionColumn = "Import Action";
const importActionOptions = ["Add", "Update", "Delete"];
const defaultColumnOrder = columns.map((column) => column.key);
// Added with the GSTAT cause-list work; they sit together after Next Hearing
// Date, in this order.
const tribunalColumnKeys = ["GSTAT Case No.", "GSTAT Filing No.", "GSTIN", "Last Seen on Portal", "Source"];
const columnByKey = new Map(columns.map((column) => [column.key, column]));
const defaultColumnWidth = 92;
const columnWidths: Record<string, number> = {
  "Sno": 120,
  "Person handling": 92,
  "Name": 160,
  "Status": 96,
  "Proceedings Status": 132,
  "Bench": 132,
  "Next Hearing Date": 116,
  "GSTAT Case No.": 168,
  "GSTAT Filing No.": 148,
  "GSTIN": 148,
  "Last Seen on Portal": 124,
  "Source": 150,
  "Entity Group": 142,
  "Entity Name": 320,
  "State Name": 108,
  "Due Date": 112,
  "FY": 96,
  "State/Centre": 106,
  "OIO No": 190,
  "OIO Date": 98,
  "DRC 07 No": 176,
  "DRC 07 Date": 106,
  "OIA No": 184,
  "OIA Date": 98,
  "APL 04 No": 156,
  "APL 04 Date": 106,
  "Appeal By": 130,
  "Additional 10% compliances": 142,
  "Issue in brief": 218,
  "Determined Tax Amount": 128,
  "Determined Interest Amount": 138,
  "Determined Penalty Amount": 138,
  "Refund / Fees": 116,
  "Section No.": 112,
  "Document Link": 132,
  "Remark": 174,
  "ARN of First Appeal": 160,
  "Acknowledgment No.": 150,
  "EL status": 92,
  "GSTAT Login ID": 132,
  "GSTAT Login Password": 142,
  "Bill raised": 88,
  "Billing amount": 112,
  "Billing remarks": 174
};
const tableWidth = actionColumnWidth + columns.reduce((total, column) => total + getColumnWidth(column), 0);
const requiredBlankCheckColumns = baseColumns.filter(
  (column) =>
    column.key !== "Sno" &&
    // The acknowledgment arrives only once the appeal is filed, so a blank
    // here is normal and never flagged.
    column.key !== "Acknowledgment No." &&
    baseColumns.findIndex((item) => item.key === column.key) <=
      baseColumns.findIndex((item) => item.key === "GSTAT Login Password")
);
const teamOptions = [
  "Team 01",
  "Team 03",
  "Team 04",
  "Team 05",
  "Team 06",
  "Team 07",
  "Team 08",
  "Team 09",
  "Team 10",
  "Team 12"
];
const statusOptions = [
  "",
  "NTBD",
  "Drafting in Process",
  "Pending for Review",
  "Sent to Client",
  "Pending for upload",
  "Filed"
];
const appealByOptions = ["Dept", "Assessee"];
const billingInlineColumnKeys = new Set(["Billing amount", "Billing remarks"]);
const billingVoucherOptions = ["Proforma Invoice", "Tax Invoice", "Debit Note", "Credit Note"];
const gstStateByCode: Record<string, string> = {
  "01": "Jammu And Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Orissa",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra And Nagar Haveli & Daman And Diu",
  "27": "Maharashtra",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman And Nicobar",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
  "99": "Other Country"
};
const customStatusOption = "__workline_custom_status__";
const editorSections = [
  {
    fields: [
      "Sno",
      "Person handling",
      "Name",
      "Status",
      "Proceedings Status",
      "Bench",
      "Next Hearing Date",
      "GSTAT Case No.",
      "GSTAT Filing No.",
      "GSTIN",
      "Last Seen on Portal",
      "Source",
      "Entity Group",
      "Entity Name",
      "State Name",
      "Due Date",
      "FY",
      "State/Centre"
    ],
    title: "Basic details"
  },
  {
    fields: [
      "OIO No",
      "OIO Date",
      "DRC 07 No",
      "DRC 07 Date",
      "OIA No",
      "OIA Date",
      "APL 04 No",
      "APL 04 Date",
      "Appeal By",
      "ARN of First Appeal",
      "EL status"
    ],
    title: "Order and appeal"
  },
  {
    fields: [
      "Additional 10% compliances",
      "Issue in brief",
      "Section No.",
      "Document Link",
      "Remark"
    ],
    title: "Compliance and notes"
  },
  {
    fields: [
      "Determined Tax Amount",
      "Determined Interest Amount",
      "Determined Penalty Amount",
      "Refund / Fees"
    ],
    title: "Demand and deposit"
  },
  {
    fields: ["GSTAT Login ID", "GSTAT Login Password"],
    title: "GSTAT login"
  }
];
const demandEditorGroups: { fields: string[]; title: string }[] = [];
const dateFields = new Set(["Next Hearing Date", "Due Date"]);

// An empty register stays empty (no placeholder sheet): team-scoped users
// with no GSTAT matters saw 12 blank "Required" rows otherwise. New rows
// come from the Add button.
const initialRows = createEmptyRows(0);

export function GstatRegister({ isMaximized = false }: { isMaximized?: boolean }) {
  const { canEditRegisterRef } = useRegisterEditAccess();
  const [isViewOnlyDialogOpen, setIsViewOnlyDialogOpen] = useState(false);
  const [isEmbedded, setIsEmbedded] = useState(false);
  const [rows, setRows] = useState<AppealRow[]>(initialRows);
  // Rows kept on screen while you edit them, so a cell edit that no longer
  // matches an active filter does not make the row vanish out from under you.
  // Cleared whenever the filters/search/sort change or the data reloads.
  const [stickyRowIds, setStickyRowIds] = useState<Set<string>>(() => new Set());
  const [columnValueFilters, setColumnValueFilters] = useState<ColumnValueFilters>({});
  const [columnTextFilters, setColumnTextFilters] = useState<ColumnTextFilters>({});
  const [columnOrder, setColumnOrder] = useState<string[]>(defaultColumnOrder);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<Set<string>>(() => new Set());
  const [frozenColumnKeys, setFrozenColumnKeys] = useState<Set<string>>(() => new Set());
  const [hasLoadedColumnLayout, setHasLoadedColumnLayout] = useState(false);
  const [isColumnOptionsOpen, setIsColumnOptionsOpen] = useState(false);
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const [openFilterColumnKey, setOpenFilterColumnKey] = useState<string | null>(null);
  const [filterMenuPosition, setFilterMenuPosition] = useState<FilterMenuPosition | null>(null);
  const [filterSearch, setFilterSearch] = useState("");
  const [draftFilterValues, setDraftFilterValues] = useState<string[]>([]);
  const [inlineEditor, setInlineEditor] = useState<InlineEditorState | null>(null);
  // Background-save machinery (same as the Billing register): saves run per
  // row, chained one after another, while every cell shows its new value
  // instantly. pendingCellEdits keeps the edits not yet confirmed so a server
  // merge never wipes a newer value, and no edit is ever dropped.
  const pendingRowSavesRef = useRef(new Map<string, Promise<void>>());
  const pendingCellEditsRef = useRef(new Map<string, Map<string, string | number>>());
  const lastSavedRowRef = useRef(new Map<string, AppealRow>());
  const latestRowsRef = useRef<AppealRow[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [isEditorReadOnly, setIsEditorReadOnly] = useState(false);
  const [billingDraft, setBillingDraft] = useState<BillingDraft | null>(null);
  const [billingMessage, setBillingMessage] = useState("");
  const [isSavingBilling, setIsSavingBilling] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSavingEditor, setIsSavingEditor] = useState(false);
  const [message, setMessage] = useState("");
  const [isSummaryOpen, setIsSummaryOpen] = useState(false);
  const [showNtbdRows, setShowNtbdRows] = useState(false);
  const [userAccess, setUserAccess] = useState<UserAccess>({ isPartner: false, team: "", teams: [] });
  const [sortState, setSortState] = useState<SortState>(null);
  const [savedViews, setSavedViews] = useState<GstatSavedView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [isViewsOpen, setIsViewsOpen] = useState(false);
  const [viewNameDraft, setViewNameDraft] = useState("");
  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(() => new Set());
  const [, startRowsTransition] = useTransition();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inlineSaveCancelledRef = useRef(false);
  const dataHydratedRef = useRef(false);
  const appealDeepLinkHandledRef = useRef(false);

  useEffect(() => {
    latestRowsRef.current = rows;
  }, [rows]);

  useEffect(() => {
    const embedded = new URLSearchParams(window.location.search).get("embed") === "1";
    setIsEmbedded(embedded);

    if (!embedded) {
      return;
    }

    function closeEmbeddedPopup(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        window.parent.postMessage("workline:gstat-popup:close", window.location.origin);
      }
    }

    document.addEventListener("keydown", closeEmbeddedPopup, true);
    return () => document.removeEventListener("keydown", closeEmbeddedPopup, true);
  }, []);

  const uniqueAppeals = useMemo(
    () => new Set(rows.map((row) => String(row.data["OIA No"] ?? "").trim()).filter(Boolean)).size,
    [rows]
  );
  const duplicateDrc07Numbers = useMemo(() => findDuplicateValues(rows, "DRC 07 No"), [rows]);
  const duplicateOiaNumbers = useMemo(() => findDuplicateValues(rows, "OIA No"), [rows]);
  const orderedColumns = useMemo(
    () =>
      columnOrder
        .map((columnKey) => columnByKey.get(columnKey))
        .filter((column): column is Column => Boolean(column)),
    [columnOrder]
  );
  const visibleColumns = useMemo(
    () => orderedColumns.filter((column) => !hiddenColumnKeys.has(column.key)),
    [hiddenColumnKeys, orderedColumns]
  );
  const frozenLefts = useMemo(() => {
    const lefts = new Map<string, number>();
    let acc = actionColumnWidth;
    for (const column of visibleColumns) {
      if (column.key === "Sno" || frozenColumnKeys.has(column.key)) {
        lefts.set(column.key, acc);
        acc += getColumnWidth(column);
      }
    }
    return lefts;
  }, [frozenColumnKeys, visibleColumns]);
  function frozenInfo(key: string) {
    return { isFrozen: key === "Sno" || frozenColumnKeys.has(key), left: frozenLefts.get(key) ?? 0 };
  }
  const visibleTableWidth = useMemo(
    () => actionColumnWidth + visibleColumns.reduce((total, column) => total + getColumnWidth(column), 0),
    [visibleColumns]
  );
  
  const [globalSearch, setGlobalSearch] = useState("");
  const deferredColumnValueFilters = useDeferredValue(columnValueFilters);
  const deferredColumnTextFilters = useDeferredValue(columnTextFilters);
  const deferredGlobalSearch = useDeferredValue(globalSearch);
  const activeColumnFilterEntries = useMemo(
    () =>
      Object.entries(deferredColumnValueFilters)
        .map(([columnKey, selectedValues]) => ({ column: columnByKey.get(columnKey), selectedValues }))
        .filter(
          (entry): entry is { column: Column; selectedValues: string[] } =>
            Boolean(entry.column) && entry.selectedValues.length > 0
        ),
    [deferredColumnValueFilters]
  );
  const activeColumnTextFilterEntries = useMemo(
    () =>
      Object.entries(deferredColumnTextFilters)
        .map(([columnKey, filter]) => ({ column: columnByKey.get(columnKey), filter }))
        .filter(
          (entry): entry is { column: Column; filter: string } =>
            Boolean(entry.column) && Boolean(entry.filter.trim())
        ),
    [deferredColumnTextFilters]
  );
  const rowSearchText = useMemo(
    () =>
      rows.map((row) =>
        columns
          .map((column) => String(row.data[column.key] ?? ""))
          .join(" ")
          .toLowerCase()
      ),
    [rows]
  );

  const filteredRows = useMemo(
    () => {
      const globalSearchLower = deferredGlobalSearch.toLowerCase().trim();
      const visibleRows = rows
        .map((row, index) => ({ row, originalIndex: index }))
        .filter(({ row, originalIndex }) => {
          // A row being edited stays visible even when its new value no longer
          // matches the active filter, so you have time to finish typing.
          if (row.id && stickyRowIds.has(String(row.id))) {
            return true;
          }
          if (!showNtbdRows && isNtbdStatus(row.data.Status)) {
            return false;
          }

          if (globalSearchLower) {
            const matchesGroupedOiaSearch =
              isGroupedOiaSearch(globalSearchLower) &&
              duplicateOiaNumbers.has(normalizeDuplicateValue(row.data["OIA No"]));
            const matchesGlobal =
              matchesGroupedOiaSearch ||
              rowSearchText[originalIndex]?.includes(globalSearchLower);
            if (!matchesGlobal) return false;
          }

          return activeColumnFilterEntries.every(({ column, selectedValues }) =>
            selectedValues.includes(getColumnFilterValueKey(row.data[column.key], column))
          ) && activeColumnTextFilterEntries.every(({ column, filter }) =>
            matchesColumnFilter(row.data[column.key], column, filter, { duplicateOiaNumbers })
          );
        });

      if (!sortState) {
        return visibleRows;
      }

      const sortColumn = columnByKey.get(sortState.columnKey);

      if (!sortColumn) {
        return visibleRows;
      }

      return [...visibleRows].sort((left, right) => compareRowsForColumn(left, right, sortColumn, sortState.direction));
    },
    [activeColumnFilterEntries, activeColumnTextFilterEntries, deferredGlobalSearch, duplicateOiaNumbers, rows, rowSearchText, showNtbdRows, sortState, stickyRowIds]
  );
  useEffect(() => {
    // Changing any filter, the search, or the sort re-queries the view, so the
    // "keep visible while editing" pins are dropped and the new filter applies
    // cleanly.
    setStickyRowIds((current) => (current.size ? new Set<string>() : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnValueFilters, columnTextFilters, globalSearch, showNtbdRows, sortState]);
  
  const filteredUniqueAppeals = useMemo(
    () => new Set(filteredRows.map(({ row }) => String(row.data["OIA No"] ?? "").trim()).filter(Boolean)).size,
    [filteredRows]
  );
  const statusSummary = useMemo(
    () => getStatusSummary(filteredRows.map(({ row }) => row)),
    [filteredRows]
  );
  const statusSummaryPreview = useMemo(() => statusSummary.filter((item) => item.count > 0).slice(0, 3), [statusSummary]);
  const statusSummaryGroupCount = useMemo(() => statusSummary.filter((item) => item.count > 0).length, [statusSummary]);
  const statusSummaryColumns = useMemo(() => {
    const midpoint = Math.ceil(statusSummary.length / 2);
    return [statusSummary.slice(0, midpoint), statusSummary.slice(midpoint)];
  }, [statusSummary]);
  const statusChartBackground = useMemo(() => getStatusChartBackground(statusSummary), [statusSummary]);
  const selectedStatusFilter = columnValueFilters.Status?.[0] ?? null;
  
  const hasActiveFilters = useMemo(
    () =>
      Boolean(globalSearch.trim()) ||
      Object.values(columnValueFilters).some((selectedValues) => selectedValues.length) ||
      Object.values(columnTextFilters).some((filter) => filter.trim()),
    [columnTextFilters, columnValueFilters, globalSearch]
  );
  const selectedRowIndexes = useMemo(
    () =>
      rows
        .map((row, index) => ({ index, key: getRowSelectionKey(row, index) }))
        .filter(({ key }) => selectedRowKeys.has(key))
        .map(({ index }) => index),
    [rows, selectedRowKeys]
  );
  const selectedPoaRow = selectedRowIndexes.length === 1 ? rows[selectedRowIndexes[0]] : null;
  const visibleRowKeys = useMemo(
    () => filteredRows.map(({ row, originalIndex }) => getRowSelectionKey(row, originalIndex)),
    [filteredRows]
  );
  const selectedVisibleRowCount = visibleRowKeys.filter((key) => selectedRowKeys.has(key)).length;
  const areAllVisibleRowsSelected = visibleRowKeys.length > 0 && selectedVisibleRowCount === visibleRowKeys.length;
  const areSomeVisibleRowsSelected = selectedVisibleRowCount > 0 && !areAllVisibleRowsSelected;
  const openFilterColumn = openFilterColumnKey ? columnByKey.get(openFilterColumnKey) ?? null : null;
  const openColumnFilterOptions = useMemo(
    () =>
      openFilterColumn
        ? getUniqueColumnFilterOptions(rows, openFilterColumn, columnFilterOptionLimit)
        : [],
    [openFilterColumn, rows]
  );
  const visibleColumnFilterOptions = useMemo(() => {
    const search = filterSearch.trim().toLowerCase();

    if (!search) {
      return openColumnFilterOptions;
    }

    return openColumnFilterOptions.filter((option) => option.label.toLowerCase().includes(search));
  }, [filterSearch, openColumnFilterOptions]);

  function toggleSort(column: Column) {
    setSortState((currentSort) => {
      if (currentSort?.columnKey !== column.key) {
        return { columnKey: column.key, direction: "asc" };
      }

      if (currentSort.direction === "asc") {
        return { columnKey: column.key, direction: "desc" };
      }

      return null;
    });
  }

  function toggleRowSelection(row: AppealRow, rowIndex: number) {
    const rowKey = getRowSelectionKey(row, rowIndex);

    setSelectedRowKeys((currentKeys) => {
      const nextKeys = new Set(currentKeys);

      if (nextKeys.has(rowKey)) {
        nextKeys.delete(rowKey);
      } else {
        nextKeys.add(rowKey);
      }

      return nextKeys;
    });
  }

  function toggleVisibleRowSelection() {
    setSelectedRowKeys((currentKeys) => {
      const nextKeys = new Set(currentKeys);

      if (areAllVisibleRowsSelected) {
        visibleRowKeys.forEach((key) => nextKeys.delete(key));
      } else {
        visibleRowKeys.forEach((key) => nextKeys.add(key));
      }

      return nextKeys;
    });
  }

  function openColumnFilter(column: Column, anchor: HTMLElement, clickPoint?: { clientX: number; clientY: number }) {
    const options = getUniqueColumnFilterOptions(rows, column, columnFilterOptionLimit);
    const appliedValues = columnValueFilters[column.key];
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 320;
    const viewportPadding = 12;
    const menuChromeHeight = 196;
    const minListHeight = 110;
    const preferredListHeight = 210;
    const anchorX = clickPoint?.clientX ?? rect.left + rect.width / 2;
    const anchorY = clickPoint?.clientY ?? rect.bottom;
    const spaceBelow = window.innerHeight - anchorY - viewportPadding - 14;
    const spaceAbove = anchorY - viewportPadding - 14;
    const shouldOpenBelow = spaceBelow >= menuChromeHeight + minListHeight || spaceBelow >= spaceAbove;
    const availableHeight = shouldOpenBelow ? spaceBelow : spaceAbove;
    const listMaxHeight = Math.max(minListHeight, Math.min(preferredListHeight, availableHeight - menuChromeHeight));
    const top = shouldOpenBelow
      ? anchorY + 14
      : Math.max(viewportPadding, anchorY - menuChromeHeight - listMaxHeight - 14);
    const left = Math.min(
      Math.max(viewportPadding, anchorX - menuWidth / 2),
      Math.max(viewportPadding, window.innerWidth - menuWidth - viewportPadding)
    );

    setOpenFilterColumnKey(column.key);
    setFilterMenuPosition({
      left,
      listMaxHeight,
      top
    });
    setFilterSearch("");
    setDraftFilterValues(appliedValues?.length ? appliedValues : options.map((option) => option.key));
  }

  const closeColumnFilter = useCallback(() => {
    setOpenFilterColumnKey(null);
    setFilterMenuPosition(null);
    setFilterSearch("");
    setDraftFilterValues([]);
  }, []);

  useEffect(() => {
    if (!openFilterColumnKey) {
      return;
    }

    function handleFilterKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        closeColumnFilter();
        return;
      }

      // Excel-style shortcut: C clears this column's filter, unless the user
      // is typing in the search box.
      const target = event.target;
      const isTyping = target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type !== "checkbox");

      if ((event.key === "c" || event.key === "C") && !isTyping && openFilterColumnKey) {
        event.preventDefault();
        setColumnValueFilters((currentFilters) => {
          const nextFilters = { ...currentFilters };
          delete nextFilters[openFilterColumnKey];
          return nextFilters;
        });
        closeColumnFilter();
      }
    }

    function handleFilterPointerDown(event: PointerEvent) {
      const target = event.target;

      if (target instanceof Element && target.closest("[data-gstat-filter-menu]")) {
        return;
      }

      closeColumnFilter();
    }

    function closeOnViewportChange(event: Event) {
      if (event.target instanceof Element && event.target.closest("[data-gstat-filter-menu]")) {
        return;
      }

      closeColumnFilter();
    }

    document.addEventListener("keydown", handleFilterKeyDown);
    document.addEventListener("pointerdown", handleFilterPointerDown);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);

    return () => {
      document.removeEventListener("keydown", handleFilterKeyDown);
      document.removeEventListener("pointerdown", handleFilterPointerDown);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [closeColumnFilter, openFilterColumnKey]);

  function toggleDraftFilterValue(value: string) {
    setDraftFilterValues((currentValues) =>
      currentValues.includes(value)
        ? currentValues.filter((currentValue) => currentValue !== value)
        : [...currentValues, value]
    );
  }

  function toggleVisibleDraftFilterValues() {
    const visibleValues = visibleColumnFilterOptions.map((option) => option.key);
    const selectedVisibleValues = visibleValues.filter((value) => draftFilterValues.includes(value));

    setDraftFilterValues((currentValues) => {
      if (selectedVisibleValues.length === visibleValues.length) {
        return currentValues.filter((value) => !visibleValues.includes(value));
      }

      return Array.from(new Set([...currentValues, ...visibleValues]));
    });
  }

  function setColumnSort(column: Column, direction: SortDirection) {
    setSortState({ columnKey: column.key, direction });
  }

  function applyColumnFilter(column: Column) {
    const allValues = openColumnFilterOptions.map((option) => option.key);
    const selectedValues = allValues.filter((value) => draftFilterValues.includes(value));

    setColumnValueFilters((currentFilters) => {
      const nextFilters = { ...currentFilters };

      if (!selectedValues.length || selectedValues.length === allValues.length) {
        delete nextFilters[column.key];
      } else {
        nextFilters[column.key] = selectedValues;
      }

      return nextFilters;
    });
    closeColumnFilter();
  }

  function clearColumnFilter(column: Column) {
    setColumnValueFilters((currentFilters) => {
      const nextFilters = { ...currentFilters };
      delete nextFilters[column.key];
      return nextFilters;
    });
    closeColumnFilter();
  }

  function updateColumnTextFilter(column: Column, value: string) {
    setColumnTextFilters((currentFilters) => {
      const nextFilters = { ...currentFilters };

      if (value.trim()) {
        nextFilters[column.key] = value;
      } else {
        delete nextFilters[column.key];
      }

      return nextFilters;
    });
  }

  function clearAllFilters() {
    setGlobalSearch("");
    setColumnValueFilters({});
    setColumnTextFilters({});
    closeColumnFilter();
  }

  function applyStatusSummaryFilter(statusKey: string) {
    setColumnValueFilters((currentFilters) => {
      const nextFilters = { ...currentFilters };

      if (nextFilters.Status?.length === 1 && nextFilters.Status[0] === statusKey) {
        delete nextFilters.Status;
      } else {
        nextFilters.Status = [statusKey];
      }

      return nextFilters;
    });
    closeColumnFilter();
  }

  function applyColumnLayout(layout: ColumnLayout) {
    const normalizedLayout = normalizeColumnLayout(layout);
    setColumnOrder(normalizedLayout.order);
    setHiddenColumnKeys(new Set(normalizedLayout.hiddenColumnKeys));
    setFrozenColumnKeys(new Set(normalizedLayout.frozenColumnKeys));
    setIsColumnOptionsOpen(false);
  }

  function captureViewConfig(): GstatViewConfig {
    return {
      columnTextFilters,
      columnValueFilters,
      globalSearch,
      layout: {
        frozenColumnKeys: Array.from(frozenColumnKeys),
        hiddenColumnKeys: Array.from(hiddenColumnKeys),
        order: columnOrder
      },
      showNtbdRows,
      sortState
    };
  }

  function applyViewConfig(config: GstatViewConfig) {
    setColumnTextFilters(config.columnTextFilters ?? {});
    setColumnValueFilters(config.columnValueFilters ?? {});
    setGlobalSearch(config.globalSearch ?? "");
    setSortState(config.sortState ?? null);
    setShowNtbdRows(Boolean(config.showNtbdRows));
    if (config.layout) {
      const normalizedLayout = normalizeColumnLayout(config.layout);
      setColumnOrder(normalizedLayout.order);
      setHiddenColumnKeys(new Set(normalizedLayout.hiddenColumnKeys));
      setFrozenColumnKeys(new Set(normalizedLayout.frozenColumnKeys));
      saveColumnLayout(normalizedLayout);
    }
  }

  function readViews(payload: { views?: GstatSavedView[] }) {
    return (payload.views ?? [])
      .filter((view) => String(view.name ?? "").startsWith(gstatViewPrefix))
      .map((view) => ({ ...view, name: view.name.slice(gstatViewPrefix.length) }));
  }

  async function loadViews(applyDefault = false) {
    try {
      const response = await fetch("/api/taskline/views");
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: GstatSavedView[] };
      if (!response.ok) {
        return;
      }
      const views = readViews(result);
      setSavedViews(views);
      if (applyDefault) {
        const preferred = views.find((view) => view.is_default);
        if (preferred) {
          applyViewConfig(preferred.config ?? {});
          setActiveViewId(preferred.id);
        }
      }
    } catch {
      // saved views are non-critical
    }
  }

  async function saveView(name: string, id?: string) {
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ config: captureViewConfig(), id: id ?? undefined, name: `${gstatViewPrefix}${trimmed}` }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: GstatSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not save the view.");
        return;
      }
      const views = readViews(result);
      setSavedViews(views);
      const saved = views.find((view) => view.name === trimmed);
      if (saved) {
        setActiveViewId(saved.id);
      }
      setViewNameDraft("");
      setMessage(id ? "View updated." : `View "${trimmed}" saved.`);
    } catch {
      setMessage("Could not save the view.");
    }
  }

  function applyView(view: GstatSavedView) {
    applyViewConfig(view.config ?? {});
    setActiveViewId(view.id);
    setIsViewsOpen(false);
    setMessage(`Showing view "${view.name}".`);
  }

  async function setDefaultView(view: GstatSavedView) {
    const makeDefault = !view.is_default;
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ action: makeDefault ? "set_default" : "clear_default", id: view.id }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: GstatSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not update the default view.");
        return;
      }
      setSavedViews(readViews(result));
      setMessage(makeDefault ? `"${view.name}" will open by default.` : "Default view cleared.");
    } catch {
      setMessage("Could not update the default view.");
    }
  }

  async function renameView(view: GstatSavedView) {
    const next = window.prompt("Rename view", view.name)?.trim();
    if (!next || next === view.name) {
      return;
    }
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ config: view.config ?? {}, id: view.id, name: `${gstatViewPrefix}${next}` }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: GstatSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not rename the view.");
        return;
      }
      setSavedViews(readViews(result));
      setMessage("View renamed.");
    } catch {
      setMessage("Could not rename the view.");
    }
  }

  async function deleteView(view: GstatSavedView) {
    if (!window.confirm(`Delete the view "${view.name}"?`)) {
      return;
    }
    try {
      const response = await fetch(`/api/taskline/views?id=${encodeURIComponent(view.id)}`, { method: "DELETE" });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: GstatSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not delete the view.");
        return;
      }
      setSavedViews(readViews(result));
      if (activeViewId === view.id) {
        setActiveViewId(null);
      }
      setMessage(`View "${view.name}" deleted.`);
    } catch {
      setMessage("Could not delete the view.");
    }
  }

  useEffect(() => {
    void loadViews(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadUserAccess();
    loadRows();
    const savedColumnLayout = getSavedColumnLayout();
    setColumnOrder(savedColumnLayout.order);
    setHiddenColumnKeys(new Set(savedColumnLayout.hiddenColumnKeys));
    setFrozenColumnKeys(new Set(savedColumnLayout.frozenColumnKeys));
    setHasLoadedColumnLayout(true);
  }, []);

  useEffect(() => {
    if (!hasLoadedColumnLayout) {
      return;
    }

    saveColumnLayout({
      frozenColumnKeys: Array.from(frozenColumnKeys),
      hiddenColumnKeys: Array.from(hiddenColumnKeys),
      order: columnOrder
    });
  }, [columnOrder, frozenColumnKeys, hasLoadedColumnLayout, hiddenColumnKeys]);

  async function loadUserAccess() {
    const user = await getCurrentUser();
    const metadata = user?.user_metadata ?? {};
    const role = String(metadata.role ?? "").trim().toLowerCase();

    setUserAccess({
      isPartner: role === "partner",
      team: readPrimaryTeam(user),
      teams: readUserTeams(user)
    });
  }

  function openAppealDeepLink(nextRows: AppealRow[]) {
    if (typeof window === "undefined" || appealDeepLinkHandledRef.current) {
      return;
    }

    const searchParams = new URLSearchParams(window.location.search);
    const appealId = searchParams.get("appeal")?.trim();

    if (!appealId) {
      return;
    }

    appealDeepLinkHandledRef.current = true;
    const rowIndex = nextRows.findIndex((row) => row.id === appealId);
    const row = rowIndex >= 0 ? nextRows[rowIndex] : null;
    const requestedTaskCode = searchParams.get("taskCode")?.trim();

    if (!row) {
      setMessage(`The linked GSTAT appeal is unavailable or outside your access.`);
      return;
    }

    const taskCode = requestedTaskCode || String(row.data.Sno ?? row.row_number ?? "").trim();
    setIsEditorReadOnly(true);
    setEditor({
      draft: { ...row.data },
      row,
      rowIndex
    });
    setMessage(`Opened GSTAT details for Task Code ${taskCode}.`);
  }

  async function loadRows() {
    setStickyRowIds((current) => (current.size ? new Set<string>() : current));
    const cached = !dataHydratedRef.current ? getCached<AppealRow[]>("gstat") : undefined;
    dataHydratedRef.current = true;

    if (cached) {
      setRows(cached);
      setSelectedRowKeys(new Set());
      setIsLoading(false);
    } else {
      setIsLoading(true);
    }

    const response = await fetch("/api/gstat");
    const result = (await response.json()) as { error?: string; rows?: AppealRow[] };

    if (!response.ok) {
      setMessage(result.error ?? "Could not load GSTAT data.");
      setIsLoading(false);
      return;
    }

    const nextRows = result.rows?.length ? normalizeRows(result.rows) : initialRows;
    setCached("gstat", nextRows);
    setRows(nextRows);
    setSelectedRowKeys(new Set());
    openAppealDeepLink(nextRows);
    setIsLoading(false);
  }

  function exportExcel(scope: "all" | "current") {
    const exportRows =
      scope === "current"
        ? filteredRows.map(({ originalIndex, row }) => ({ displayIndex: originalIndex + 1, row }))
        : rows.map((row, index) => ({ displayIndex: index + 1, row }));
    const exportDuplicateDrc07Numbers = findDuplicateValues(
      exportRows.map(({ row }) => row),
      "DRC 07 No"
    );
    const exportDuplicateOiaNumbers = findDuplicateValues(
      exportRows.map(({ row }) => row),
      "OIA No"
    );
    const headerRowOne = [
      importActionColumn,
      ...baseColumns.map((column) => column.label),
      ...groupedColumns.flatMap((group) => [group.label, "", ""]),
      ...billingColumns.map((column) => column.label)
    ];
    const headerRowTwo = [
      "",
      ...baseColumns.map(() => ""),
      ...groupedColumns.flatMap((group) => group.columns),
      ...billingColumns.map(() => "")
    ];
    const dataRows = exportRows.map(({ displayIndex, row }) =>
      [
        "Update",
        ...columns.map((column) =>
          column.key === "Sno"
            ? row.row_number || row.data.Sno || displayIndex
            : dateFields.has(column.key)
              ? formatDateForDisplay(row.data[column.key])
              : row.data[column.key] ?? ""
        )
      ]
    );
    const worksheet = XLSX.utils.aoa_to_sheet([headerRowOne, headerRowTwo, ...dataRows]);

    worksheet["!merges"] = [
      { e: { c: 0, r: 1 }, s: { c: 0, r: 0 } },
      ...baseColumns.map((_, index) => ({ e: { c: index + 1, r: 1 }, s: { c: index + 1, r: 0 } })),
      ...groupedColumns.map((_, index) => {
        const start = 1 + baseColumns.length + index * 3;
        return { e: { c: start + 2, r: 0 }, s: { c: start, r: 0 } };
      }),
      ...billingColumns.map((_, index) => {
        const start = 1 + baseColumns.length + demandColumns.length + index;
        return { e: { c: start, r: 1 }, s: { c: start, r: 0 } };
      })
    ];
    worksheet["!cols"] = [{ wch: 16 }, ...columns.map((column) => ({ wch: Math.max(14, column.label.length + 3) }))];
    worksheet["!autofilter"] = { ref: XLSX.utils.encode_range({ e: { c: columns.length, r: 1 }, s: { c: 0, r: 1 } }) };
    worksheet["!freeze"] = { xSplit: 1, ySplit: 2 };
    addImportActionDropdown(worksheet, Math.max(exportRows.length + 100, 500));

    styleGstatWorksheet(worksheet, exportRows, exportDuplicateDrc07Numbers, exportDuplicateOiaNumbers);

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "GSTAT");
    XLSX.writeFile(
      workbook,
      scope === "current" ? "workline-gstat-current-view.xlsx" : "workline-gstat-full-table.xlsx"
    );
  }

  async function importExcel(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];

    if (!file) {
      return;
    }

    setMessage(`Importing ${file.name}...`);

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer);
      const worksheet = workbook.Sheets[workbook.SheetNames[0]];

      if (!worksheet) {
        setMessage(`No worksheet found in ${file.name}.`);
        return;
      }

      const rawRows = XLSX.utils.sheet_to_json<Array<string | number>>(worksheet, {
        blankrows: false,
        defval: "",
        header: 1
      });
      const headerIndex = findHeaderRow(rawRows);
      const headerRow = rawRows[headerIndex]?.map((value) => String(value).trim()) ?? [];
      const secondHeaderRow = rawRows[headerIndex + 1]?.map((value) => String(value).trim()) ?? [];

      if (normalizeHeader(headerRow[0] ?? "") !== normalizeHeader(importActionColumn)) {
        setMessage(`Column A must be "${importActionColumn}" in ${file.name}.`);
        return;
      }

      const headerMap = createGstatImportHeaderMap(headerRow, secondHeaderRow);
      const importedColumnKeys = new Set(
        columns
          .filter((column) => getColumnImportSourceIndex(headerMap, column) !== undefined)
          .map((column) => column.key)
      );
      // A file exported before the demand columns were dropped carries a second
      // header row of IGST / CGST / SGST under the group names. It must still be
      // recognised, or its sub-headings are read as the first row of data.
      const secondRow = rawRows[headerIndex + 1] ?? [];
      const subHeadingCount = secondRow.filter((value) =>
        ["igst", "cgst", "sgst"].includes(String(value ?? "").trim().toLowerCase())
      ).length;
      const hasSecondHeaderRow =
        subHeadingCount >= 3 ||
        demandColumns.some((column) => headerMap.get(normalizeHeader(column.key)) !== undefined);
      const dataStartIndex = headerIndex + (hasSecondHeaderRow ? 2 : 1);
      const importedRows = rawRows
        .slice(dataStartIndex)
        .filter((rawRow) => rawRow.some((value) => String(value).trim()))
        .map((rawRow, rowIndex): AppealRow => {
          const data = columns.reduce<RowData>((row, column) => {
            const sourceIndex = getColumnImportSourceIndex(headerMap, column);
            const value = sourceIndex === undefined ? "" : rawRow[sourceIndex];
            row[column.key] =
              column.key === "Sno"
                ? value || rowIndex + 1
                : dateFields.has(column.key)
                  ? normalizeDateValue(value)
                  : value ?? "";
            return row;
          }, {});
          const importedRowNumber = Number(data.Sno);

          return {
            data,
            import_action: normalizeImportAction(rawRow[0]),
            row_number:
              Number.isFinite(importedRowNumber) && importedRowNumber > 0
                ? importedRowNumber
                : rowIndex + 1
          };
        });
      let unchanged = 0;
      const nextRows = importedRows.flatMap<AppealRow>((row) => {
        const importAction = normalizeImportAction(row.import_action);

        if (importAction === "Add") {
          return [row];
        }

        const existing = findMatchingGstatImportRow(rows, row);

        if (!existing) {
          // No row matches this Task Code (for example after the register was
          // cleared), so import it as a new row instead of letting the server
          // skip it.
          return importAction === "Delete" ? [] : [{ ...row, import_action: "Add" }];
        }

        const targetRow = {
          ...row,
          id: existing.id,
          row_number: existing.row_number ?? row.row_number
        };

        if (importAction === "Delete") {
          return [targetRow];
        }

        const changedData = getChangedGstatImportData(existing.data, row.data, importedColumnKeys);

        if (!Object.keys(changedData).length) {
          unchanged += 1;
          return [];
        }

        return [
          {
            ...targetRow,
            data: {
              Sno: targetRow.row_number ?? existing.data.Sno ?? row.data.Sno,
              ...changedData
            }
          }
        ];
      });

      if (!importedRows.length) {
        setMessage("No GSTAT rows found in the selected Excel file.");
        return;
      }

      if (!nextRows.length) {
        setMessage(
          `No changes found in ${file.name}. ${unchanged} unchanged row${unchanged === 1 ? " was" : "s were"} skipped.`
        );
        return;
      }

      if (!canEditRegisterRef.current) {
        setMessage(viewOnlyRegisterMessage);
        return;
      }

      setMessage(`Importing ${nextRows.length} changed GSTAT row${nextRows.length === 1 ? "" : "s"}...`);

      const response = await fetch("/api/gstat", {
        body: JSON.stringify({ action: "import", rows: nextRows }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json()) as {
        error?: string;
        rows?: AppealRow[];
        summary?: { added?: number; deleted?: number; skipped?: number; unchanged?: number; updated?: number };
      };

      if (!response.ok) {
        setMessage(
          `Could not import ${nextRows.length} row${nextRows.length === 1 ? "" : "s"}: ${result.error ?? "database save failed"}`
        );
        return;
      }

      const refreshedRows = result.rows
        ? result.rows.length
          ? normalizeRows(result.rows)
          : initialRows
        : rows;
      const summary = result.summary ?? {};
      const unchangedTotal = unchanged + (summary.unchanged ?? 0);
      setCached("gstat", refreshedRows);
      setRows(refreshedRows);
      setSelectedRowKeys(new Set());
      setMessage(
        `Imported ${file.name}: ${summary.added ?? 0} added, ${summary.updated ?? 0} updated, ${summary.deleted ?? 0} deleted; ${unchangedTotal} unchanged and ${summary.skipped ?? 0} unmatched skipped.`
      );
    } catch (error) {
      console.error("GSTAT import error:", error);
      setMessage(error instanceof Error ? error.message : "Could not read the selected Excel file.");
    } finally {
      event.target.value = "";
    }
  }

  async function deleteRow(rowIndex: number) {
    const rowLabel = rows[rowIndex]?.data.Sno || rowIndex + 1;

    if (!window.confirm(`Delete row ${rowLabel}?`)) {
      return;
    }

    const deletedRow = rows[rowIndex];
    const nextRows = renumberRows(
      rows.length > 1 ? rows.filter((_, index) => index !== rowIndex) : [createEmptyRow(1)]
    );

    setRows(nextRows);
    setSelectedRowKeys((currentKeys) => {
      const nextKeys = new Set(currentKeys);
      nextKeys.delete(getRowSelectionKey(rows[rowIndex], rowIndex));
      return nextKeys;
    });
    const ok = await saveRowOperation("row_delete", rowIndex, `Deleted row ${rowLabel}. Audit log updated.`);
    if (ok && deletedRow) {
      const addRow = { data: { ...deletedRow.data }, import_action: "Add", row_number: deletedRow.row_number };
      pushUndo({
        label: `delete of GSTAT row ${String(deletedRow.data["Entity Name"] || deletedRow.data.Sno || rowLabel)}`,
        run: async () => {
          await fetch("/api/gstat", {
            body: JSON.stringify({ action: "import", rows: [addRow] }),
            headers: { "Content-Type": "application/json" },
            method: "POST"
          });
          await loadRows();
        }
      });
    }
  }

  async function openBillingDraft(rowIndex: number, row: AppealRow) {
    if (!row.id) {
      setMessage("Save this GSTAT row before creating a bill.");
      return;
    }

    const gstin = String(row.data["GSTAT Login ID"] || "").trim();
    const apl04No = String(row.data["APL 04 No"] || row.data["APL04"] || "").trim();
    const description = `Professional Fees for GSTAT matter bearing reference no. ${apl04No || "-"}`;

    setBillingMessage("");
    setBillingDraft({
      client: "",
      gstin,
      gstat_appeal_id: row.id,
      include_ope_in_fees: "No",
      matter_description: description,
      ope: "",
      ope_remarks: "",
      place_of_supply: stateFromGstin(gstin),
      professional_fee: String(row.data["Billing amount"] || ""),
      registration_type: "",
      remarks: "",
      rowIndex,
      rowLabel: String(row.row_number || row.data.Sno || rowIndex + 1),
      voucher_type: "Proforma Invoice"
    });

    if (!gstin) {
      return;
    }

    const matchedClient = await findClientByGstin(gstin);

    if (matchedClient) {
      setBillingDraft((currentDraft) =>
        currentDraft && currentDraft.gstat_appeal_id === row.id
          ? {
              ...currentDraft,
              client: getClientName(matchedClient) || currentDraft.client,
              registration_type: getRegistrationType(matchedClient) || currentDraft.registration_type
            }
          : currentDraft
      );
    }
  }

  async function saveBillingDraft({ openBilling }: { openBilling: boolean }) {
    if (!billingDraft || isSavingBilling) {
      return;
    }

    setIsSavingBilling(true);
    setBillingMessage("Creating billing record...");
    setMessage(`Creating billing record for row ${billingDraft.rowLabel}...`);

    try {
      const response = await fetch("/api/billing", {
        body: JSON.stringify({
          record: {
            amount: billingDraft.professional_fee,
            billing_status: "Draft",
            cgst: 0,
            client: billingDraft.client,
            description: billingDraft.matter_description,
            gstin: billingDraft.gstin,
            gstat_appeal_id: billingDraft.gstat_appeal_id,
            igst: 0,
            include_ope_in_fees: billingDraft.include_ope_in_fees,
            ope: billingDraft.ope,
            ope_remarks: billingDraft.ope_remarks,
            place_of_supply: billingDraft.place_of_supply,
            registration_type: billingDraft.registration_type,
            remarks: billingDraft.remarks,
            sgst: 0,
            source_module: "gstat",
            voucher_type: billingDraft.voucher_type
          }
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; record?: { id?: string } };

      if (!response.ok || !result.record?.id) {
        const errorMessage = result.error ?? "Could not create billing record.";
        setBillingMessage(errorMessage);
        setMessage(errorMessage);
        setIsSavingBilling(false);
        return;
      }

      setRows((currentRows) =>
        currentRows.map((currentRow, index) =>
          index === billingDraft.rowIndex
            ? {
                ...currentRow,
                data: { ...currentRow.data, "Bill raised": "Yes" }
              }
            : currentRow
        )
      );
      setBillingMessage(openBilling ? "Billing record created. Opening Billing..." : "Billing record created.");
      setBillingDraft(null);
      setIsSavingBilling(false);

      if (openBilling) {
        window.location.assign("/billing");
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Could not create billing record.";
      setBillingMessage(errorMessage);
      setMessage(errorMessage);
      setIsSavingBilling(false);
    }
  }

  async function findClientByGstin(gstin: string) {
    const normalizedGstin = normalizeGstin(gstin);

    if (!normalizedGstin) {
      return null;
    }

    try {
      const response = await fetch("/api/client-records/managed", { cache: "no-store" });
      const result = (await response.json().catch(() => ({}))) as { rows?: ClientRegisterRow[] };

      if (!response.ok || !Array.isArray(result.rows)) {
        return null;
      }

      return result.rows.find((row) => normalizeGstin(row["GSTIN/UIN"]) === normalizedGstin) ?? null;
    } catch (error) {
      console.error("Client lookup for billing failed:", error);
      return null;
    }
  }

  async function deleteSelectedRows() {
    if (!selectedRowIndexes.length) {
      return;
    }

    if (selectedRowIndexes.length > maxBulkDeleteRows) {
      setMessage(`You can delete at most ${maxBulkDeleteRows} GSTAT rows at once. Select fewer rows and try again.`);
      return;
    }

    if (
      !window.confirm(
        `Delete ${selectedRowIndexes.length} selected row${selectedRowIndexes.length === 1 ? "" : "s"}?`
      )
    ) {
      return;
    }

    const selectedIndexes = new Set(selectedRowIndexes);
    const deletedRows = rows.filter((_, index) => selectedIndexes.has(index));
    const nextRows = renumberRows(
      rows.length > selectedIndexes.size
        ? rows.filter((_, index) => !selectedIndexes.has(index))
        : [createEmptyRow(1)]
    );

    setRows(nextRows);
    setSelectedRowKeys(new Set());
    const ok = await saveBulkDeleteOperation(selectedRowIndexes, selectedRowIndexes.length);
    if (ok && deletedRows.length) {
      const addRows = deletedRows.map((deletedRow) => ({
        data: { ...deletedRow.data },
        import_action: "Add",
        row_number: deletedRow.row_number
      }));
      pushUndo({
        label: `delete of ${addRows.length} GSTAT row${addRows.length === 1 ? "" : "s"}`,
        run: async () => {
          await fetch("/api/gstat", {
            body: JSON.stringify({ action: "import", rows: addRows }),
            headers: { "Content-Type": "application/json" },
            method: "POST"
          });
          await loadRows();
        }
      });
    }
  }

  async function saveRowOperation(action: "row_delete", rowIndex: number, successMessage: string) {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return false;
    }
    setMessage("Deleting row...");

    const response = await fetch("/api/gstat", {
      body: JSON.stringify({ action, rowIndex }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    const result = (await response.json()) as { error?: string; rows?: AppealRow[] };

    if (!response.ok) {
      setMessage(result.error ?? "Could not save GSTAT rows.");
      await loadRows();
      return false;
    }

    const savedRows = result.rows?.length ? normalizeRows(result.rows) : rows;
    setRows(savedRows);
    setSelectedRowKeys(new Set());
    setMessage(successMessage);
    return true;
  }

  async function saveBulkDeleteOperation(rowIndexes: number[], deletedCount: number) {
    if (deletedCount > maxBulkDeleteRows) {
      setMessage(`You can delete at most ${maxBulkDeleteRows} GSTAT rows at once.`);
      await loadRows();
      return false;
    }

    setMessage(`Deleting ${deletedCount} selected row${deletedCount === 1 ? "" : "s"}...`);

    const response = await fetch("/api/gstat", {
      body: JSON.stringify({ action: "bulk_delete", rowIndexes }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    const result = (await response.json()) as { error?: string; rows?: AppealRow[] };

    if (!response.ok) {
      setMessage(result.error ?? "Could not delete selected GSTAT rows.");
      await loadRows();
      return false;
    }

    const savedRows = result.rows?.length ? normalizeRows(result.rows) : rows;
    setRows(savedRows);
    setSelectedRowKeys(new Set());
    setMessage(`Deleted ${deletedCount} selected row${deletedCount === 1 ? "" : "s"}. Audit log updated.`);
    return true;
  }

  function openNewEditor() {
    const row = createEmptyRow(rows.length + 1);
    const draft = applyPersonHandlingForAccess(row.data, userAccess);

    setIsEditorReadOnly(false);
    setEditor({
      draft,
      isNew: true,
      row: { ...row, data: draft },
      rowIndex: rows.length
    });
  }

  function openEditor(rowIndex: number, row = rows[rowIndex]) {
    if (!canEditRegisterRef.current) {
      setIsViewOnlyDialogOpen(true);
      return;
    }

    if (!row) {
      return;
    }

    setIsEditorReadOnly(false);
    setEditor({
      draft: applyPersonHandlingForAccess(row.data, userAccess),
      row,
      rowIndex
    });
  }

  function updateDraft(field: string, value: string) {
    if (isPersonHandlingLocked(userAccess) && field === "Person handling") {
      return;
    }

    setEditor((currentEditor) =>
      currentEditor
        ? {
            ...currentEditor,
            draft: { ...currentEditor.draft, [field]: dateFields.has(field) ? normalizeDateValue(value) : value }
          }
        : currentEditor
    );
  }

  function updateBillingDraft(field: keyof BillingDraft, value: string) {
    setBillingDraft((currentDraft) =>
      currentDraft
        ? {
            ...currentDraft,
            [field]: value
          }
        : currentDraft
    );
  }

  async function updateBillingGstin(value: string) {
    setBillingDraft((currentDraft) =>
      currentDraft
        ? {
            ...currentDraft,
            gstin: value,
            place_of_supply: stateFromGstin(value)
          }
        : currentDraft
    );
    const matchedClient = await findClientByGstin(value);

    if (matchedClient) {
      setBillingDraft((currentDraft) =>
        currentDraft
          ? {
              ...currentDraft,
              client: getClientName(matchedClient) || currentDraft.client,
              registration_type: getRegistrationType(matchedClient) || currentDraft.registration_type
            }
          : currentDraft
      );
    }
  }

  function openInlineEditor(rowIndex: number, column: Column, value: string | number | undefined) {
    if (!canInlineEdit(column.key, userAccess)) {
      return;
    }

    inlineSaveCancelledRef.current = false;
    setInlineEditor({
      columnKey: column.key,
      rowIndex,
      value: dateFields.has(column.key) ? normalizeDateValue(value) : String(value ?? "")
    });
  }

  function cancelInlineEditor() {
    inlineSaveCancelledRef.current = true;
    setInlineEditor(null);
  }

  function saveInlineEditor(valueOverride?: string) {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }

    if (inlineSaveCancelledRef.current) {
      inlineSaveCancelledRef.current = false;
      return;
    }

    if (!inlineEditor) {
      return;
    }

    const row = rows[inlineEditor.rowIndex];

    if (!row) {
      setInlineEditor(null);
      return;
    }

    const editorValue = valueOverride ?? inlineEditor.value;
    const nextValue = dateFields.has(inlineEditor.columnKey)
      ? normalizeDateValue(editorValue)
      : editorValue;
    const currentValue = dateFields.has(inlineEditor.columnKey)
      ? normalizeDateValue(row.data[inlineEditor.columnKey])
      : String(row.data[inlineEditor.columnKey] ?? "");

    if (String(nextValue) === String(currentValue)) {
      setInlineEditor(null);
      return;
    }

    const { columnKey, rowIndex } = inlineEditor;
    const nextData = applyPersonHandlingForAccess(
      {
        ...row.data,
        [columnKey]: nextValue,
        Sno: row.row_number || rowIndex + 1
      },
      userAccess
    );
    const optimisticRow = normalizeRow({ ...row, data: nextData }, rowIndex);

    // The cell shows its new value instantly; the save runs in the
    // background. The old version silently DROPPED any edit made while a
    // save was still in flight - the queue below keeps every edit.
    setInlineEditor(null);
    startRowsTransition(() => {
      setRows((currentRows) =>
        currentRows.map((currentRow, index) => (index === rowIndex ? optimisticRow : currentRow))
      );
    });

    if (row.id) {
      // Keep this row on screen while it is being edited, even if its new value
      // no longer matches an active filter.
      const stickyId = String(row.id);
      setStickyRowIds((current) => (current.has(stickyId) ? current : new Set(current).add(stickyId)));
      queueCellSave(String(row.id), columnKey, nextValue);
      const priorRow = { ...row, data: { ...row.data } };
      const priorId = String(row.id);
      pushUndo({
        label: `edit to GSTAT row ${String(row.data["Entity Name"] || row.data.Sno || rowIndex + 1)}`,
        run: async () => {
          await fetch("/api/gstat", {
            body: JSON.stringify({ id: priorId, row: priorRow, rowData: priorRow.data }),
            headers: { "Content-Type": "application/json" },
            method: "PATCH"
          });
          await loadRows();
        }
      });
    } else {
      void saveNewRowInline(row, nextData, columnKey, rowIndex);
    }
  }

  // A row that has not reached the server yet (no id) is created directly,
  // exactly as the old inline save did.
  async function saveNewRowInline(
    row: AppealRow,
    nextData: Record<string, string | number>,
    columnKey: string,
    rowIndex: number
  ) {
    try {
      const response = await fetch("/api/gstat", {
        body: JSON.stringify({ id: row.id, row, rowData: nextData }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH"
      });
      const result = (await response.json()) as { error?: string; row?: AppealRow };

      if (!response.ok || !result.row) {
        throw new Error(result.error ?? "Could not save GSTAT cell.");
      }

      if (result.row.id) {
        lastSavedRowRef.current.set(String(result.row.id), result.row);
      }

      startRowsTransition(() => {
        setRows((currentRows) =>
          currentRows.map((currentRow, index) => (index === rowIndex ? normalizeRow(result.row!, rowIndex) : currentRow))
        );
      });
      setMessage(`Saved ${columnKey} for row ${rowIndex + 1}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save GSTAT cell.");
      await loadRows();
    }
  }

  // Cell saves are chained per row in the background: each save is rebuilt
  // on top of the last server response plus any edits still pending, so
  // quick consecutive edits never wait, never clash and are never lost.
  function queueCellSave(rowId: string, columnKey: string, nextValue: string | number) {
    const pending = pendingCellEditsRef.current.get(rowId) ?? new Map<string, string | number>();
    pending.set(columnKey, nextValue);
    pendingCellEditsRef.current.set(rowId, pending);

    const previous = pendingRowSavesRef.current.get(rowId) ?? Promise.resolve();
    const run = previous
      .then(async () => {
        const edits = pendingCellEditsRef.current.get(rowId);

        // An earlier chained save may already have carried this edit along.
        if (!edits?.has(columnKey)) {
          return;
        }

        const baseRow =
          lastSavedRowRef.current.get(rowId) ??
          latestRowsRef.current.find((item) => String(item.id ?? "") === rowId);

        if (!baseRow) {
          return;
        }

        const applied = new Map(edits);
        const payloadData = applyPersonHandlingForAccess(
          {
            ...baseRow.data,
            ...Object.fromEntries(applied),
            Sno: baseRow.row_number || 1
          },
          userAccess
        );
        const response = await fetch("/api/gstat", {
          body: JSON.stringify({ id: rowId, row: baseRow, rowData: payloadData }),
          headers: { "Content-Type": "application/json" },
          method: "PATCH"
        });
        const result = (await response.json()) as { error?: string; row?: AppealRow };

        if (!response.ok || !result.row) {
          throw new Error(result.error ?? "Could not save GSTAT cell.");
        }

        lastSavedRowRef.current.set(rowId, result.row);

        for (const [editKey, editValue] of applied) {
          if (edits.get(editKey) === editValue) {
            edits.delete(editKey);
          }
        }

        // Re-apply edits made while this save was in flight, so the server
        // response never wipes a newer value off the screen.
        startRowsTransition(() => {
          setRows((currentRows) =>
            currentRows.map((currentRow, index) => {
              if (String(currentRow.id ?? "") !== rowId) {
                return currentRow;
              }
              const merged = edits.size
                ? { ...result.row!, data: { ...result.row!.data, ...Object.fromEntries(edits) } }
                : result.row!;
              return normalizeRow(merged, index);
            })
          );
        });
        setMessage(`Saved ${columnKey}.`);
      })
      .catch(async (error) => {
        pendingCellEditsRef.current.delete(rowId);
        lastSavedRowRef.current.delete(rowId);
        setMessage(error instanceof Error ? error.message : "Could not save GSTAT cell.");
        await loadRows();
      });

    pendingRowSavesRef.current.set(rowId, run);
  }

  async function saveEditor() {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }

    if (!editor || isSavingEditor) {
      return;
    }

    const rowIndex = editor.rowIndex;
    const row = editor.isNew ? editor.row : rows[rowIndex];
    const draft = applyPersonHandlingForAccess(
      { ...editor.draft, Sno: row.row_number || rowIndex + 1 },
      userAccess
    );

    if (!row) {
      return;
    }

    const wasNew = Boolean(editor.isNew);
    const priorRow = { ...row, data: { ...row.data } };

    const optimisticRow = normalizeRow(
      {
        ...row,
        data: draft
      },
      rowIndex
    );

    setIsSavingEditor(true);
    setEditor(null);
    setMessage(`Saved row ${rowIndex + 1}.`);
    startRowsTransition(() => {
      setRows((currentRows) => {
        if (editor.isNew) {
          return normalizeRows([...currentRows, optimisticRow]);
        }

        return currentRows.map((currentRow, index) => (index === rowIndex ? optimisticRow : currentRow));
      });
    });

    const response = await fetch("/api/gstat", {
      body: JSON.stringify({
        id: row.id,
        row,
        rowData: draft
      }),
      headers: { "Content-Type": "application/json" },
      method: "PATCH"
    });
    const result = (await response.json()) as { error?: string; row?: AppealRow };

    if (!response.ok || !result.row) {
      setMessage(result.error ?? "Could not save GSTAT row.");
      setIsSavingEditor(false);
      await loadRows();
      return;
    }

    if (result.row.id) {
      lastSavedRowRef.current.set(String(result.row.id), result.row);
    }

    startRowsTransition(() => {
      setRows((currentRows) =>
        currentRows.map((currentRow, index) =>
          index === rowIndex ? normalizeRow(result.row!, rowIndex) : currentRow
        )
      );
    });
    setIsSavingEditor(false);
    setMessage(`Saved row ${rowIndex + 1}. Audit log updated.`);

    if (wasNew) {
      const newId = result.row.id ? String(result.row.id) : "";
      if (newId) {
        pushUndo({
          label: `new GSTAT row ${String(result.row.data?.["Entity Name"] || result.row.data?.Sno || "")}`.trim(),
          run: async () => {
            const listResponse = await fetch("/api/gstat", { cache: "no-store" });
            const listResult = (await listResponse.json()) as { rows?: AppealRow[] };
            const index = (listResult.rows ?? []).findIndex((item) => String(item.id ?? "") === newId);
            if (index >= 0) {
              await fetch("/api/gstat", {
                body: JSON.stringify({ action: "row_delete", rowIndex: index }),
                headers: { "Content-Type": "application/json" },
                method: "POST"
              });
            }
            await loadRows();
          }
        });
      }
    } else if (priorRow.id) {
      const priorId = String(priorRow.id);
      pushUndo({
        label: `edit to GSTAT row ${String(priorRow.data["Entity Name"] || priorRow.data.Sno || rowIndex + 1)}`,
        run: async () => {
          await fetch("/api/gstat", {
            body: JSON.stringify({ id: priorId, row: priorRow, rowData: priorRow.data }),
            headers: { "Content-Type": "application/json" },
            method: "PATCH"
          });
          await loadRows();
        }
      });
    }
  }

  return (
    <main
      className={`overflow-hidden bg-[#f4f6fa] text-slate-950 ${
        isEmbedded
          ? "fixed inset-0 z-[200] min-h-0 px-2 py-2"
          : `min-h-screen ${isMaximized ? "px-2 py-2" : "px-2 py-3 sm:px-3 lg:px-4"}`
      }`}
    >
      <div className="pointer-events-none fixed inset-0 -z-10">
        <div className="absolute inset-0 " />
        <div className="absolute inset-0  bg-[size:48px_48px]" />
      </div>

      <section className="mx-auto w-full max-w-none">
        <section className="workline-frame rounded-[20px] p-1.5 md:p-2">
          <div className="mb-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <Link
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-950/10 bg-white px-3 text-xs font-black uppercase text-slate-700 shadow-sm transition hover:bg-slate-50"
                  href={isMaximized ? "/gstat" : "/"}
                >
                  <ArrowLeft className="size-3.5" />
                  {isMaximized ? "Back" : "Workspace"}
                </Link>
                <h2 className="text-xl font-black text-slate-950">
                  {isMaximized ? "GSTAT Register" : "GSTAT"}
                </h2>
                {!isMaximized ? (
                  <span className="text-xs font-bold text-slate-500">
                    Tribunal appeals register · {hasActiveFilters ? `${filteredUniqueAppeals} / ${uniqueAppeals}` : uniqueAppeals} unique appeals
                  </span>
                ) : null}
              </div>
              {message ? <p className="mt-1 text-sm font-bold text-emerald-700">{message}</p> : null}
              {isLoading ? <p className="mt-1 text-sm font-bold text-slate-500"><LoadingIndicator label="Loading saved GSTAT data..." /></p> : null}
              {hasActiveFilters && (
                <p className="mt-1 text-sm font-semibold text-slate-600">
                  Showing <span className="font-black text-navy-700">{filteredRows.length}</span> rows 
                  ({filteredUniqueAppeals} unique appeals) of <span className="font-black text-slate-700">{rows.length}</span> total
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {isMaximized && (
                <div className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-slate-950/10 bg-white px-3 text-xs font-black uppercase text-slate-800 shadow-sm">
                  <FileSpreadsheet className="size-4" />
                  Unique Appeals: {hasActiveFilters ? `${filteredUniqueAppeals} / ${uniqueAppeals}` : String(uniqueAppeals)}
                </div>
              )}
              <input
                accept=".xlsx,.xls,.csv"
                className="hidden"
                onChange={importExcel}
                ref={fileInputRef}
                type="file"
              />
              <div className="relative">
                <button
                  className={`inline-flex h-10 items-center justify-center gap-2 rounded-xl border bg-white px-3 text-xs font-black uppercase shadow-sm transition hover:-translate-y-0.5 hover:bg-slate-50 hover:shadow-md ${activeViewId ? "border-navy-300 text-navy-800" : "border-slate-950/10 text-slate-800"}`}
                  onClick={() => setIsViewsOpen((current) => !current)}
                  type="button"
                >
                  <Bookmark className="size-4" />
                  {savedViews.find((view) => view.id === activeViewId)?.name ?? "My Views"}
                  <ChevronDown className="size-3.5" />
                </button>
                {isViewsOpen ? (
                  <>
                    <div className="fixed inset-0 z-[70]" onClick={() => setIsViewsOpen(false)} />
                    <div className="absolute right-0 top-12 z-[75] w-72 rounded-xl border border-slate-200 bg-white p-2 text-left shadow-xl">
                      <p className="px-2 pb-1 text-[10px] font-black uppercase tracking-wide text-slate-400">Saved views</p>
                      <div className="max-h-56 overflow-y-auto">
                        {savedViews.length ? (
                          savedViews.map((view) => (
                            <div
                              className={`group flex items-center gap-1 rounded-md px-1 ${activeViewId === view.id ? "bg-navy-50" : "hover:bg-slate-50"}`}
                              key={view.id}
                            >
                              <button
                                className={`flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1.5 text-left text-xs font-bold normal-case ${activeViewId === view.id ? "text-navy-800" : "text-slate-700"}`}
                                onClick={() => applyView(view)}
                                type="button"
                              >
                                {activeViewId === view.id ? <Check className="size-3.5 shrink-0" /> : <span className="size-3.5 shrink-0" />}
                                <span className="truncate">{view.name}</span>
                              </button>
                              <button
                                className={`shrink-0 rounded p-1 ${view.is_default ? "text-amber-500" : "text-slate-300 hover:text-amber-500"}`}
                                onClick={() => void setDefaultView(view)}
                                title={view.is_default ? "Default view (opens on load) — click to unset" : "Set as default view"}
                                type="button"
                              >
                                <Star className={`size-3 ${view.is_default ? "fill-amber-500" : ""}`} />
                              </button>
                              <button className="shrink-0 rounded p-1 text-slate-400 hover:text-navy-700" onClick={() => void renameView(view)} title="Rename view" type="button">
                                <Pencil className="size-3" />
                              </button>
                              <button className="shrink-0 rounded p-1 text-slate-400 hover:text-rose-600" onClick={() => void deleteView(view)} title="Delete view" type="button">
                                <Trash2 className="size-3" />
                              </button>
                            </div>
                          ))
                        ) : (
                          <p className="px-2 py-2 text-xs font-semibold normal-case text-slate-400">No saved views yet.</p>
                        )}
                      </div>
                      {activeViewId ? (
                        <button
                          className="mt-1 flex w-full items-center justify-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-xs font-bold normal-case text-slate-600 hover:bg-slate-50"
                          onClick={() => {
                            const active = savedViews.find((view) => view.id === activeViewId);
                            if (active) {
                              void saveView(active.name, active.id);
                            }
                          }}
                          type="button"
                        >
                          Update this view with current filters
                        </button>
                      ) : null}
                      <div className="mt-2 space-y-2 border-t border-slate-100 pt-2">
                        <p className="px-1 text-[10px] font-black uppercase tracking-wide text-slate-400">Save current as new view</p>
                        <div className="flex gap-1.5">
                          <input
                            className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 px-2 text-xs font-semibold normal-case outline-none focus:border-navy-400"
                            onChange={(event) => setViewNameDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && viewNameDraft.trim()) {
                                void saveView(viewNameDraft);
                              }
                            }}
                            placeholder="View name"
                            value={viewNameDraft}
                          />
                          <button
                            className="inline-flex h-8 items-center gap-1 rounded-md bg-navy-700 px-2.5 text-xs font-bold normal-case text-white transition hover:bg-navy-800 disabled:opacity-40"
                            disabled={!viewNameDraft.trim()}
                            onClick={() => void saveView(viewNameDraft)}
                            type="button"
                          >
                            <Plus className="size-3.5" /> Save
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>

              <div className="relative">
                <button
                  aria-label="Actions menu"
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-navy-800 hover:shadow-md"
                  onClick={() => setIsActionsMenuOpen((current) => !current)}
                  type="button"
                >
                  <Menu className="size-4" />
                  Actions
                </button>
                {isActionsMenuOpen ? (
                  <>
                    <div className="fixed inset-0 z-30" onClick={() => setIsActionsMenuOpen(false)} />
                    <div className="absolute right-0 top-12 z-40 w-64 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 shadow-2xl">
                      <GstatMenuItem icon={Upload} label="Import Excel" onClick={() => { setIsActionsMenuOpen(false); fileInputRef.current?.click(); }} />
                      <GstatMenuItem icon={Settings2} label="Column Options" onClick={() => { setIsActionsMenuOpen(false); setIsColumnOptionsOpen(true); }} />
                      {!isMaximized ? (
                        <GstatMenuItem icon={History} label="Audit Trail" onClick={() => { setIsActionsMenuOpen(false); window.open("/gstat/audit", "_blank", "noopener,noreferrer"); }} />
                      ) : null}
                      <GstatMenuItem
                        disabled={!selectedPoaRow}
                        icon={FileText}
                        label="Generate POA"
                        onClick={() => { setIsActionsMenuOpen(false); if (selectedPoaRow) downloadGstatPoa(selectedPoaRow.data); }}
                      />
                      <GstatMenuItem icon={ExternalLink} label="Use GPT for drafting POA" onClick={() => { setIsActionsMenuOpen(false); window.open(poaGptUrl, "_blank", "noopener,noreferrer"); }} />
                      <GstatMenuItem checked={showNtbdRows} icon={Filter} label="Show NTBD rows" onClick={() => setShowNtbdRows((current) => !current)} />
                      {!isMaximized ? (
                        <GstatMenuItem icon={Expand} label="Maximise View" onClick={() => { setIsActionsMenuOpen(false); window.open("/gstat/max", "_blank", "noopener,noreferrer"); }} />
                      ) : null}
                      <div className="my-1 border-t border-slate-100" />
                      <GstatMenuItem icon={Download} label="Export full table" onClick={() => { setIsActionsMenuOpen(false); exportExcel("all"); }} />
                      <GstatMenuItem disabled={!filteredRows.length} icon={Filter} label="Export current view" onClick={() => { setIsActionsMenuOpen(false); exportExcel("current"); }} />
                    </div>
                  </>
                ) : null}
                {isColumnOptionsOpen ? (
                  <ColumnOptionsPanel
                    frozenColumnKeys={frozenColumnKeys}
                    hiddenColumnKeys={hiddenColumnKeys}
                    onApply={applyColumnLayout}
                    onClose={() => setIsColumnOptionsOpen(false)}
                    orderedColumns={orderedColumns}
                  />
                ) : null}
              </div>
            </div>
          </div>

          <div className="mb-3 flex flex-col gap-2 lg:flex-row">
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
              <Search className="size-4 text-slate-400" />
              <input
                type="text"
                placeholder="Search all fields... (OIA No, Entity Name, Status, etc.)"
                value={globalSearch}
                onChange={(e) => setGlobalSearch(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-sm font-medium focus:outline-none"
              />
              {globalSearch && (
                <button
                  onClick={() => setGlobalSearch("")}
                  className="text-slate-400 transition hover:text-slate-600"
                >
                  <X className="size-4" />
                </button>
              )}
            </div>
            <button
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-slate-950/10 bg-white px-3 text-xs font-black uppercase text-slate-800 shadow-sm transition hover:-translate-y-0.5 hover:bg-slate-50 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:translate-y-0 disabled:hover:bg-white disabled:hover:shadow-sm"
              disabled={!hasActiveFilters}
              onClick={clearAllFilters}
              title="Clear search and every column filter"
              type="button"
            >
              <X className="size-4" />
              Clear All Filters
            </button>
          </div>

          <section className="mb-3 overflow-hidden rounded-2xl border border-slate-950/10 bg-white shadow-sm">
            <div className="flex flex-col gap-3 px-3 py-2.5 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="rounded-lg bg-navy-50 px-2.5 py-1 text-xs font-black uppercase tracking-[0.12em] text-navy-700">
                  Status Summary
                </span>
                <span className="text-sm font-black text-slate-950">
                  {filteredRows.length} row{filteredRows.length === 1 ? "" : "s"}
                </span>
                <span className="text-xs font-bold text-slate-400">/</span>
                <span className="text-xs font-bold text-slate-500">
                  {statusSummaryGroupCount} status group{statusSummaryGroupCount === 1 ? "" : "s"}
                </span>
                {selectedStatusFilter ? (
                  <span className="rounded-full bg-navy-100 px-2.5 py-1 text-xs font-black text-navy-800">
                    {selectedStatusFilter === blankColumnFilterValue ? "Not set" : selectedStatusFilter}
                  </span>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between lg:justify-end">
                <div className="flex min-w-0 flex-wrap gap-1.5">
                  {statusSummaryPreview.map((item) => (
                    <button
                      className={`inline-flex h-8 max-w-[190px] items-center gap-1.5 rounded-lg border px-2 text-xs font-black transition hover:bg-white hover:shadow-sm ${
                        selectedStatusFilter === item.key
                          ? "border-navy-300 bg-navy-50 text-navy-800"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                      }`}
                      key={`preview-${item.key}`}
                      onClick={() => applyStatusSummaryFilter(item.key)}
                      title={`Filter Status: ${item.label}`}
                      type="button"
                    >
                      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                      <span className="min-w-0 truncate">{item.label}</span>
                      <span className="shrink-0 text-slate-400">{item.count}</span>
                    </button>
                  ))}
                </div>
                <button
                  className="inline-flex h-9 items-center justify-center gap-2 rounded-xl border border-slate-950/10 bg-white px-3 text-xs font-black uppercase text-slate-800 shadow-sm transition hover:-translate-y-0.5 hover:bg-slate-50 hover:shadow-md"
                  onClick={() => setIsSummaryOpen((current) => !current)}
                  type="button"
                >
                  {isSummaryOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                  {isSummaryOpen ? "Hide Summary" : "Show Summary"}
                </button>
              </div>
            </div>
            {isSummaryOpen ? (
              <div className="border-t border-slate-100 bg-slate-50/70 p-2">
                <div className="grid gap-2 lg:grid-cols-[220px_minmax(0,1fr)]">
                  <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white p-4">
                    <div
                      aria-label="Status distribution chart"
                      className="relative size-36 rounded-full shadow-[inset_0_0_0_1px_rgba(15,23,42,0.08)]"
                      role="img"
                      style={{ background: statusChartBackground }}
                    >
                      <div className="absolute inset-8 flex flex-col items-center justify-center rounded-full bg-white text-center shadow-sm">
                        <span className="text-2xl font-black leading-none text-slate-950">{filteredRows.length}</span>
                        <span className="mt-1 text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">Rows</span>
                      </div>
                    </div>
                  </div>
                  <div className="grid gap-1.5 xl:grid-cols-2">
                    {statusSummaryColumns.map((columnItems, columnIndex) => (
                      <div className="grid content-start gap-1.5" key={`status-summary-column-${columnIndex}`}>
                        {columnItems.map((item) => {
                          const isActive = selectedStatusFilter === item.key;

                          return (
                            <button
                              className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl border px-3 py-2 text-left transition hover:bg-white hover:shadow-sm ${
                                isActive
                                  ? "border-navy-300 bg-navy-50 ring-2 ring-navy-100"
                                  : "border-slate-200 bg-white"
                              }`}
                              key={item.key}
                              onClick={() => applyStatusSummaryFilter(item.key)}
                              title={`Filter Status: ${item.label}`}
                              type="button"
                            >
                              <div className="min-w-0">
                                <div className="flex min-w-0 items-center justify-between gap-3">
                                  <span className="flex min-w-0 items-center gap-2">
                                    <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                                    <span className="min-w-0 truncate text-xs font-black uppercase text-slate-700">
                                      {item.label}
                                    </span>
                                  </span>
                                  <span className="shrink-0 text-[11px] font-black text-slate-500">{item.percentage}%</span>
                                </div>
                                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-200">
                                  <div
                                    className="h-full rounded-full"
                                    style={{
                                      backgroundColor: item.color,
                                      width: `${Math.max(item.percentage, item.count ? 4 : 0)}%`
                                    }}
                                  />
                                </div>
                              </div>
                              <span className="text-lg font-black text-slate-950">{item.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </section>

          <div className="overflow-hidden rounded-2xl border border-slate-950/10 bg-white">
            <div className={`${isMaximized ? "max-h-[calc(100vh-82px)]" : "max-h-[calc(100vh-200px)]"} overflow-auto`}>
              <table
                className="table-fixed border-separate border-spacing-0 text-left text-[11px]"
                style={{ minWidth: visibleTableWidth, width: visibleTableWidth }}
              >
                <colgroup>
                  <col style={{ width: actionColumnWidth }} />
                  {visibleColumns.map((column) => (
                    <col key={`width-${column.key}`} style={{ width: getColumnWidth(column) }} />
                  ))}
                </colgroup>
                <thead className="sticky top-0 z-30 bg-slate-100 text-slate-600 [&_th]:border-b [&_th]:border-slate-200">
                  <tr>
                    <th
                      className="sticky left-0 z-50 border-b border-r border-slate-200 bg-slate-100 px-2 py-2 align-bottom font-semibold"
                      rowSpan={2}
                    >
                      <div className="space-y-2">
                        <span className="block">Row</span>
                        <div className="flex items-center gap-1">
                          <input
                            aria-label="Select visible rows"
                            checked={areAllVisibleRowsSelected}
                            className="size-4 rounded border-slate-300 accent-navy-600"
                            onChange={toggleVisibleRowSelection}
                            ref={(input) => {
                              if (input) {
                                input.indeterminate = areSomeVisibleRowsSelected;
                              }
                            }}
                            title="Select visible rows"
                            type="checkbox"
                          />
                          <button
                            className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-navy-200 bg-navy-50 px-1.5 text-[10px] font-black uppercase text-navy-800 transition hover:bg-navy-100"
                            onClick={openNewEditor}
                            type="button"
                          >
                            <Plus className="size-3" />
                            Add
                          </button>
                          <button
                            aria-label="Delete selected rows"
                            className="inline-flex size-7 items-center justify-center rounded-md border border-rose-200 bg-rose-50 text-rose-700 transition hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-40"
                            disabled={!selectedRowIndexes.length}
                            onClick={deleteSelectedRows}
                            title={
                              selectedRowIndexes.length
                                ? `Delete ${selectedRowIndexes.length} selected row${selectedRowIndexes.length === 1 ? "" : "s"}`
                                : "Select rows to delete"
                            }
                            type="button"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    </th>
                    {visibleColumns.map((column) => {
                      const frozen = frozenInfo(column.key);

                      return (
                        <th
                          className={`relative border-b border-r border-slate-200 px-2 py-2 align-bottom font-semibold ${
                            frozen.isFrozen ? "sticky z-40 bg-slate-100" : ""
                          }`}
                          key={column.key}
                          style={frozen.isFrozen ? { left: frozen.left } : undefined}
                        >
                          <ExcelColumnHeader
                            column={column}
                            columnValueFilters={columnValueFilters}
                            draftFilterValues={draftFilterValues}
                            filterSearch={filterSearch}
                            isOpen={openFilterColumnKey === column.key}
                            menuPosition={filterMenuPosition}
                            onApplyFilter={applyColumnFilter}
                            onClearFilter={clearColumnFilter}
                            onCloseFilter={closeColumnFilter}
                            onFilterSearchChange={setFilterSearch}
                            onOpenFilter={openColumnFilter}
                            onSetSort={setColumnSort}
                            onSort={toggleSort}
                            onToggleDraftFilterValue={toggleDraftFilterValue}
                            onToggleVisibleDraftFilterValues={toggleVisibleDraftFilterValues}
                            options={openFilterColumnKey === column.key ? openColumnFilterOptions : []}
                            sortState={sortState}
                            visibleOptions={openFilterColumnKey === column.key ? visibleColumnFilterOptions : []}
                          />
                        </th>
                      );
                    })}
                  </tr>
                  <tr>
                    {visibleColumns.map((column) => {
                      const frozen = frozenInfo(column.key);

                      return (
                        <th
                          className={`border-b border-r border-slate-200 bg-slate-50 px-1.5 py-1.5 ${
                            frozen.isFrozen ? "sticky z-40 bg-slate-50" : ""
                          }`}
                          key={`filter-${column.key}`}
                          style={frozen.isFrozen ? { left: frozen.left } : undefined}
                        >
                          <ExcelColumnTextFilter
                            column={column}
                            onChange={updateColumnTextFilter}
                            value={columnTextFilters[column.key] ?? ""}
                          />
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.map(({ row, originalIndex }, visibleIndex) => {
                    const duplicateDrc07Value = normalizeDuplicateValue(row.data["DRC 07 No"]);
                    const hasDuplicateDrc07 = duplicateDrc07Numbers.has(duplicateDrc07Value);
                    const duplicateOiaValue = normalizeDuplicateValue(row.data["OIA No"]);
                    const hasDuplicateOia = duplicateOiaNumbers.has(duplicateOiaValue);
                    const rowSelectionKey = getRowSelectionKey(row, originalIndex);
                    const isSelected = selectedRowKeys.has(rowSelectionKey);

                    return (
                      <tr
                        className={
                          hasDuplicateDrc07
                            ? "bg-amber-50"
                            : hasDuplicateOia
                              ? "bg-sky-50"
                              : "odd:bg-white even:bg-slate-50"
                        }
                        key={row.id ?? originalIndex}
                      >
                        <td className={`sticky left-0 z-20 h-8 whitespace-nowrap border-b border-r px-1.5 py-1 ${
                          hasDuplicateDrc07
                            ? "border-amber-200 bg-amber-50"
                            : hasDuplicateOia
                              ? "border-sky-200 bg-sky-50"
                              : "border-slate-200 bg-inherit"
                        }`}>
                          <div className="flex items-center gap-1">
                            <input
                              aria-label={`Select row ${row.data.Sno || visibleIndex + 1}`}
                              checked={isSelected}
                              className="size-4 shrink-0 rounded border-slate-300 accent-navy-600"
                              onChange={() => toggleRowSelection(row, originalIndex)}
                              type="checkbox"
                            />
                            <button
                              aria-label={`Edit row ${row.data.Sno || visibleIndex + 1}`}
                              className="inline-flex size-6 items-center justify-center rounded-md border border-sky-200 bg-white text-sky-700 transition hover:bg-sky-50"
                              onClick={() => openEditor(originalIndex, row)}
                              title="Edit row"
                              type="button"
                            >
                              <Pencil className="size-3" />
                            </button>
                            <button
                              aria-label={`Delete row ${row.data.Sno || visibleIndex + 1}`}
                              className="inline-flex size-6 items-center justify-center rounded-md border border-rose-200 bg-white text-rose-700 transition hover:bg-rose-50"
                              onClick={() => deleteRow(originalIndex)}
                              title="Delete row"
                              type="button"
                            >
                              <Trash2 className="size-3" />
                            </button>
                            <button
                              aria-label={`Create bill for row ${row.data.Sno || visibleIndex + 1}`}
                              className="inline-flex size-6 items-center justify-center rounded-md border border-lime-200 bg-white text-lime-700 transition hover:bg-lime-50 disabled:cursor-not-allowed disabled:opacity-50"
                              disabled={row.data["Bill raised"] === "Yes"}
                              onClick={() => void openBillingDraft(originalIndex, row)}
                              title={row.data["Bill raised"] === "Yes" ? "Bill already raised" : "Create billing record"}
                              type="button"
                            >
                              <ReceiptText className="size-3" />
                            </button>
                          </div>
                        </td>
                        {visibleColumns.map((column) => {
                          const cellValue = row.data[column.key];
                          const displayValue = dateFields.has(column.key) ? formatDateForDisplay(cellValue) : cellValue;
                          const isBillingInlineColumn = billingInlineColumnKeys.has(column.key);
                          const frozen = frozenInfo(column.key);
                          const isInlineEditable = canInlineEdit(column.key, userAccess);
                          const isInlineEditing =
                            inlineEditor?.rowIndex === originalIndex && inlineEditor.columnKey === column.key;
                          const isDuplicateDrc07 = hasDuplicateDrc07 && column.key === "DRC 07 No";
                          const isDuplicateOia = hasDuplicateOia && column.key === "OIA No";
                          const isBlankNtbdReason =
                            column.key === "NTBD Reason" &&
                            isNtbdStatus(row.data.Status) &&
                            isBlankCell(cellValue);
                          const isRequiredBlank =
                            (requiredBlankCheckColumns.some((requiredColumn) => requiredColumn.key === column.key) &&
                              isBlankCell(cellValue)) ||
                            isBlankNtbdReason;

                          return (
                            <td
                              className={`h-8 border-b border-r px-1.5 py-1 font-semibold ${
                                frozen.isFrozen ? "sticky z-10 bg-inherit" : ""
                              } ${
                                isDuplicateDrc07
                                  ? "border-amber-300 bg-amber-100 text-amber-950"
                                  : isDuplicateOia
                                    ? "border-sky-300 bg-sky-100 text-sky-950"
                                  : isRequiredBlank
                                    ? "border-rose-200 bg-rose-50 text-rose-900"
                                  : hasDuplicateDrc07
                                    ? "border-amber-200 bg-amber-50 text-slate-800"
                                    : hasDuplicateOia
                                      ? "border-sky-200 bg-sky-50 text-slate-800"
                                    : "border-slate-200 text-slate-700"
                              }`}
                              key={`${originalIndex}-${column.key}`}
                              style={frozen.isFrozen ? { left: frozen.left } : undefined}
                            >
                              {column.key === "Sno" ? (
                                row.row_number || row.data.Sno || originalIndex + 1
                              ) : isInlineEditing && column.key === "Status" ? (
                                <StatusInlineEditor
                                  onCancel={cancelInlineEditor}
                                  onChange={(value) =>
                                    setInlineEditor((currentEditor) =>
                                      currentEditor ? { ...currentEditor, value } : currentEditor
                                    )
                                  }
                                  onSave={saveInlineEditor}
                                  value={inlineEditor.value}
                                />
                              ) : isInlineEditing && (column.key === "Appeal By" || column.key === "Bill raised") ? (
                                <select
                                  autoFocus
                                  className="h-7 w-full rounded-md border border-navy-300 bg-white px-1 text-[11px] font-bold text-slate-950 outline-none ring-2 ring-navy-100"
                                  onBlur={() => saveInlineEditor()}
                                  onChange={(event) => void saveInlineEditor(event.target.value)}
                                  value={inlineEditor.value}
                                >
                                  <option value="">Select</option>
                                  {(column.key === "Bill raised" ? ["Yes", "No"] : appealByOptions).map((option) => (
                                    <option key={option} value={option}>{option}</option>
                                  ))}
                                </select>
                              ) : isInlineEditing ? (
                                <input
                                  autoFocus
                                  className="h-7 w-full rounded-md border border-navy-300 bg-white px-1.5 text-[11px] font-bold text-slate-950 outline-none ring-2 ring-navy-100"
                                  onBlur={() => saveInlineEditor()}
                                  onChange={(event) =>
                                    setInlineEditor((currentEditor) =>
                                      currentEditor ? { ...currentEditor, value: event.target.value } : currentEditor
                                    )
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === "Escape") {
                                      event.preventDefault();
                                      cancelInlineEditor();
                                    }
                                    if (event.key === "Enter") {
                                      event.preventDefault();
                                      saveInlineEditor();
                                    }
                                  }}
                                  type={dateFields.has(column.key) ? "date" : column.key === "Billing amount" ? "number" : "text"}
                                  value={inlineEditor.value}
                                />
                              ) : (
                                <button
                                  className={`block h-7 w-full min-w-0 truncate rounded px-1.5 text-left ${
                                    isInlineEditable ? "cursor-text hover:bg-white/80 hover:ring-1 hover:ring-navy-200" : ""
                                  } ${
                                    isBillingInlineColumn && isBlankCell(displayValue)
                                      ? "text-slate-400 ring-1 ring-dashed ring-slate-200"
                                      : ""
                                  }`}
                                  disabled={!isInlineEditable}
                                  onClick={() => openInlineEditor(originalIndex, column, cellValue)}
                                  title={
                                    isDuplicateDrc07
                                      ? `Duplicate DRC 07 No.: ${cellValue}`
                                      : isDuplicateOia
                                        ? `Grouped OIA No.: ${cellValue}`
                                      : isRequiredBlank
                                        ? `${column.label} is blank`
                                        : String(displayValue ?? "")
                                  }
                                  type="button"
                                >
                                  {isRequiredBlank
                                    ? "Required"
                                    : isBillingInlineColumn && isBlankCell(displayValue)
                                      ? "Click to edit"
                                      : displayValue ?? ""}
                                </button>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </section>
      {editor ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-navy-700/30">
          <button
            aria-label="Close editor"
            className="absolute inset-0 cursor-default"
            onClick={() => setEditor(null)}
            type="button"
          />
          <aside className="relative flex h-full w-[calc(100vw-20px)] max-w-none flex-col border-l border-slate-950/10 bg-white shadow-2xl">
            <div className="shrink-0 border-b border-slate-200 bg-white/95 px-4 py-3 backdrop-blur">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <p className="text-xs font-black uppercase tracking-[0.14em] text-navy-700">
                    {isEditorReadOnly ? "GSTAT appeal details" : "GSTAT row editor"}
                  </p>
                  <h3 className="mt-1 text-xl font-black text-slate-950">Appeal {editor.draft.Sno || editor.rowIndex + 1}</h3>
                </div>
                <div className="flex shrink-0 items-center justify-end gap-2">
                  <button
                    className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-950/10 bg-white px-4 text-xs font-black uppercase text-slate-700 shadow-sm"
                    onClick={() => setEditor(null)}
                    type="button"
                  >
                    {isEditorReadOnly ? "Close" : "Cancel"}
                  </button>
                  {isEditorReadOnly ? null : (
                    <button
                      className="inline-flex h-10 items-center justify-center rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white shadow-sm transition hover:bg-navy-800 disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={isSavingEditor}
                      onClick={saveEditor}
                      type="button"
                    >
                      {isSavingEditor ? "Saving..." : "Save Row"}
                    </button>
                  )}
                  <button
                    className="inline-flex size-10 items-center justify-center rounded-xl border border-slate-200 text-slate-700 transition hover:bg-slate-50"
                    onClick={() => setEditor(null)}
                    type="button"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>
            </div>
            <fieldset className="contents" disabled={isEditorReadOnly}>
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                <div className="grid gap-3 xl:grid-cols-2 2xl:grid-cols-3">
                {editorSections.map((section) => (
                  <section
                    className={`rounded-xl border border-slate-200 bg-slate-50/70 p-3 ${
                      section.title === "Demand and deposit" ? "xl:col-span-2 2xl:col-span-2" : ""
                    }`}
                    key={section.title}
                  >
                    <h4 className="text-xs font-black uppercase tracking-[0.12em] text-slate-600">{section.title}</h4>
                    <div className="mt-2 grid gap-2 md:grid-cols-2 2xl:grid-cols-3">
                      {section.fields.map((field) => (
                        <label className="block" key={field}>
                          <span className="text-[10px] font-black uppercase text-slate-500">{field}</span>
                          {field === "Person handling" ? (
                            <select
                              className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition disabled:bg-slate-100 disabled:text-slate-600 focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                              disabled={isPersonHandlingLocked(userAccess)}
                              onChange={(event) => updateDraft(field, event.target.value)}
                              value={editor.draft[field] ?? ""}
                            >
                              <option value="">Select team</option>
                              {teamOptions.map((team) => (
                                <option key={team} value={team}>
                                  {team}
                                </option>
                              ))}
                            </select>
                          ) : field === "Status" ? (
                            <StatusSelectEditor
                              onChange={(value) => updateDraft(field, value)}
                              value={String(editor.draft[field] ?? "")}
                            />
                          ) : field === "Appeal By" ? (
                            <select
                              className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                              onChange={(event) => updateDraft(field, event.target.value)}
                              value={String(editor.draft[field] ?? "")}
                            >
                              <option value="">Select</option>
                              {appealByOptions.map((option) => (
                                <option key={option} value={option}>
                                  {option}
                                </option>
                              ))}
                            </select>
                          ) : field === "NTBD Reason" ? (
                            <input
                              className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition disabled:bg-slate-100 disabled:text-slate-500 focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                              disabled={!isNtbdStatus(editor.draft.Status)}
                              onChange={(event) => updateDraft(field, event.target.value)}
                              placeholder={isNtbdStatus(editor.draft.Status) ? "Reason for NTBD" : "Available when Status is NTBD"}
                              value={editor.draft[field] ?? ""}
                            />
                          ) : (
                            <input
                              className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                              onChange={(event) => updateDraft(field, event.target.value)}
                              type={dateFields.has(field) ? "date" : "text"}
                              value={editor.draft[field] ?? ""}
                            />
                          )}
                        </label>
                      ))}
                    </div>
                    {section.title === "Demand and deposit" ? (
                      <div className="mt-3 grid gap-2 lg:grid-cols-3">
                        {demandEditorGroups.map((group) => (
                          <div className="rounded-lg border border-slate-200 bg-white p-2" key={group.title}>
                            <p className="text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
                              {group.title}
                            </p>
                            <div className="mt-2 grid gap-2">
                              {group.fields.map((field) => (
                                <label className="block" key={field}>
                                  <span className="text-[10px] font-black uppercase text-slate-500">
                                    {field.split(" - ").pop()}
                                  </span>
                                  <input
                                    className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                                    onChange={(event) => updateDraft(field, event.target.value)}
                                    value={editor.draft[field] ?? ""}
                                  />
                                </label>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </section>
                ))}
                </div>
              </div>
            </fieldset>
          </aside>
        </div>
      ) : null}
      <ViewOnlyAccessDialog
        onClose={() => setIsViewOnlyDialogOpen(false)}
        open={isViewOnlyDialogOpen}
      />

      {billingDraft ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy-700/40 p-4">
          <button
            aria-label="Close billing form"
            className="absolute inset-0 cursor-default"
            onClick={() => setBillingDraft(null)}
            type="button"
          />
          <form
            className="relative w-full max-w-4xl rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl"
            onSubmit={(event) => event.preventDefault()}
          >
            <div className="flex flex-col gap-3 border-b border-slate-200 pb-4 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.14em] text-lime-700">Create billing record</p>
                <h3 className="mt-1 text-xl font-black text-slate-950">GSTAT row {billingDraft.rowLabel}</h3>
                <p className="mt-1 text-sm font-semibold text-slate-500">
                  Review the billing details picked from GSTAT and client records before creating the bill.
                </p>
              </div>
              <button
                className="inline-flex size-10 items-center justify-center rounded-xl border border-slate-200 text-slate-700 transition hover:bg-slate-50"
                onClick={() => setBillingDraft(null)}
                type="button"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="mt-4 grid gap-3 md:grid-cols-2 lg:grid-cols-4">
              <label>
                <span className="text-[10px] font-black uppercase text-slate-500">Voucher Type</span>
                <select
                  className="mt-1 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                  onChange={(event) => updateBillingDraft("voucher_type", event.target.value)}
                  value={billingDraft.voucher_type}
                >
                  {billingVoucherOptions.map((option) => (
                    <option key={option}>{option}</option>
                  ))}
                </select>
              </label>
              <BillingDraftInput
                label="GSTIN"
                onChange={(value) => void updateBillingGstin(value)}
                value={billingDraft.gstin}
              />
              <label className="lg:col-span-2">
                <span className="text-[10px] font-black uppercase text-slate-500">Client</span>
                <input
                  className="mt-1 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                  onChange={(event) => updateBillingDraft("client", event.target.value)}
                  value={billingDraft.client}
                />
              </label>
              <label className="lg:col-span-2">
                <span className="text-[10px] font-black uppercase text-slate-500">Matter description</span>
                <input
                  className="mt-1 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                  onChange={(event) => updateBillingDraft("matter_description", event.target.value)}
                  value={billingDraft.matter_description}
                />
              </label>
              <BillingDraftInput
                label="Place of Supply"
                onChange={(value) => updateBillingDraft("place_of_supply", value)}
                value={billingDraft.place_of_supply}
              />
              <BillingDraftInput
                label="Registration Type"
                onChange={(value) => updateBillingDraft("registration_type", value)}
                value={billingDraft.registration_type}
              />
              <BillingDraftInput
                label="Professional fee"
                onChange={(value) => updateBillingDraft("professional_fee", value)}
                type="number"
                value={billingDraft.professional_fee}
              />
              <BillingDraftInput
                label="OPE"
                onChange={(value) => updateBillingDraft("ope", value)}
                type="number"
                value={billingDraft.ope}
              />
              <label>
                <span className="text-[10px] font-black uppercase text-slate-500">Include OPE in Fee</span>
                <select
                  className="mt-1 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
                  onChange={(event) => updateBillingDraft("include_ope_in_fees", event.target.value)}
                  value={billingDraft.include_ope_in_fees}
                >
                  <option>No</option>
                  <option>Yes</option>
                </select>
              </label>
              <BillingDraftInput
                label="OPE Remarks"
                onChange={(value) => updateBillingDraft("ope_remarks", value)}
                value={billingDraft.ope_remarks}
              />
              <BillingDraftInput
                label="Remarks"
                onChange={(value) => updateBillingDraft("remarks", value)}
                value={billingDraft.remarks}
              />
            </div>

            {billingMessage ? (
              <p className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-900">
                {billingMessage}
              </p>
            ) : null}

            <div className="mt-5 flex justify-end gap-2 border-t border-slate-200 pt-4">
              <button
                className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-4 text-xs font-black uppercase text-red-600 transition hover:bg-red-50"
                onClick={() => setBillingDraft(null)}
                type="button"
              >
                Back
              </button>
              <button
                className="inline-flex h-10 items-center justify-center rounded-xl bg-navy-700 px-5 text-xs font-black uppercase text-white transition hover:bg-navy-800 disabled:opacity-50"
                disabled={isSavingBilling}
                onClick={() => void saveBillingDraft({ openBilling: false })}
                type="button"
              >
                {isSavingBilling ? "Creating..." : "Create"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </main>
  );
}

function createEmptyRows(count: number): AppealRow[] {
  return Array.from({ length: count }, (_, index) => createEmptyRow(index + 1));
}

function createEmptyRow(rowNumber: number): AppealRow {
  return {
    data: columns.reduce<RowData>((row, column) => {
      row[column.key] = column.key === "Sno" ? rowNumber : "";
      return row;
    }, {}),
    row_number: rowNumber
  };
}

function renumberRows(rows: AppealRow[]) {
  return rows.map((row, index) => ({
    ...row,
    data: { ...row.data, Sno: index + 1 },
    row_number: index + 1
  }));
}

function getRowSelectionKey(row: AppealRow | undefined, index: number) {
  return row?.id ? `id:${row.id}` : `index:${index}`;
}

function normalizeRows(rows: AppealRow[]) {
  return rows.map((row, index) => normalizeRow(row, index));
}

function normalizeRow(row: AppealRow, index: number): AppealRow {
  const rowNumber = row.row_number ?? index + 1;

  return {
    ...row,
    data: columns.reduce<RowData>((data, column) => {
      data[column.key] =
        column.key === "Sno"
          ? rowNumber
          : dateFields.has(column.key)
            ? normalizeDateValue(row.data?.[column.key])
            : row.data?.[column.key] ?? "";
      return data;
    }, {}),
    row_number: rowNumber
  };
}

function isPersonHandlingLocked(access: UserAccess) {
  return !access.isPartner && access.teams.length <= 1 && Boolean(access.team);
}

function canInlineEdit(field: string, _access: UserAccess) {
  return field !== "Sno" && field !== "Person handling";
}

function applyPersonHandlingForAccess(data: RowData, access: UserAccess): RowData {
  if (access.isPartner || !access.teams.length || teamIsAllowed(data["Person handling"], access.teams)) {
    return { ...data };
  }

  return { ...data, "Person handling": access.team };
}

function styleGstatWorksheet(
  worksheet: XLSX.WorkSheet,
  exportRows: ExportRow[],
  exportDuplicateDrc07Numbers: Set<string>,
  exportDuplicateOiaNumbers: Set<string>
) {
  const headerStyle = createExcelCellStyle("0f172a", "ffffff", true);
  const groupHeaderStyle = createExcelCellStyle("111827", "ffffff", true);
  const baseCellStyle = createExcelCellStyle("ffffff", "334155");
  const alternateCellStyle = createExcelCellStyle("f8fafc", "334155");
  const duplicateRowStyle = createExcelCellStyle("fffbeb", "1e293b");
  const duplicateDrcStyle = createExcelCellStyle("fef3c7", "78350f", true);
  const groupedOiaRowStyle = createExcelCellStyle("f0f9ff", "1e293b");
  const groupedOiaStyle = createExcelCellStyle("e0f2fe", "0c4a6e", true);
  const blankRequiredStyle = createExcelCellStyle("fff1f2", "9f1239", true);

  for (let rowIndex = 0; rowIndex < 2; rowIndex += 1) {
    setCellStyle(worksheet, rowIndex, 0, headerStyle);

    for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
      const isUngroupedColumn =
        columnIndex < baseColumns.length || columnIndex >= baseColumns.length + demandColumns.length;
      setCellStyle(worksheet, rowIndex, columnIndex + 1, isUngroupedColumn ? headerStyle : groupHeaderStyle);
    }
  }

  exportRows.forEach(({ row }, rowIndex) => {
    const worksheetRowIndex = rowIndex + 2;
    const hasDuplicateDrc07 = exportDuplicateDrc07Numbers.has(normalizeDuplicateValue(row.data["DRC 07 No"]));
    const hasDuplicateOia = exportDuplicateOiaNumbers.has(normalizeDuplicateValue(row.data["OIA No"]));
    const rowStyle = hasDuplicateDrc07
      ? duplicateRowStyle
      : hasDuplicateOia
        ? groupedOiaRowStyle
        : rowIndex % 2 === 0
          ? baseCellStyle
          : alternateCellStyle;

    setCellStyle(worksheet, worksheetRowIndex, 0, rowStyle);

    columns.forEach((column, columnIndex) => {
      const cellValue = row.data[column.key];
      const isDuplicateDrc07 = hasDuplicateDrc07 && column.key === "DRC 07 No";
      const isDuplicateOia = hasDuplicateOia && column.key === "OIA No";
      const isRequiredBlank =
        requiredBlankCheckColumns.some((requiredColumn) => requiredColumn.key === column.key) &&
        isBlankCell(cellValue);

      setCellStyle(
        worksheet,
        worksheetRowIndex,
        columnIndex + 1,
        isDuplicateDrc07
          ? duplicateDrcStyle
          : isDuplicateOia
            ? groupedOiaStyle
            : isRequiredBlank
              ? blankRequiredStyle
              : rowStyle
      );
    });
  });
}

function getColumnWidth(column: Column) {
  return columnWidths[column.key] ?? defaultColumnWidth;
}

function getSavedColumnLayout(): ColumnLayout {
  if (typeof window === "undefined") {
    return { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultColumnOrder };
  }

  try {
    const savedLayout = window.localStorage.getItem(columnLayoutStorageKey);

    if (!savedLayout) {
      return { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultColumnOrder };
    }

    return normalizeColumnLayout(JSON.parse(savedLayout) as Partial<ColumnLayout>);
  } catch {
    return { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultColumnOrder };
  }
}

function saveColumnLayout(layout: ColumnLayout) {
  if (typeof window === "undefined") {
    return;
  }

  window.localStorage.setItem(columnLayoutStorageKey, JSON.stringify(normalizeColumnLayout(layout)));
}

function normalizeColumnLayout(layout: Partial<ColumnLayout>): ColumnLayout {
  const knownColumnKeys = new Set(defaultColumnOrder);
  const savedOrder = Array.isArray(layout.order) ? layout.order.filter((key) => knownColumnKeys.has(key)) : [];
  const order = [...savedOrder];
  defaultColumnOrder.forEach((key) => {
    if (order.includes(key)) {
      return;
    }

    if (key === "Bench") {
      const proceedingsStatusIndex = order.indexOf("Proceedings Status");
      const nextHearingDateIndex = order.indexOf("Next Hearing Date");

      if (proceedingsStatusIndex >= 0) {
        order.splice(proceedingsStatusIndex + 1, 0, key);
        return;
      }

      if (nextHearingDateIndex >= 0) {
        order.splice(nextHearingDateIndex, 0, key);
        return;
      }
    }

    // The tribunal columns belong with the hearing data, not at the far right
    // of a layout someone saved before they existed.
    if (tribunalColumnKeys.includes(key)) {
      const previousKey = tribunalColumnKeys[tribunalColumnKeys.indexOf(key) - 1];
      const anchorIndex = previousKey ? order.indexOf(previousKey) : order.indexOf("Next Hearing Date");

      if (anchorIndex >= 0) {
        order.splice(anchorIndex + 1, 0, key);
        return;
      }
    }

    // Saved layouts predate this column; land it beside ARN of First Appeal
    // instead of at the far right end of the table.
    if (key === "Acknowledgment No.") {
      const arnIndex = order.indexOf("ARN of First Appeal");

      if (arnIndex >= 0) {
        order.splice(arnIndex + 1, 0, key);
        return;
      }
    }

    order.push(key);
  });
  // Layouts saved while Acknowledgment No. sat auto-appended at the far right
  // keep it stranded there; pull it back next to ARN of First Appeal. Only
  // the last-column position is treated as unplaced, so a deliberate drag
  // anywhere else sticks.
  const ackIndex = order.indexOf("Acknowledgment No.");
  if (ackIndex >= 0 && ackIndex === order.length - 1) {
    const arnIndex = order.indexOf("ARN of First Appeal");

    if (arnIndex >= 0 && ackIndex !== arnIndex + 1) {
      order.splice(ackIndex, 1);
      order.splice(order.indexOf("ARN of First Appeal") + 1, 0, "Acknowledgment No.");
    }
  }
  const hiddenColumnKeys = Array.isArray(layout.hiddenColumnKeys)
    ? layout.hiddenColumnKeys.filter((key) => knownColumnKeys.has(key))
    : [];
  const frozenColumnKeys = Array.isArray(layout.frozenColumnKeys)
    ? layout.frozenColumnKeys.filter((key) => knownColumnKeys.has(key))
    : [];

  return { frozenColumnKeys, hiddenColumnKeys, order };
}

function compareRowsForColumn(
  left: { row: AppealRow; originalIndex: number },
  right: { row: AppealRow; originalIndex: number },
  column: Column,
  direction: SortDirection
) {
  const leftValue = column.key === "Sno" ? left.row.row_number : left.row.data[column.key];
  const rightValue = column.key === "Sno" ? right.row.row_number : right.row.data[column.key];
  const leftBlank = isBlankCell(leftValue);
  const rightBlank = isBlankCell(rightValue);

  if (leftBlank && rightBlank) {
    return left.originalIndex - right.originalIndex;
  }

  if (leftBlank) {
    return 1;
  }

  if (rightBlank) {
    return -1;
  }

  const comparison = compareCellValues(leftValue, rightValue, column);

  if (comparison === 0) {
    return left.originalIndex - right.originalIndex;
  }

  return direction === "asc" ? comparison : -comparison;
}

function compareCellValues(leftValue: string | number | undefined, rightValue: string | number | undefined, column: Column) {
  if (dateFields.has(column.key)) {
    return normalizeDateValue(leftValue).localeCompare(normalizeDateValue(rightValue));
  }

  const leftNumber = parseSortableNumber(leftValue);
  const rightNumber = parseSortableNumber(rightValue);

  if (leftNumber !== null && rightNumber !== null) {
    return leftNumber - rightNumber;
  }

  return String(leftValue ?? "").localeCompare(String(rightValue ?? ""), undefined, {
    numeric: true,
    sensitivity: "base"
  });
}

function parseSortableNumber(value: string | number | undefined) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  const normalizedValue = String(value ?? "").replace(/,/g, "").trim();

  if (!/^-?\d+(\.\d+)?$/.test(normalizedValue)) {
    return null;
  }

  return Number(normalizedValue);
}

function setCellStyle(worksheet: XLSX.WorkSheet, rowIndex: number, columnIndex: number, style: CellStyle) {
  const address = XLSX.utils.encode_cell({ c: columnIndex, r: rowIndex });
  const cell = worksheet[address];

  if (!cell || typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
    return;
  }

  cell.s = style;
}

function createExcelCellStyle(fillColor: string, fontColor: string, isBold = false): CellStyle {
  const border = {
    bottom: { color: { rgb: "cbd5e1" }, style: "thin" },
    left: { color: { rgb: "cbd5e1" }, style: "thin" },
    right: { color: { rgb: "cbd5e1" }, style: "thin" },
    top: { color: { rgb: "cbd5e1" }, style: "thin" }
  };

  return {
    alignment: { vertical: "center", wrapText: true },
    border,
    fill: { fgColor: { rgb: fillColor }, patternType: "solid" },
    font: { bold: isBold, color: { rgb: fontColor } }
  };
}

function findDuplicateValues(rows: AppealRow[], field: string) {
  const counts = new Map<string, number>();

  rows.forEach((row) => {
    const value = normalizeDuplicateValue(row.data[field]);

    if (!value) {
      return;
    }

    counts.set(value, (counts.get(value) ?? 0) + 1);
  });

  return new Set(
    Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([value]) => value)
  );
}

function normalizeDuplicateValue(value: string | number | undefined) {
  return String(value ?? "").trim().toLowerCase();
}

function isBlankCell(value: string | number | undefined) {
  return String(value ?? "").trim() === "";
}

function isNtbdStatus(value: string | number | undefined) {
  return String(value ?? "").trim().toUpperCase() === "NTBD";
}

function normalizeDateValue(value: string | number | undefined) {
  if (value === undefined || value === "") {
    return "";
  }

  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value);

    if (!parsed) {
      return "";
    }

    return [
      parsed.y,
      String(parsed.m).padStart(2, "0"),
      String(parsed.d).padStart(2, "0")
    ].join("-");
  }

  const trimmedValue = value.trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedValue)) {
    return trimmedValue;
  }

  const parsedDate = new Date(trimmedValue);

  if (Number.isNaN(parsedDate.getTime())) {
    return "";
  }

  return [
    parsedDate.getFullYear(),
    String(parsedDate.getMonth() + 1).padStart(2, "0"),
    String(parsedDate.getDate()).padStart(2, "0")
  ].join("-");
}

function formatDateForDisplay(value: string | number | undefined) {
  const normalizedValue = normalizeDateValue(value);

  if (!normalizedValue) {
    return "";
  }

  const [year, month, day] = normalizedValue.split("-");
  const monthLabel = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][
    Number(month) - 1
  ];

  if (!year || !monthLabel || !day) {
    return "";
  }

  return `${day}-${monthLabel}-${year}`;
}

function matchesColumnFilter(
  value: string | number | undefined,
  column: Column,
  rawFilter: string | undefined,
  context: { duplicateOiaNumbers: Set<string> }
) {
  const filter = rawFilter?.trim().toLowerCase();

  if (!filter) {
    return true;
  }

  const isRequiredBlank =
    requiredBlankCheckColumns.some((requiredColumn) => requiredColumn.key === column.key) &&
    isBlankCell(value);

  if (["blank", "empty", "required"].includes(filter)) {
    return isRequiredBlank || (filter !== "required" && isBlankCell(value));
  }

  if (column.key === "OIA No" && isGroupedOiaSearch(filter)) {
    return context.duplicateOiaNumbers.has(normalizeDuplicateValue(value));
  }

  const rawValue = String(value ?? "").toLowerCase();
  const displayValue = dateFields.has(column.key) ? formatDateForDisplay(value).toLowerCase() : "";

  return rawValue.includes(filter) || displayValue.includes(filter);
}

function getCellDisplayValue(value: string | number | undefined, column: Column) {
  if (column.key === "Sno") {
    return String(value ?? "");
  }

  return dateFields.has(column.key) ? formatDateForDisplay(value) : String(value ?? "").trim();
}

function getColumnFilterValueKey(value: string | number | undefined, column: Column) {
  const displayValue = getCellDisplayValue(value, column);
  return displayValue ? displayValue : blankColumnFilterValue;
}

function getColumnFilterValueLabel(valueKey: string) {
  return valueKey === blankColumnFilterValue ? "(Blank)" : valueKey;
}

function getUniqueColumnFilterOptions(rows: AppealRow[], column: Column, limit?: number): ColumnFilterOption[] {
  const values = new Set<string>();

  for (const row of rows) {
    values.add(getColumnFilterValueKey(row.data[column.key], column));

    if (limit && values.size >= limit) {
      break;
    }
  }

  return Array.from(values)
    .sort((left, right) =>
      getColumnFilterValueLabel(left).localeCompare(getColumnFilterValueLabel(right), undefined, {
        numeric: true,
        sensitivity: "base"
      })
    )
    .map((value) => ({ key: value, label: getColumnFilterValueLabel(value) }));
}

function getStatusSummary(rows: AppealRow[]): StatusSummaryItem[] {
  const statusColumn = columnByKey.get("Status") ?? { key: "Status", label: "Status" };
  const counts = rows.reduce((summary, row) => {
    const key = getColumnFilterValueKey(row.data.Status, statusColumn);
    summary.set(key, (summary.get(key) ?? 0) + 1);
    return summary;
  }, new Map<string, number>());
  const total = rows.length;

  if (!counts.size) {
    return [{ color: statusSummaryColors[0], count: 0, key: blankColumnFilterValue, label: "Not set", percentage: 0 }];
  }

  return Array.from(counts.entries())
    .map(([key, count]) => ({
      count,
      key,
      label: key === blankColumnFilterValue ? "Not set" : getColumnFilterValueLabel(key),
      percentage: total ? Math.round((count / total) * 100) : 0
    }))
    .sort((left, right) => {
      if (right.count !== left.count) {
        return right.count - left.count;
      }

      return left.label.localeCompare(right.label, undefined, { numeric: true, sensitivity: "base" });
    })
    .map((item, index) => ({
      ...item,
      color: statusSummaryColors[index % statusSummaryColors.length]
    }));
}

function getStatusChartBackground(items: StatusSummaryItem[]) {
  const total = items.reduce((sum, item) => sum + item.count, 0);

  if (!total) {
    return "#e2e8f0";
  }

  let currentAngle = 0;
  const slices = items.map((item) => {
    const nextAngle = currentAngle + (item.count / total) * 360;
    const slice = `${item.color} ${currentAngle.toFixed(2)}deg ${nextAngle.toFixed(2)}deg`;
    currentAngle = nextAngle;
    return slice;
  });

  return `conic-gradient(${slices.join(", ")})`;
}

function isGroupedOiaSearch(filter: string) {
  return ["duplicate", "duplicates", "grouped"].includes(filter);
}

function SortColumnHeader({
  column,
  isCentered = false,
  onSort,
  sortState
}: {
  column: Column;
  isCentered?: boolean;
  onSort: (column: Column) => void;
  sortState: SortState;
}) {
  const isAscending = sortState?.columnKey === column.key && sortState.direction === "asc";
  const isDescending = sortState?.columnKey === column.key && sortState.direction === "desc";
  const sortLabel = column.group ? `${column.group} ${column.label}` : column.label;

  return (
    <button
      aria-label={`Sort by ${sortLabel}`}
      className={`flex w-full min-w-0 items-center gap-1 ${
        isCentered ? "justify-center" : "justify-between text-left"
      }`}
      onClick={() => onSort(column)}
      title={sortLabel}
      type="button"
    >
      <span className={`min-w-0 whitespace-normal break-words leading-tight ${isCentered ? "text-center" : "text-left"}`}>
        {column.label}
      </span>
      <span className="flex shrink-0 flex-col leading-none">
        <ArrowUp className={`size-3 ${isAscending ? "text-cyan-200" : "text-white/35"}`} />
        <ArrowDown className={`-mt-1 size-3 ${isDescending ? "text-cyan-200" : "text-white/35"}`} />
      </span>
    </button>
  );
}

function StatusSelectEditor({ onChange, value }: { onChange: (value: string) => void; value: string }) {
  const [isCustom, setIsCustom] = useState(() => isCustomStatusValue(value));
  const customInputRef = useRef<HTMLInputElement>(null);
  const selectValue = isCustom ? customStatusOption : getStatusSelectValue(value);

  useEffect(() => {
    setIsCustom(isCustomStatusValue(value));
  }, [value]);

  useEffect(() => {
    if (isCustom) {
      customInputRef.current?.focus();
    }
  }, [isCustom]);

  return (
    <div className="space-y-1">
      <select
        className="mt-0.5 h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
        onChange={(event) => {
          const nextValue = event.target.value;

          if (nextValue === customStatusOption) {
            setIsCustom(true);
            onChange(isCustomStatusValue(value) ? value : "");
            return;
          }

          setIsCustom(false);
          onChange(nextValue);
        }}
        value={selectValue}
      >
        <option value="">(blanks)</option>
        {statusOptions.filter(Boolean).map((status) => (
          <option key={status} value={status}>
            {status}
          </option>
        ))}
        <option value={customStatusOption}>Other</option>
      </select>
      {isCustom ? (
        <input
          ref={customInputRef}
          className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-900 outline-none transition focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
          onChange={(event) => onChange(event.target.value)}
          placeholder="Type custom status"
          type="text"
          value={value}
        />
      ) : null}
    </div>
  );
}

function StatusInlineEditor({
  onCancel,
  onChange,
  onSave,
  value
}: {
  onCancel: () => void;
  onChange: (value: string) => void;
  onSave: (valueOverride?: string) => void;
  value: string;
}) {
  const [isCustom, setIsCustom] = useState(() => isCustomStatusValue(value));
  const customInputRef = useRef<HTMLInputElement>(null);
  const selectValue = isCustom ? customStatusOption : getStatusSelectValue(value);

  useEffect(() => {
    if (isCustom) {
      customInputRef.current?.focus();
    }
  }, [isCustom]);

  return (
    <div className="space-y-1">
      <select
        autoFocus
        className="h-7 w-full rounded-md border border-navy-300 bg-white px-1.5 text-[11px] font-bold text-slate-950 outline-none ring-2 ring-navy-100"
        onChange={(event) => {
          const nextValue = event.target.value;

          if (nextValue === customStatusOption) {
            setIsCustom(true);
            onChange(isCustomStatusValue(value) ? value : "");
            return;
          }

          setIsCustom(false);
          onSave(nextValue);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
          if (event.key === "Enter" && selectValue !== customStatusOption) {
            event.preventDefault();
            onSave(value);
          }
        }}
        value={selectValue}
      >
        <option value="">(blanks)</option>
        {statusOptions.filter(Boolean).map((status) => (
          <option key={status} value={status}>
            {status}
          </option>
        ))}
        <option value={customStatusOption}>Other</option>
      </select>
      {isCustom ? (
        <input
          ref={customInputRef}
          className="h-7 w-full rounded-md border border-navy-300 bg-white px-1.5 text-[11px] font-bold text-slate-950 outline-none ring-2 ring-navy-100"
          onBlur={(event) => onSave(event.currentTarget.value)}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              onSave(event.currentTarget.value);
            }
          }}
          placeholder="Type custom status"
          type="text"
          value={value}
        />
      ) : null}
    </div>
  );
}

function getStatusSelectValue(value: string) {
  return isCustomStatusValue(value) ? customStatusOption : value;
}

function isCustomStatusValue(value: string) {
  return value.trim() !== "" && !statusOptions.includes(value);
}

function ExcelColumnHeader({
  column,
  columnValueFilters,
  draftFilterValues,
  filterSearch,
  isCentered = false,
  isOpen,
  menuPosition,
  onApplyFilter,
  onClearFilter,
  onCloseFilter,
  onFilterSearchChange,
  onOpenFilter,
  onSetSort,
  onSort,
  onToggleDraftFilterValue,
  onToggleVisibleDraftFilterValues,
  options,
  sortState,
  visibleOptions
}: {
  column: Column;
  columnValueFilters: ColumnValueFilters;
  draftFilterValues: string[];
  filterSearch: string;
  isCentered?: boolean;
  isOpen: boolean;
  menuPosition: FilterMenuPosition | null;
  onApplyFilter: (column: Column) => void;
  onClearFilter: (column: Column) => void;
  onCloseFilter: () => void;
  onFilterSearchChange: (value: string) => void;
  onOpenFilter: (column: Column, anchor: HTMLElement, clickPoint: { clientX: number; clientY: number }) => void;
  onSetSort: (column: Column, direction: SortDirection) => void;
  onSort: (column: Column) => void;
  onToggleDraftFilterValue: (value: string) => void;
  onToggleVisibleDraftFilterValues: () => void;
  options: ColumnFilterOption[];
  sortState: SortState;
  visibleOptions: ColumnFilterOption[];
}) {
  const { handleMenuKeyDown, highlight, setHighlight } = useFilterMenuKeys({
    itemCount: visibleOptions.length,
    onApply: () => onApplyFilter(column),
    onToggleIndex: (index) => onToggleDraftFilterValue(visibleOptions[index].key)
  });
  const isAscending = sortState?.columnKey === column.key && sortState.direction === "asc";
  const isDescending = sortState?.columnKey === column.key && sortState.direction === "desc";
  const hasFilter = Boolean(columnValueFilters[column.key]?.length);
  const visibleValueKeys = visibleOptions.map((option) => option.key);
  const selectedVisibleCount = visibleValueKeys.filter((value) => draftFilterValues.includes(value)).length;
  const areAllVisibleValuesSelected = visibleValueKeys.length > 0 && selectedVisibleCount === visibleValueKeys.length;
  const areSomeVisibleValuesSelected = selectedVisibleCount > 0 && !areAllVisibleValuesSelected;
  const headerLabel = column.group ? `${column.group} ${column.label}` : column.label;

  return (
    <div className="relative">
      <div className={`flex min-w-0 items-center gap-1 ${isCentered ? "justify-center" : "justify-between text-left"}`}>
        <button
          aria-label={`Sort by ${headerLabel}`}
          className={`flex min-w-0 flex-1 items-center gap-1 ${isCentered ? "justify-center" : "justify-between text-left"}`}
          onClick={() => onSort(column)}
          title={headerLabel}
          type="button"
        >
          <span className={`min-w-0 whitespace-normal break-words leading-tight ${isCentered ? "text-center" : "text-left"}`}>
            {column.group ? (
              <>
                <span className="block text-[9px] uppercase text-cyan-100/80">{column.group}</span>
                <span className="block">{column.label}</span>
              </>
            ) : (
              column.label
            )}
          </span>
          <span className="flex shrink-0 flex-col leading-none">
            <ArrowUp className={`size-3 ${isAscending ? "text-cyan-200" : "text-white/35"}`} />
            <ArrowDown className={`-mt-1 size-3 ${isDescending ? "text-cyan-200" : "text-white/35"}`} />
          </span>
        </button>
        <button
          aria-label={`Open filter for ${headerLabel}`}
          className={`inline-flex size-5 shrink-0 items-center justify-center rounded border transition ${
            hasFilter
              ? "border-cyan-200 bg-cyan-200 text-slate-950"
              : "border-white/15 bg-white/10 text-white hover:bg-white/20"
          }`}
          onClick={(event) => onOpenFilter(column, event.currentTarget, { clientX: event.clientX, clientY: event.clientY })}
          title={`Filter ${headerLabel}`}
          type="button"
        >
          <Filter className="size-3" />
        </button>
      </div>

      {isOpen && menuPosition && typeof document !== "undefined" ? createPortal(
        <div
          className="fixed z-[1000] w-80 overflow-hidden rounded-lg border border-slate-300 bg-white p-2 text-left text-slate-900 shadow-2xl"
          data-gstat-filter-menu="true"
          onKeyDown={handleMenuKeyDown}
          style={{
            left: menuPosition.left,
            top: menuPosition.top
          }}
        >
          <div className="space-y-1 border-b border-slate-200 pb-2">
            <button
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold transition hover:bg-slate-100"
              onClick={() => {
                onSetSort(column, "asc");
                onCloseFilter();
              }}
              type="button"
            >
              <span className="flex w-8 items-center justify-center text-xs font-black text-sky-700">A-Z</span>
              Sort A to Z
            </button>
            <button
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold transition hover:bg-slate-100"
              onClick={() => {
                onSetSort(column, "desc");
                onCloseFilter();
              }}
              type="button"
            >
              <span className="flex w-8 items-center justify-center text-xs font-black text-sky-700">Z-A</span>
              Sort Z to A
            </button>
          </div>

          <button
            className="mt-2 flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold text-slate-500 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
            disabled={!hasFilter}
            onClick={() => onClearFilter(column)}
            type="button"
          >
            <X className="size-4" />
            Clear Filter From "{column.label}"
          </button>

          <div className="mt-2 flex justify-end gap-2">
            <button
              className="inline-flex h-9 items-center justify-center rounded-md border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
              onClick={onCloseFilter}
              type="button"
            >
              Cancel
            </button>
            <button
              className="inline-flex h-9 items-center justify-center rounded-md bg-navy-700 px-4 text-sm font-semibold text-white transition hover:bg-navy-800"
              onClick={() => onApplyFilter(column)}
              type="button"
            >
              OK
            </button>
          </div>

          <div className="mt-2 flex items-center gap-2 rounded-md border border-slate-300 px-2 py-1.5">
            <Search className="size-4 text-slate-400" />
            <input
              className="min-w-0 flex-1 bg-transparent text-sm font-semibold outline-none placeholder:text-slate-400"
              onChange={(event) => { setHighlight(-1); onFilterSearchChange(event.target.value); }}
              placeholder="Search"
              value={filterSearch}
            />
          </div>

          <div className="mt-2 overflow-y-auto overscroll-contain border border-slate-200 bg-slate-50 p-2" style={{ maxHeight: menuPosition.listMaxHeight }}>
            <label className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-slate-950">
              <input
                checked={areAllVisibleValuesSelected}
                className="size-4 accent-slate-950"
                onChange={onToggleVisibleDraftFilterValues}
                ref={(input) => {
                  if (input) {
                    input.indeterminate = areSomeVisibleValuesSelected;
                  }
                }}
                type="checkbox"
              />
              (Select All)
            </label>
            <div className="mt-1 space-y-1">
              {visibleOptions.length ? (
                visibleOptions.map((option, optionIndex) => (
                  <label className={`flex cursor-pointer items-center gap-2 px-1 text-sm font-semibold text-slate-950${filterOptionHighlightClass(optionIndex === highlight)}`} data-filter-option={optionIndex} key={option.key} onMouseEnter={() => setHighlight(optionIndex)}>
                    <input
                      checked={draftFilterValues.includes(option.key)}
                      className="size-4 accent-slate-950"
                      onChange={() => onToggleDraftFilterValue(option.key)}
                      type="checkbox"
                    />
                    <span className="min-w-0 truncate" title={option.label}>
                      {option.label}
                    </span>
                  </label>
                ))
              ) : (
                <p className="py-6 text-center text-sm font-semibold text-slate-500">No values found</p>
              )}
            </div>
          </div>

          {options.length >= columnFilterOptionLimit ? (
            <p className="mt-2 text-xs font-semibold text-amber-700">
              Showing first {columnFilterOptionLimit} unique values.
            </p>
          ) : null}
        </div>,
        document.body
      ) : null}
    </div>
  );
}

function ExcelColumnTextFilter({
  column,
  onChange,
  value
}: {
  column: Column;
  onChange: (column: Column, value: string) => void;
  value: string;
}) {
  const headerLabel = column.group ? `${column.group} ${column.label}` : column.label;

  return (
    <input
      aria-label={`Type to filter ${headerLabel}`}
      className="h-8 w-full rounded-md border border-white/15 bg-white px-2 text-[11px] font-bold text-slate-950 outline-none placeholder:text-slate-400 focus:border-cyan-300 focus:ring-2 focus:ring-cyan-200"
      onChange={(event) => onChange(column, event.target.value)}
      placeholder="Filter"
      title={`Type to filter ${headerLabel}`}
      type="text"
      value={value}
    />
  );
}

function BillingDraftInput({
  label,
  onChange,
  type = "text",
  value
}: {
  label: string;
  onChange: (value: string) => void;
  type?: "date" | "number" | "text";
  value: string;
}) {
  return (
    <label>
      <span className="text-[10px] font-black uppercase text-slate-500">{label}</span>
      <input
        className="mt-1 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-navy-300 focus:ring-2 focus:ring-navy-100"
        min={type === "number" ? "0" : undefined}
        onChange={(event) => onChange(event.target.value)}
        type={type}
        value={value}
      />
    </label>
  );
}

function normalizeGstin(value: unknown) {
  return String(value ?? "").replace(/[^0-9a-z]/gi, "").toUpperCase();
}

function stateFromGstin(value: unknown) {
  const code = String(value ?? "").trim().slice(0, 2);
  return gstStateByCode[code] ?? "";
}

function getClientName(row: ClientRegisterRow | null) {
  return String(row?.Particulars ?? row?.name ?? "").trim();
}

function getRegistrationType(row: ClientRegisterRow | null) {
  return String(row?.["Registration Type"] ?? "").trim();
}

function ColumnOptionsPanel({
  frozenColumnKeys,
  hiddenColumnKeys,
  onApply,
  onClose,
  orderedColumns
}: {
  frozenColumnKeys: Set<string>;
  hiddenColumnKeys: Set<string>;
  onApply: (layout: ColumnLayout) => void;
  onClose: () => void;
  orderedColumns: Column[];
}) {
  const [draftOrder, setDraftOrder] = useState<string[]>(() => orderedColumns.map((column) => column.key));
  const [draftHiddenColumnKeys, setDraftHiddenColumnKeys] = useState<Set<string>>(() => new Set(hiddenColumnKeys));
  const [draftFrozenColumnKeys, setDraftFrozenColumnKeys] = useState<Set<string>>(() => new Set(frozenColumnKeys));
  const draftColumns = useMemo(
    () =>
      draftOrder
        .map((columnKey) => columnByKey.get(columnKey))
        .filter((column): column is Column => Boolean(column)),
    [draftOrder]
  );
  const visibleCount = useMemo(
    () => draftColumns.filter((column) => !draftHiddenColumnKeys.has(column.key)).length,
    [draftColumns, draftHiddenColumnKeys]
  );

  function toggleDraftColumn(column: Column) {
    setDraftHiddenColumnKeys((currentKeys) => {
      const nextKeys = new Set(currentKeys);

      if (nextKeys.has(column.key)) {
        nextKeys.delete(column.key);
      } else {
        nextKeys.add(column.key);
      }

      return nextKeys;
    });
  }

  function toggleDraftFreeze(column: Column) {
    setDraftFrozenColumnKeys((currentKeys) => {
      const nextKeys = new Set(currentKeys);
      if (nextKeys.has(column.key)) {
        nextKeys.delete(column.key);
      } else {
        nextKeys.add(column.key);
      }
      return nextKeys;
    });
  }

  function moveDraftColumn(column: Column, direction: "up" | "down") {
    setDraftOrder((currentOrder) => {
      const currentIndex = currentOrder.indexOf(column.key);

      if (currentIndex < 0) {
        return currentOrder;
      }

      const nextIndex = direction === "up" ? currentIndex - 1 : currentIndex + 1;

      if (nextIndex < 0 || nextIndex >= currentOrder.length) {
        return currentOrder;
      }

      const nextOrder = [...currentOrder];
      [nextOrder[currentIndex], nextOrder[nextIndex]] = [nextOrder[nextIndex], nextOrder[currentIndex]];
      return nextOrder;
    });
  }

  function resetDraftLayout() {
    setDraftOrder(defaultColumnOrder);
    setDraftHiddenColumnKeys(new Set());
    setDraftFrozenColumnKeys(new Set());
  }

  function saveDraftLayout() {
    onApply({
      frozenColumnKeys: Array.from(draftFrozenColumnKeys),
      hiddenColumnKeys: Array.from(draftHiddenColumnKeys),
      order: draftOrder
    });
  }

  return (
    <div className="absolute right-0 top-12 z-[900] w-[360px] overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-950 shadow-2xl">
      <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
        <div>
          <p className="text-xs font-black uppercase text-slate-950">Column Options</p>
          <p className="text-[11px] font-bold text-slate-500">{visibleCount} visible columns</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            className="inline-flex h-8 items-center rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-black uppercase text-slate-700 transition hover:bg-slate-50"
            onClick={resetDraftLayout}
            type="button"
          >
            Reset
          </button>
          <button
            aria-label="Close column options"
            className="inline-flex size-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50"
            onClick={onClose}
            type="button"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>

      <div className="max-h-[420px] overflow-y-auto p-2">
        {draftColumns.map((column, index) => {
          const isHidden = draftHiddenColumnKeys.has(column.key);

          return (
            <ColumnOptionsRow
              column={column}
              index={index}
              isFrozen={column.key === "Sno" || draftFrozenColumnKeys.has(column.key)}
              isHidden={isHidden}
              isPinLocked={column.key === "Sno"}
              key={column.key}
              onMove={moveDraftColumn}
              onToggle={toggleDraftColumn}
              onToggleFreeze={toggleDraftFreeze}
              totalColumns={draftColumns.length}
            />
          );
        })}
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 px-3 py-2">
        <button
          className="inline-flex h-9 items-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-black uppercase text-slate-700 transition hover:bg-slate-50"
          onClick={onClose}
          type="button"
        >
          Cancel
        </button>
        <button
          className="inline-flex h-9 items-center rounded-lg bg-navy-700 px-4 text-xs font-black uppercase text-white transition hover:bg-navy-800"
          onClick={saveDraftLayout}
          type="button"
        >
          Save
        </button>
      </div>
    </div>
  );
}

const ColumnOptionsRow = memo(function ColumnOptionsRow({
  column,
  index,
  isFrozen,
  isHidden,
  isPinLocked,
  onMove,
  onToggle,
  onToggleFreeze,
  totalColumns
}: {
  column: Column;
  index: number;
  isFrozen: boolean;
  isHidden: boolean;
  isPinLocked: boolean;
  onMove: (column: Column, direction: "up" | "down") => void;
  onToggle: (column: Column) => void;
  onToggleFreeze: (column: Column) => void;
  totalColumns: number;
}) {
  const label = column.group ? `${column.group} - ${column.label}` : column.label;

  return (
    <div
      className={`mb-1 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-xl border px-2 py-2 ${
        isHidden ? "border-slate-200 bg-slate-50 text-slate-500" : "border-slate-200 bg-white text-slate-950"
      }`}
    >
      <label className="flex min-w-0 cursor-pointer items-center gap-2">
        <input
          checked={!isHidden}
          className="size-4 accent-slate-950"
          onChange={() => onToggle(column)}
          type="checkbox"
        />
        <span className="min-w-0 truncate text-xs font-black" title={label}>
          {label}
        </span>
      </label>
      <div className="flex items-center gap-1">
        <button
          aria-label={isFrozen ? `Unpin ${label}` : `Pin ${label}`}
          className={`inline-flex size-7 items-center justify-center rounded-md border transition disabled:cursor-not-allowed disabled:opacity-60 ${
            isFrozen ? "border-navy-300 bg-navy-50 text-navy-700" : "border-slate-200 bg-white text-slate-400 hover:bg-slate-50"
          }`}
          disabled={isPinLocked}
          onClick={() => onToggleFreeze(column)}
          title={isPinLocked ? "Always pinned" : isFrozen ? "Unpin column" : "Pin column (freeze on left)"}
          type="button"
        >
          <Pin className={`size-3.5 ${isFrozen ? "fill-navy-200" : ""}`} />
        </button>
        <button
          aria-label={`Move ${label} up`}
          className="inline-flex size-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35"
          disabled={index === 0}
          onClick={() => onMove(column, "up")}
          type="button"
        >
          <ArrowUp className="size-3.5" />
        </button>
        <button
          aria-label={`Move ${label} down`}
          className="inline-flex size-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35"
          disabled={index === totalColumns - 1}
          onClick={() => onMove(column, "down")}
          type="button"
        >
          <ArrowDown className="size-3.5" />
        </button>
      </div>
    </div>
  );
});

function GstatMenuItem({
  checked,
  disabled,
  icon: Icon,
  label,
  onClick
}: {
  checked?: boolean;
  disabled?: boolean;
  icon: typeof FileSpreadsheet;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      <span className="flex items-center gap-2">
        <Icon className="size-4 shrink-0 text-slate-500" />
        {label}
      </span>
      {checked ? <Check className="size-4 shrink-0 text-navy-600" /> : null}
    </button>
  );
}

function findHeaderRow(rawRows: Array<Array<string | number>>) {
  // Exported sheets label the Sno column "Task Code", so accept either name
  // (and fall back to the Import Action column itself) when locating headers.
  const headerCellNames = new Set(["sno", "taskcode", "importaction"]);
  const headerIndex = rawRows.findIndex((row) =>
    row.some((value) => headerCellNames.has(normalizeHeader(String(value))))
  );

  if (headerIndex === -1) {
    throw new Error(
      "Could not find the GSTAT header row. Please make sure the Excel file has a Task Code (Sno) column."
    );
  }

  return headerIndex;
}

function createGstatImportHeaderMap(firstHeaderRow: string[], secondHeaderRow: string[]) {
  const headerMap = new Map<string, number>();
  const groupedHeaderLabels = new Set(groupedColumns.map((group) => normalizeHeader(group.label)));
  let activeGroup = "";

  firstHeaderRow.forEach((header, index) => {
    const normalizedHeader = normalizeHeader(header);
    const secondHeader = secondHeaderRow[index] ?? "";
    const normalizedSecondHeader = normalizeHeader(secondHeader);

    if (normalizedHeader) {
      headerMap.set(normalizedHeader, index);
      activeGroup = groupedHeaderLabels.has(normalizedHeader) ? header : "";
    }

    if (normalizedSecondHeader) {
      headerMap.set(normalizedSecondHeader, index);

      if (activeGroup) {
        headerMap.set(normalizeHeader(`${activeGroup} ${secondHeader}`), index);
      }
    }
  });

  return headerMap;
}

// Alternate spellings seen in older exports and hand-edited sheets, keyed by
// column key, listed as normalizeHeader() output.
const importHeaderAliases: Record<string, string[]> = {
  "Acknowledgment No.": ["acknowledgementno", "acknowledgmentnumber", "acknowledgementnumber"]
};

function getColumnImportSourceIndex(headerMap: Map<string, number>, column: Column) {
  const aliasIndex = (importHeaderAliases[column.key] ?? []).reduce<number | undefined>(
    (found, alias) => found ?? headerMap.get(alias),
    undefined
  );

  return headerMap.get(normalizeHeader(column.key)) ?? headerMap.get(normalizeHeader(column.label)) ?? aliasIndex;
}

function normalizeImportAction(value: unknown) {
  const action = String(value ?? "").trim().toLowerCase();

  if (action === "update") {
    return "Update";
  }

  if (action === "delete") {
    return "Delete";
  }

  return "Add";
}

function findMatchingGstatImportRow(currentRows: AppealRow[], incomingRow: AppealRow) {
  if (incomingRow.id) {
    const matchedById = currentRows.find((row) => row.id === incomingRow.id);

    if (matchedById) {
      return matchedById;
    }
  }

  const incomingRowNumber = Number(incomingRow.row_number ?? incomingRow.data.Sno);

  if (!Number.isFinite(incomingRowNumber) || incomingRowNumber <= 0) {
    return null;
  }

  return currentRows.find((row) => Number(row.row_number ?? row.data.Sno) === incomingRowNumber) ?? null;
}

function getChangedGstatImportData(
  existingData: RowData,
  importedData: RowData,
  importedColumnKeys: Set<string>
) {
  return columns.reduce<RowData>((changedData, column) => {
    if (column.key === "Sno" || !importedColumnKeys.has(column.key)) {
      return changedData;
    }

    const existingValue = normalizeGstatImportCellValue(existingData[column.key], column);
    const importedValue = normalizeGstatImportCellValue(importedData[column.key], column);

    if (existingValue !== importedValue) {
      changedData[column.key] = importedData[column.key] ?? "";
    }

    return changedData;
  }, {});
}

function normalizeGstatImportCellValue(value: string | number | undefined, column: Column) {
  if (dateFields.has(column.key)) {
    return normalizeDateValue(value);
  }

  return String(value ?? "").trim().replace(/\r\n/g, "\n");
}

function normalizeHeader(value: string) {
  return value.replace(/[^0-9a-z]/gi, "").toLowerCase();
}

function addImportActionDropdown(worksheet: XLSX.WorkSheet, rowCount: number) {
  const worksheetWithValidation = worksheet as XLSX.WorkSheet & {
    "!dataValidation"?: Array<Record<string, unknown>>;
  };

  worksheetWithValidation["!dataValidation"] = [
    {
      allowBlank: false,
      formula1: `"${importActionOptions.join(",")}"`,
      sqref: `A3:A${Math.max(rowCount + 2, 3)}`,
      type: "list"
    }
  ];
}
