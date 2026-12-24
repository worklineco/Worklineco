"use client";

import { ArrowDown, ArrowUp, Bookmark, CalendarDays, Check, ChevronDown, CircleDot, Star, Download, Filter, History, ListChecks, Menu, Pencil, Pin, Plus, ReceiptText, RotateCcw, Scale, Search, Settings2, Trash2, Upload, Workflow, X } from "lucide-react";
import Link from "next/link";
import type { ComponentType, PointerEvent as ReactPointerEvent } from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { filterOptionHighlightClass, useFilterMenuKeys } from "@/components/shared/filter-menu-keys";
import * as XLSX from "xlsx-js-style";
import { clearCached, getCached, setCached } from "@/lib/data-cache";
import { downloadImportTemplate } from "@/lib/import-template";
import { pushUndo } from "@/components/shared/undo";
import { LoadingIndicator } from "@/components/shared/loading-indicator";
import { downloadTaskEngagementLetter, pickTeam03FormatId } from "@/lib/engagement-letters";
import { useRegisterEditAccess, viewOnlyRegisterMessage as sharedViewOnlyRegisterMessage } from "@/lib/use-register-access";
import { isSamePersonName, normalizePersonName } from "@/lib/person-name";
import {
  classifyPendencyKind,
  dueSoonCutoffKey,
  isDueThisMonth,
  isPendingMatter,
  isPersonalHearingTask,
  pendencyDueState,
  pendencyKinds,
  pendencyKindShortLabels,
  pendencyUrgency,
  teamFocusEmptyLabel,
  todayKey,
  type PendencyKind
} from "@/lib/pendency";
import { ViewOnlyAccessDialog } from "@/components/shared/view-only-access-dialog";

type TaskLineColumn = {
  key: string;
  label: string;
  type?: "date" | "money" | "number" | "select" | "text";
  width: number;
};
type TaskLineRow = Record<string, string>;
type BillingDraft = {
  client: string;
  group_name: string;
  gstin: string;
  include_ope_in_fees: string;
  matter_description: string;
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
  task_code: string;
  voucher_type: string;
};
type ClientRegisterRow = Record<string, string | number>;
type TaskLineColumnLayout = { frozenColumnKeys: string[]; hiddenColumnKeys: string[]; order: string[] };
type TaskLineViewConfig = {
  activeColumnGroup?: string;
  columnFilters?: Record<string, string>;
  dueColorFilter?: string[];
  dueRange?: { end: string; preset: string; start: string };
  layout?: Partial<TaskLineColumnLayout>;
  search?: string;
  sortState?: { dir: "asc" | "desc"; key: string } | null;
  statusFilter?: string;
  valueFilters?: Record<string, string[]>;
};
type TaskLineSavedView = { config: TaskLineViewConfig; id: string; is_default?: boolean; name: string };
type TaskLineAuditLog = {
  action: string;
  actorName?: string;
  createdAt: string;
  entityId?: string;
  field?: string;
  id: string;
  newValue?: string;
  oldValue?: string;
  rowLabel?: string;
  taskCode?: string;
};
type TaskLineView = "audit" | "register";
type GstatLinkPreview = {
  arn: string;
  dueDate: string;
  entityName: string;
  fy: string;
  id: string;
  nextHearingDate: string;
  oiaNo: string;
  personHandling: string;
  stateName: string;
  status: string;
  taskCode: string;
};

const importActionColumn = "Import Action";
const importActionOptions = ["Add", "Update", "Delete"];
// Sheet-protection password for the downloaded import template.
const importTemplatePassword = "SJS@WORKLINE";
const taskLineImportBatchSize = 250;
const taskLineImportConcurrency = 2;
const taskLineImportMaxAttempts = 3;
const taskLineImportRequestTimeoutMs = 90_000;
const taskLineImportRetryDelayMs = 1_000;
const taskLinePageSize = 200;
const taskLineColumnGroups: { columns: string[] | null; key: string; label: string }[] = [
  { key: "core", label: "Core", columns: ["team", "task_code", "name", "resource", "entity_group", "entity", "state_name", "task", "due_date", "target_date", "reminder_days", "stage", "status_open_close", "remarks", "document_link"] },
  { key: "legal", label: "Legal / Order", columns: ["task_code", "name", "entity", "task", "ref_date", "ref_no", "period", "section", "issue", "refer_other_task", "appeal_no", "order_type", "court_location", "engaged_counsel", "printing", "due_date", "reminder_days", "stage"] },
  { key: "billing", label: "Billing / Fees", columns: ["task_code", "name", "entity", "gstin", "task", "billable", "billing_status", "total_agreed_fee", "amount_raised", "amount_realised", "counsel_fee", "referral_fee", "fee_comments", "reminder_days"] },
  { key: "all", label: "All", columns: null }
];

const taskLineFormSections: { columns: string[]; key: string; label: string }[] = [
  { key: "core", label: "Core", columns: ["team", "name", "resource", "entity_group", "entity", "state_name", "gstin", "task", "gstat_task_code", "due_date", "target_date", "reminder_days", "stage", "status_open_close", "billable", "remarks", "document_link"] },
  { key: "legal", label: "Legal / Order", columns: ["ref_date", "ref_no", "period", "section", "issue", "refer_other_task", "appeal_no", "order_type", "court_location", "engaged_counsel", "printing"] },
  { key: "billing", label: "Billing / Fees", columns: ["billing_status", "total_agreed_fee", "amount_raised", "amount_realised", "counsel_fee", "referral_fee", "fee_comments"] },
  { key: "other", label: "Other", columns: ["any_other", "any_other_1"] }
];
const requiredTaskLineFormKeys = ["team", "entity_group", "entity", "state_name", "task", "due_date", "stage", "status_open_close", "billable", "document_link", "total_agreed_fee", "fee_comments"];
const taskLineColumnLayoutStorageKey = "workline:taskline-column-layout:v5";
const billingClientRowsCacheKey = "client-records:billing-lookup:v1";
const taskLineColumnWidthsStorageKey = "workline:taskline-column-widths:v1";
const minimumTaskLineColumnWidth = 80;
const maximumTaskLineColumnWidth = 600;
const actionColumnWidth = 92;
const actionColumnKey = "__actions";
const taskLineColumns: TaskLineColumn[] = [
  { key: "team", label: "Team", width: 96 },
  { key: "register_name", label: "Register", width: 130 },
  { key: "task_code", label: "Task Code", width: 176 },
  { key: "name", label: "Name", width: 260 },
  { key: "resource", label: "Resource", width: 260 },
  { key: "entity_group", label: "Entity Group", width: 150 },
  { key: "entity", label: "Entity", width: 240 },
  { key: "state_name", label: "State Name", width: 130 },
  { key: "gstin", label: "GSTIN", width: 170 },
  { key: "task", label: "Task", width: 210 },
  { key: "due_date", label: "Due Date", type: "date", width: 128 },
  { key: "target_date", label: "Target Date", type: "date", width: 132 },
  { key: "stage", label: "Stage", width: 132 },
  { key: "status_open_close", label: "Status Open/Close", type: "select", width: 112 },
  { key: "billable", label: "Billable", type: "select", width: 108 },
  { key: "remarks", label: "Remarks", width: 200 },
  { key: "document_link", label: "Document Link", width: 220 },
  { key: "reminder_days", label: "Reminder Days", type: "number", width: 130 },
  { key: "ref_date", label: "Order/SCN,etc. Ref. Date", type: "date", width: 180 },
  { key: "ref_no", label: "Order/SCN,etc. Ref. No", width: 180 },
  { key: "period", label: "Period", width: 140 },
  { key: "section", label: "Section (73/74/75)", width: 145 },
  { key: "issue", label: "Issue", width: 200 },
  { key: "refer_other_task", label: "Case ID", width: 170 },
  { key: "appeal_no", label: "Appeal No.", width: 150 },
  { key: "order_type", label: "Order Type", width: 150 },
  { key: "court_location", label: "Court Location", width: 170 },
  { key: "engaged_counsel", label: "Engaged Counsel", width: 180 },
  { key: "printing", label: "Printing", width: 120 },
  { key: "billing_status", label: "Billing Status", width: 160 },
  { key: "total_agreed_fee", label: "Total Agreed Fee", type: "money", width: 165 },
  { key: "amount_raised", label: "Amount Raised", type: "money", width: 150 },
  { key: "amount_realised", label: "Amount Realised", type: "money", width: 165 },
  { key: "counsel_fee", label: "Counsel Fee", type: "money", width: 145 },
  { key: "referral_fee", label: "Referral Fee", type: "money", width: 145 },
  { key: "fee_comments", label: "Fee Comments", width: 210 },
  { key: "any_other", label: "Any Other", width: 160 },
  { key: "any_other_1", label: "Any Other 1", width: 160 }
];

const taskLineColumnByKey = new Map(taskLineColumns.map((column) => [column.key, column]));
const importTaskLineColumns = taskLineColumns.filter((column) => column.key !== "register_name");
const combinedRegisterReadOnlyMessage = "The TaskLine overview is read-only. Open Litigation, Non-Litigation, GSTAT, CESTAT or High Court to add or edit rows.";
const taskLineFormColumnByKey = new Map<string, TaskLineColumn>([
  ...taskLineColumns.map((column) => [column.key, column] as [string, TaskLineColumn]),
  ["gstat_task_code", { key: "gstat_task_code", label: "GSTAT Task Code", width: 150 }]
]);
const defaultTaskLineColumnOrder = taskLineColumns.map((column) => column.key);
const statusOptions = ["Open", "Close"];
const billableOptions = ["Yes", "No", "Retainership"];
const showBillablesSnoozeKey = "workline:taskline-billables-snooze";
// Stages that keep a task OUT of billing: a blank stage or any of these means
// the work is not billable yet - unless the task's Status is Close/Closed,
// which always makes it part of billing.
const billableExcludedStages = new Set(["", "adjourned", "cancelled", "on hold", "open", "pending for review"]);
// A "pending billable" task: billable = Yes, task code starts with "W", the
// stage/status passes the billing conditions above, and it is NOT yet in the
// Billing register.
function isPendingBillableRow(row: TaskLineRow, billedCodes: Map<string, string>) {
  // Billable counts as "Yes" or blank (blank shows as "Select" in the grid).
  // Only explicit "No" / "Retainership" are excluded.
  const billable = text(row.billable).toLowerCase();
  if (billable === "no" || billable === "retainership") {
    return false;
  }
  const code = text(row.task_code).trim();
  if (!code || code[0].toLowerCase() !== "w") {
    return false;
  }
  const stage = text(row.stage).trim().toLowerCase();
  const status = text(row.status_open_close).trim().toLowerCase();
  const done = status === "close" || status === "closed" || !billableExcludedStages.has(stage);
  if (!done) {
    return false;
  }
  return !billedCodes.has(code.toUpperCase());
}
type TeamMemberLite = { designation: string; joining_date: string; leaving_date: string; name: string; team: string; teams: string[] };

// A member belongs to their primary team plus any secondary teams, and shows
// in the dropdowns of every one of them.
function memberTeamList(member: TeamMemberLite) {
  return member.teams.length ? member.teams : [member.team];
}
type EntityMasterOption = { entity: string; group: string; gstin: string; state: string };
const emptyOptions: string[] = [];
const teamOptions = ["Team-02", "Team-03", "Team-04", "Team-05", "Team-06", "Team-08"];
const gstinStateOptions = [
  ["01", "Jammu and Kashmir"], ["02", "Himachal Pradesh"], ["03", "Punjab"], ["04", "Chandigarh"],
  ["05", "Uttarakhand"], ["06", "Haryana"], ["07", "Delhi"], ["08", "Rajasthan"], ["09", "Uttar Pradesh"],
  ["10", "Bihar"], ["11", "Sikkim"], ["12", "Arunachal Pradesh"], ["13", "Nagaland"], ["14", "Manipur"],
  ["15", "Mizoram"], ["16", "Tripura"], ["17", "Meghalaya"], ["18", "Assam"], ["19", "West Bengal"],
  ["20", "Jharkhand"], ["21", "Odisha"], ["22", "Chhattisgarh"], ["23", "Madhya Pradesh"], ["24", "Gujarat"],
  ["26", "Dadra and Nagar Haveli and Daman and Diu"], ["27", "Maharashtra"], ["29", "Karnataka"], ["30", "Goa"],
  ["31", "Lakshadweep"], ["32", "Kerala"], ["33", "Tamil Nadu"], ["34", "Puducherry"],
  ["35", "Andaman and Nicobar Islands"], ["36", "Telangana"], ["37", "Andhra Pradesh"], ["38", "Ladakh"],
  ["97", "Other Territory"]
] as const;
const financialPeriodOptions = getFinancialPeriodOptions();
const billingVoucherOptions = ["Proforma Invoice", "Tax Invoice", "Debit Note", "Credit Note"];

function teamMatchKey(value: string) {
  const digits = String(value ?? "").match(/\d+/);
  if (digits) {
    return String(parseInt(digits[0], 10));
  }
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isArticleDesignation(value: string) {
  return String(value ?? "").toLowerCase().includes("article");
}

function canonicalTaskLineName(value: unknown) {
  const current = String(value ?? "").trim();
  return normalizePersonName(current) === "shuchi sethi" ? "Shuchi Sethi" : current;
}

function canonicalizeTaskLineRowName(row: TaskLineRow): TaskLineRow {
  const canonicalName = canonicalTaskLineName(row.name);
  return canonicalName === row.name ? row : { ...row, name: canonicalName };
}

// Map a stored cell value to the canonical member option it matches (by
// normalised name), so an older stored name renders as the real member instead
// of showing up as a separate duplicate entry in the dropdown.
function resolvePersonOption(current: string, options: readonly string[]) {
  const canonicalCurrent = canonicalTaskLineName(current);
  if (!canonicalCurrent || options.includes(canonicalCurrent)) {
    return canonicalCurrent;
  }
  const key = normalizePersonName(canonicalCurrent);
  if (!key) {
    return canonicalCurrent;
  }
  return options.find((option) => normalizePersonName(option) === key) ?? canonicalCurrent;
}

function taskLineMemberLeavingDate(designation: string, joiningDate: string): string {
  if (designation.trim().toLowerCase() !== "article assistant" || !joiningDate) {
    return "";
  }
  const start = new Date(joiningDate);
  if (Number.isNaN(start.getTime())) {
    return "";
  }
  const leaving = new Date(start);
  leaving.setUTCDate(leaving.getUTCDate() + 730);
  return leaving.toISOString();
}

function isTaskLineMemberActive(member: { designation: string; joining_date: string; leaving_date?: string }): boolean {
  // An explicit Leaving Date on the Teams register always wins over the
  // implied two-year articleship window (which can misfire on a wrongly
  // entered joining date and silently drop the member from dropdowns).
  const leaving = text(member.leaving_date) || taskLineMemberLeavingDate(member.designation, member.joining_date);
  if (!leaving) {
    return true;
  }
  const leavingTime = new Date(leaving).getTime();
  if (Number.isNaN(leavingTime)) {
    return true;
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return leavingTime >= today.getTime();
}

function isPartnerDesignation(value: string) {
  return String(value ?? "").toLowerCase().includes("partner");
}
const defaultRows = Array.from({ length: 8 }, (_, index) => createEmptyRow(`initial-${index + 1}`));

type TaskLineRegisterProps = {
  registerKey?: "all" | "cestat" | "high_court" | "non_litigation" | "taskline";
  registerName?: string;
  fillAvailableHeight?: boolean;
};

export function TaskLineRegister({ registerKey = "taskline", registerName = "TaskLine", fillAvailableHeight = false }: TaskLineRegisterProps) {
  const isCombinedView = registerKey === "all";
  const hiddenColumnGroupKeys = useMemo(
    () => new Set(isCombinedView || registerKey === "non_litigation" ? ["legal"] : []),
    [isCombinedView, registerKey]
  );
  const visibleColumnGroups = useMemo(() => taskLineColumnGroups.filter((group) => !hiddenColumnGroupKeys.has(group.key)), [hiddenColumnGroupKeys]);
  const taskLineRowsCacheKey = `${registerKey}:rows:${isCombinedView ? "v2" : "v1"}`;
  const taskLineApiPath = `/api/taskline?register=${encodeURIComponent(registerKey)}`;
  const taskLineApiQuery = (query: string) => `${taskLineApiPath}&${query}`;
  const registerAccess = useRegisterEditAccess();
  const readOnlyRef = useRef(false);
  const canEditRegisterRef = isCombinedView ? readOnlyRef : registerAccess.canEditRegisterRef;
  // Row deletion is for Senior Managers and Partners only, and never on the
  // read-only combined overview.
  const canDeleteRows = !isCombinedView && registerAccess.canDeleteRegister;
  const viewOnlyRegisterMessage = isCombinedView ? combinedRegisterReadOnlyMessage : sharedViewOnlyRegisterMessage;
  const [isViewOnlyDialogOpen, setIsViewOnlyDialogOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  // Rows kept on screen while you edit them, so a cell edit that no longer
  // matches an active filter does not make the row vanish mid-typing. Cleared
  // whenever the filters/search/sort change or the data reloads.
  const [stickyRowIds, setStickyRowIds] = useState<Set<string>>(() => new Set());
  const [sortState, setSortState] = useState<{ dir: "asc" | "desc"; key: string } | null>(null);
  const [valueFilters, setValueFilters] = useState<Record<string, string[]>>({});
  const [openFilterKey, setOpenFilterKey] = useState<string | null>(null);
  const [filterDraft, setFilterDraft] = useState<string[]>([]);
  const [filterSearch, setFilterSearch] = useState("");
  const [openColumnOptions, setOpenColumnOptions] = useState<string[]>([]);
  const [isFilterOptionsLoading, setIsFilterOptionsLoading] = useState(false);
  const [filterMenuPos, setFilterMenuPos] = useState<{ left: number; maxHeight: number; top: number } | null>(null);
  const [dueColorFilter, setDueColorFilter] = useState<string[]>([]);
  const [columnOrder, setColumnOrder] = useState(() => getSavedTaskLineColumnLayout().order);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(getSavedTaskLineColumnWidths);
  const [auditLogs, setAuditLogs] = useState<TaskLineAuditLog[]>([]);
  const [selectedAuditRow, setSelectedAuditRow] = useState<TaskLineRow | null>(null);
  const [isAuditLoading, setIsAuditLoading] = useState(false);
  const [formDraft, setFormDraft] = useState<TaskLineRow | null>(null);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<Set<string>>(() => new Set(getSavedTaskLineColumnLayout().hiddenColumnKeys));
  const [frozenColumnKeys, setFrozenColumnKeys] = useState<Set<string>>(() => new Set(getSavedTaskLineColumnLayout().frozenColumnKeys));
  const [isColumnOptionsOpen, setIsColumnOptionsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [billingDraft, setBillingDraft] = useState<BillingDraft | null>(null);
  const [billingDuplicateNotice, setBillingDuplicateNotice] = useState<{ code: string; date: string } | null>(null);
  const billingClientRowsFetchRef = useRef<Promise<ClientRegisterRow[]> | null>(null);
  const [billingFieldErrorsVisible, setBillingFieldErrorsVisible] = useState(false);
  const [billableBreakdown, setBillableBreakdown] = useState<{ items: [string, number][]; loading: boolean } | null>(null);
  const [billingMessage, setBillingMessage] = useState("");
  const [isSavingBilling, setIsSavingBilling] = useState(false);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [rows, setRows] = useState<TaskLineRow[]>([]);
  const [gstatDetailsModal, setGstatDetailsModal] = useState<{ appealId: string; taskCode: string } | null>(null);
  const [activeColumnGroup, setActiveColumnGroup] = useState("core");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [showBillablesOnly, setShowBillablesOnly] = useState(false);
  const [billedTaskCodes, setBilledTaskCodes] = useState<Map<string, string>>(() => new Map());
  const [billableReminderOpen, setBillableReminderOpen] = useState(false);
  const billableReminderShownRef = useRef(false);
  const [dueRange, setDueRange] = useState<{ end: string; preset: string; start: string }>({ end: "", preset: "", start: "" });
  const [isDateRangeOpen, setIsDateRangeOpen] = useState(false);
  const [savedViews, setSavedViews] = useState<TaskLineSavedView[]>([]);
  const [isViewsOpen, setIsViewsOpen] = useState(false);
  const [viewNameDraft, setViewNameDraft] = useState("");
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [tablePage, setTablePage] = useState(1);
  const [pendencyFocus, setPendencyFocus] = useState<PendencyFocus | null>(null);
  const [viewMode, setViewMode] = useState<TaskLineView>("register");
  const [taskMasters, setTaskMasters] = useState<{ id: string; name: string }[]>([]);
  const [isMasterOpen, setIsMasterOpen] = useState(false);
  const [isToolbarMenuOpen, setIsToolbarMenuOpen] = useState(false);
  const [masterMessage, setMasterMessage] = useState("");
  const taskMasterNames = useMemo(() => taskMasters.map((master) => master.name), [taskMasters]);
  const [stageMasters, setStageMasters] = useState<{ id: string; name: string }[]>([]);
  const [stageMasterMessage, setStageMasterMessage] = useState("");
  const [masterKind, setMasterKind] = useState<"stage" | "task">("task");
  const [isMasterSubmenuOpen, setIsMasterSubmenuOpen] = useState(false);
  const stageMasterNames = useMemo(
    () => Array.from(new Set([...stageMasters.map((master) => master.name), "Pending for review"])),
    [stageMasters]
  );
  const [stageMastersFetched, setStageMastersFetched] = useState(false);
  const stageSeedDoneRef = useRef(false);
  const [teamMembers, setTeamMembers] = useState<TeamMemberLite[]>([]);
  const [currentUserTeam, setCurrentUserTeam] = useState("");
  const [entityMasters, setEntityMasters] = useState<EntityMasterOption[]>([]);
  const rowsRef = useRef<TaskLineRow[]>([]);
  const taskLineRequestIdRef = useRef(0);
  const fullRowsCacheRef = useRef<TaskLineRow[] | null>(null);
  const filterOptionsRequestIdRef = useRef(0);
  const queryEffectReadyRef = useRef(false);
  const taskMastersRequestedRef = useRef(false);
  const stageMastersRequestedRef = useRef(false);
  const teamMembersRequestedRef = useRef(false);
  const entityMastersRequestedRef = useRef(false);
  const entityGroupByName = useMemo(
    () => new Map(entityMasters.map((option) => [normalizeOptionKey(option.entity), option.group])),
    [entityMasters]
  );
  const entityDetailByGstin = useMemo(() => {
    const map = new Map<string, { entity: string; group: string; state: string }>();
    for (const option of entityMasters) {
      const key = text(option.gstin).toUpperCase();
      if (key) {
        map.set(key, { entity: option.entity, group: option.group, state: option.state });
      }
    }
    return map;
  }, [entityMasters]);
  const entityOptions = useMemo(() => entityMasters.map((option) => option.entity), [entityMasters]);
  const sectionOptions = useMemo(() => uniqueSortedValues(rows.map((row) => row.section)), [rows]);
  const teamNameOptions = useMemo(() => {
    const partners = teamMembers
      .filter((member) => isPartnerDesignation(member.designation) && isTaskLineMemberActive(member))
      .map((member) => canonicalTaskLineName(member.name))
      .filter(Boolean);
    const byTeam = new Map<string, string[]>();
    for (const member of teamMembers) {
      if (isArticleDesignation(member.designation) || !isTaskLineMemberActive(member)) {
        continue;
      }
      for (const memberTeam of memberTeamList(member)) {
        const key = teamMatchKey(memberTeam);
        const list = byTeam.get(key) ?? [];
        list.push(canonicalTaskLineName(member.name));
        byTeam.set(key, list);
      }
    }
    const team03Key = teamMatchKey("Team 03");
    byTeam.set(team03Key, [...(byTeam.get(team03Key) ?? []), "Sourabh Chhipa", "Mohit Gupta"]);
    const map = new Map<string, string[]>();
    for (const [key, names] of byTeam) {
      map.set(key, Array.from(new Set([...names, ...partners].filter(Boolean))));
    }
    return { map, partnersOnly: Array.from(new Set(partners)) };
  }, [teamMembers]);
  const teamResourceOptions = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const member of teamMembers) {
      if (!isArticleDesignation(member.designation) || !isTaskLineMemberActive(member)) {
        continue;
      }
      for (const memberTeam of memberTeamList(member)) {
        const key = teamMatchKey(memberTeam);
        const list = map.get(key) ?? [];
        list.push(member.name.trim());
        map.set(key, list);
      }
    }
    for (const [key, names] of map) {
      map.set(key, Array.from(new Set(names.filter(Boolean))));
    }
    return map;
  }, [teamMembers]);
  const nameOptionsForTeam = useCallback(
    (team: string) => teamNameOptions.map.get(teamMatchKey(team)) ?? teamNameOptions.partnersOnly,
    [teamNameOptions]
  );
  const resourceOptionsForTeam = useCallback(
    (team: string) => teamResourceOptions.get(teamMatchKey(team)) ?? emptyOptions,
    [teamResourceOptions]
  );

  const orderedColumns = useMemo(
    () => columnOrder
      .map((key) => taskLineColumnByKey.get(key))
      .filter((column): column is TaskLineColumn => Boolean(column))
      .map((column) => ({ ...column, width: columnWidths[column.key] ?? column.width })),
    [columnOrder, columnWidths]
  );
  const activeGroupColumnSet = useMemo(() => {
    const group = taskLineColumnGroups.find((item) => item.key === activeColumnGroup);
    return group?.columns ? new Set(isCombinedView ? ["register_name", ...group.columns] : group.columns) : null;
  }, [activeColumnGroup, isCombinedView]);
  const visibleColumns = useMemo(() => {
    const columns = orderedColumns.filter(
      (column) =>
        (column.key !== "register_name" || isCombinedView) &&
        !hiddenColumnKeys.has(column.key) &&
        (!activeGroupColumnSet || activeGroupColumnSet.has(column.key))
    );
    if (!isCombinedView) return columns;
    const registerColumn = columns.find((column) => column.key === "register_name");
    if (!registerColumn) return columns;
    const rest = columns.filter((column) => column.key !== "register_name");
    const teamIndex = rest.findIndex((column) => column.key === "team");
    rest.splice(teamIndex + 1, 0, registerColumn);
    return rest;
  }, [activeGroupColumnSet, hiddenColumnKeys, isCombinedView, orderedColumns]
  );
  const actionColumnHidden = hiddenColumnKeys.has(actionColumnKey);
  const actionColumnFrozen = frozenColumnKeys.has(actionColumnKey);
  const tableWidth = useMemo(() => (actionColumnHidden ? 0 : actionColumnWidth) + visibleColumns.reduce((total, column) => total + column.width, 0), [actionColumnHidden, visibleColumns]);
  const frozenLefts = useMemo(() => {
    const lefts = new Map<string, number>();
    let acc = actionColumnFrozen && !actionColumnHidden ? actionColumnWidth : 0;
    for (const column of visibleColumns) {
      if (frozenColumnKeys.has(column.key)) {
        lefts.set(column.key, acc);
        acc += column.width;
      }
    }
    return lefts;
  }, [actionColumnFrozen, actionColumnHidden, frozenColumnKeys, visibleColumns]);

  function frozenInfo(key: string) {
    return { isFrozen: frozenColumnKeys.has(key), left: frozenLefts.get(key) ?? 0 };
  }

  function startColumnResize(event: ReactPointerEvent<HTMLButtonElement>, column: TaskLineColumn) {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = column.width;
    let resizedWidth = startWidth;

    function handlePointerMove(pointerEvent: PointerEvent) {
      resizedWidth = Math.min(
        maximumTaskLineColumnWidth,
        Math.max(minimumTaskLineColumnWidth, startWidth + pointerEvent.clientX - startX)
      );
      setColumnWidths((current) => ({ ...current, [column.key]: resizedWidth }));
    }

    function handlePointerUp() {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setColumnWidths((current) => {
        const next = { ...current, [column.key]: resizedWidth };
        saveTaskLineColumnWidths(next);
        return next;
      });
    }

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, { once: true });
  }

  function resetColumnWidth(column: TaskLineColumn) {
    setColumnWidths((current) => {
      const next = { ...current };
      delete next[column.key];
      saveTaskLineColumnWidths(next);
      return next;
    });
  }
  // Keep Entity Group in sync with Client Records: whenever an entity maps to a
  // group in the current masters, use that group (so editing a client record's
  // group is reflected in TaskLine immediately, and blank groups get filled).
  const resolvedRows = useMemo(() => {
    if (!entityGroupByName.size) {
      return rows;
    }
    return rows.map((row) => {
      const key = normalizeOptionKey(row.entity);
      const group = key ? entityGroupByName.get(key) : undefined;
      if (group && text(group) !== text(row.entity_group)) {
        return { ...row, entity_group: group };
      }
      return row;
    });
  }, [rows, entityGroupByName]);
  const focusedRows = useMemo(
    () => (pendencyFocus ? resolvedRows.filter((row) => matchesPendencyFocus(row, pendencyFocus)) : resolvedRows),
    [pendencyFocus, resolvedRows]
  );
  const pendingBillableCount = useMemo(
    () => resolvedRows.filter((row) => isPendingBillableRow(row, billedTaskCodes)).length,
    [resolvedRows, billedTaskCodes]
  );
  const scopedRows = useMemo(
    () => (showBillablesOnly ? focusedRows.filter((row) => isPendingBillableRow(row, billedTaskCodes)) : focusedRows),
    [showBillablesOnly, focusedRows, billedTaskCodes]
  );
  const filteredRows = useMemo(
    () => applyTaskLineFilters(scopedRows, {
      columnFilters,
      dueColorFilter,
      dueRange,
      keepIds: stickyRowIds,
      search,
      sortState,
      statusFilter,
      valueFilters
    }),
    [scopedRows, columnFilters, dueColorFilter, dueRange, stickyRowIds, search, sortState, statusFilter, valueFilters]
  );
  useEffect(() => {
    // Changing any filter, the search, or the sort re-queries the view, so the
    // "keep visible while editing" pins are dropped and the new filter applies
    // cleanly.
    setStickyRowIds((current) => (current.size ? new Set<string>() : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnFilters, valueFilters, search, statusFilter, dueColorFilter, dueRange, sortState]);
  const hasActiveColumnFilters = Object.values(columnFilters).some((value) => value.trim());
  const hasActiveDataQuery = Boolean(
    search.trim() ||
    statusFilter ||
    sortState ||
    hasActiveColumnFilters ||
    dueColorFilter.length ||
    dueRange.preset ||
    Object.values(valueFilters).some((values) => values.length)
  );
  const taskLineQueryString = useMemo(
    () => buildTaskLineQueryString(visibleColumns, {
      columnFilters,
      dueColorFilter,
      search,
      sortState,
      statusFilter,
      valueFilters
    }) + "|due:" + JSON.stringify(dueRange),
    [columnFilters, dueColorFilter, dueRange, search, sortState, statusFilter, valueFilters, visibleColumns]
  );
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / taskLinePageSize));
  const pagedRows = useMemo(() => {
    const startIndex = (tablePage - 1) * taskLinePageSize;
    return filteredRows.slice(startIndex, startIndex + taskLinePageSize);
  }, [filteredRows, tablePage]);

  useEffect(() => {
    // Deep link from the partner dashboard:
    // /taskline?pendency=1&team=..&kind=..&due=..
    // It must show exactly the matters counted there, so it takes precedence
    // over the user's default saved view instead of stacking on top of it.
    const focus = readPendencyFocus(window.location.search);

    if (focus) {
      setPendencyFocus(focus);
      // Newest due date first, so the most recent deadlines lead and rows with
      // no due date fall to the bottom.
      setSortState({ dir: "desc", key: "due_date" });
      window.history.replaceState(null, "", window.location.pathname);
    }

    void loadAllTaskLine();
    void loadViews(!focus);
    // Warm the Client Records cache so the push-to-billing form fills instantly.
    void loadBillingClientRows(true);

    fetch(taskLineApiQuery("view=billed-codes"), { cache: "no-store", credentials: "include" })
      .then((response) => (response.ok ? response.json() : { taskCodes: [] }))
      .then((data) => {
        const billedOn = (data?.billedOn ?? {}) as Record<string, string>;
        setBilledTaskCodes(
          new Map(((data?.taskCodes ?? []) as string[]).map((code) => {
            const key = String(code).toUpperCase();
            return [key, String(billedOn[key] ?? "")] as const;
          }))
        );
      })
      .catch(() => undefined);
  }, []);

  // Show the pending-billables reminder once per session (unless snoozed).
  useEffect(() => {
    if (billableReminderShownRef.current || pendingBillableCount <= 0) {
      return;
    }
    const snoozeUntil = Number(window.localStorage.getItem(showBillablesSnoozeKey) ?? 0);
    if (Number.isFinite(snoozeUntil) && Date.now() < snoozeUntil) {
      return;
    }
    billableReminderShownRef.current = true;
    setBillableReminderOpen(true);
  }, [pendingBillableCount]);

  useEffect(() => {
    if (!gstatDetailsModal) {
      return;
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setGstatDetailsModal(null);
      }
    }

    function closeFromEmbeddedGstat(event: MessageEvent) {
      if (event.origin === window.location.origin && event.data === "workline:gstat-popup:close") {
        setGstatDetailsModal(null);
      }
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("message", closeFromEmbeddedGstat);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("message", closeFromEmbeddedGstat);
    };
  }, [gstatDetailsModal]);

  useEffect(() => {
    const entity = text(formDraft?.entity);
    if (!entity || text(formDraft?.entity_group)) {
      return;
    }
    const group = entityGroupByName.get(normalizeOptionKey(entity));
    if (group) {
      setFormDraft((current) => (current ? { ...current, entity_group: group } : current));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formDraft?.entity, entityGroupByName]);

  useEffect(() => {
    const gstin = text(formDraft?.gstin).toUpperCase();
    if (!gstin) {
      return;
    }
    const detail = entityDetailByGstin.get(gstin);
    if (!detail) {
      return;
    }
    setFormDraft((current) => {
      if (!current) return current;
      if (current.entity === detail.entity && current.entity_group === detail.group && current.state_name === detail.state) {
        return current;
      }
      return { ...current, entity: detail.entity, entity_group: detail.group, state_name: detail.state };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formDraft?.gstin, entityDetailByGstin]);

  useEffect(() => {
    if (!queryEffectReadyRef.current) {
      queryEffectReadyRef.current = true;
      return;
    }

    setTablePage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskLineQueryString]);

  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  useEffect(() => {
    if (stageSeedDoneRef.current || !stageMastersFetched || !rows.length) {
      return;
    }
    stageSeedDoneRef.current = true;
    if (stageMasters.length) {
      return;
    }
    const unique = Array.from(new Set(rows.map((row) => text(row.stage).trim()).filter(Boolean)));
    if (unique.length) {
      void seedStageMasters(unique);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, stageMasters, stageMastersFetched]);

  useEffect(() => {
    const nextPage = Math.min(tablePage, pageCount);
    if (nextPage !== tablePage) {
      setTablePage(nextPage);
    }
  }, [pageCount, tablePage]);

  const visibleFilterOptions = useMemo(() => {
    const query = filterSearch.trim().toLowerCase();
    return query ? openColumnOptions.filter((value) => value.toLowerCase().includes(query)) : openColumnOptions;
  }, [openColumnOptions, filterSearch]);

  function openColumnFilter(key: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const width = 320;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = rect.bottom + 4;
    const maxHeight = Math.max(240, window.innerHeight - top - 16);
    // Excel-style: show only the values that still exist once every OTHER
    // active filter is applied (exclude this column's own value/text filter so
    // you can still see and re-tick values you filtered out here).
    const optionSourceRows = applyTaskLineFilters(resolvedRows, {
      columnFilters: { ...columnFilters, [key]: "" },
      dueColorFilter,
      dueRange,
      search,
      sortState: null,
      statusFilter,
      valueFilters: { ...valueFilters, [key]: [] }
    });
    const options = uniqueSortedValues(optionSourceRows.map((row) => text(row[key])), true);

    setOpenFilterKey(key);
    setFilterSearch("");
    setFilterMenuPos({ left, maxHeight, top });
    setOpenColumnOptions(options);
    setFilterDraft(valueFilters[key]?.length ? [...valueFilters[key]] : options);
    setIsFilterOptionsLoading(false);
  }

  const closeColumnFilter = useCallback(() => {
    filterOptionsRequestIdRef.current += 1;
    setOpenFilterKey(null);
    setOpenColumnOptions([]);
    setIsFilterOptionsLoading(false);
    setFilterMenuPos(null);
  }, []);

  useEffect(() => {
    if (!openFilterKey) {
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

      if ((event.key === "c" || event.key === "C") && !isTyping && openFilterKey) {
        event.preventDefault();
        setValueFilters((current) => {
          const next = { ...current };
          delete next[openFilterKey];
          return next;
        });
        closeColumnFilter();
      }
    }

    function handleFilterPointerDown(event: PointerEvent) {
      const target = event.target;

      if (target instanceof Element && target.closest('[data-taskline-filter-menu="true"]')) {
        return;
      }

      closeColumnFilter();
    }

    document.addEventListener("keydown", handleFilterKeyDown);
    document.addEventListener("pointerdown", handleFilterPointerDown);

    return () => {
      document.removeEventListener("keydown", handleFilterKeyDown);
      document.removeEventListener("pointerdown", handleFilterPointerDown);
    };
  }, [closeColumnFilter, openFilterKey]);

  function applyColumnFilter(key: string) {
    // Keep only ticks that are real options (stale selections from an older
    // option list would otherwise silently hide rows), and treat "none" or
    // "all" selected as no filter at all.
    const selected = openColumnOptions.filter((option) => filterDraft.includes(option));
    setValueFilters((current) => {
      const next = { ...current };
      if (!selected.length || selected.length >= openColumnOptions.length) {
        delete next[key];
      } else {
        next[key] = selected;
      }
      return next;
    });
    closeColumnFilter();
  }

  function clearColumnFilter(key: string) {
    setValueFilters((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    closeColumnFilter();
  }

  function toggleDraftValue(value: string) {
    setFilterDraft((current) =>
      current.includes(value) ? current.filter((item) => item !== value) : [...current, value]
    );
  }

  function toggleVisibleDraftValues() {
    const allSelected = visibleFilterOptions.every((value) => filterDraft.includes(value));
    setFilterDraft((current) => {
      if (allSelected) {
        return current.filter((value) => !visibleFilterOptions.includes(value));
      }
      const merged = new Set(current);
      for (const value of visibleFilterOptions) {
        merged.add(value);
      }
      return Array.from(merged);
    });
  }

  function toggleDueColor(key: string) {
    setDueColorFilter((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key]
    );
  }

  function toggleSort(key: string) {
    setSortState((current) => {
      if (!current || current.key !== key) {
        return { dir: "asc", key };
      }
      if (current.dir === "asc") {
        return { dir: "desc", key };
      }
      return null;
    });
  }

  async function loadMasters() {
    if (taskMastersRequestedRef.current) return;
    taskMastersRequestedRef.current = true;
    try {
      const response = await fetch("/api/taskline/masters", { cache: "no-store" });
      const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
      if (!response.ok) {
        taskMastersRequestedRef.current = false;
        setMasterMessage(result.error ?? "Could not load task master list.");
        return;
      }
      setTaskMasters(result.masters ?? []);
      setMasterMessage("");
    } catch {
      taskMastersRequestedRef.current = false;
      setMasterMessage("Could not load task master list.");
    }
  }

  async function saveTaskMaster(name: string, id?: string) {
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }
    const response = await fetch("/api/taskline/masters", {
      body: JSON.stringify({ id, name: trimmed }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
    if (!response.ok) {
      setMasterMessage(result.error ?? "Could not save task type.");
      return;
    }
    setTaskMasters(result.masters ?? []);
    setMasterMessage("");
  }

  async function deleteTaskMaster(id: string) {
    const response = await fetch(`/api/taskline/masters?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
    if (!response.ok) {
      setMasterMessage(result.error ?? "Could not delete task type.");
      return;
    }
    setTaskMasters(result.masters ?? []);
    setMasterMessage("");
  }

  async function loadStageMasters() {
    if (stageMastersRequestedRef.current) return;
    stageMastersRequestedRef.current = true;
    try {
      const response = await fetch("/api/taskline/masters?type=stage", { cache: "no-store" });
      const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
      if (!response.ok) {
        stageMastersRequestedRef.current = false;
        setStageMasterMessage(result.error ?? "Could not load stage master list.");
        return;
      }
      setStageMasters(result.masters ?? []);
      setStageMasterMessage("");
    } catch {
      stageMastersRequestedRef.current = false;
      setStageMasterMessage("Could not load stage master list.");
    } finally {
      setStageMastersFetched(true);
    }
  }

  async function seedStageMasters(names: string[]) {
    const response = await fetch("/api/taskline/masters", {
      body: JSON.stringify({ names, type: "stage" }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
    if (response.ok) {
      setStageMasters(result.masters ?? []);
      setStageMasterMessage("");
    }
  }

  async function saveStageMaster(name: string, id?: string) {
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }
    const response = await fetch("/api/taskline/masters", {
      body: JSON.stringify({ id, name: trimmed, type: "stage" }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
    if (!response.ok) {
      setStageMasterMessage(result.error ?? "Could not save stage type.");
      return;
    }
    setStageMasters(result.masters ?? []);
    setStageMasterMessage("");
  }

  async function deleteStageMaster(id: string) {
    const response = await fetch(`/api/taskline/masters?type=stage&id=${encodeURIComponent(id)}`, { method: "DELETE" });
    const result = (await response.json()) as { error?: string; masters?: { id: string; name: string }[] };
    if (!response.ok) {
      setStageMasterMessage(result.error ?? "Could not delete stage type.");
      return;
    }
    setStageMasters(result.masters ?? []);
    setStageMasterMessage("");
  }

  async function loadTeamMembers() {
    if (teamMembersRequestedRef.current) return;
    teamMembersRequestedRef.current = true;
    try {
      const response = await fetch("/api/teams", { cache: "no-store" });
      const result = (await response.json()) as {
        members?: { designation?: string; joining_date?: string; leaving_date?: string; name?: string; team?: string; teams?: string[] }[];
        me?: { team?: string };
      };
      if (!response.ok) {
        teamMembersRequestedRef.current = false;
        return;
      }
      setCurrentUserTeam(text(result.me?.team));
      setTeamMembers(
        (result.members ?? []).map((member) => ({
          designation: text(member.designation),
          joining_date: text(member.joining_date),
          leaving_date: text(member.leaving_date),
          name: text(member.name),
          team: text(member.team),
          teams: Array.isArray(member.teams) ? member.teams.map(text).filter(Boolean) : []
        }))
      );
    } catch {
      teamMembersRequestedRef.current = false;
      // ignore; Name/Resource dropdowns fall back to any existing value
    }
  }

  async function loadEntityMasters() {
    if (entityMastersRequestedRef.current) return;
    entityMastersRequestedRef.current = true;
    try {
      const response = await fetch("/api/client-records/managed", { cache: "no-store" });
      const result = (await response.json()) as { rows?: Array<Record<string, unknown>> };
      if (!response.ok) {
        entityMastersRequestedRef.current = false;
        return;
      }

      const optionsByName = new Map<string, EntityMasterOption>();
      for (const row of result.rows ?? []) {
        const entity = text(row.Particulars);
        if (!entity) continue;
        const key = normalizeOptionKey(entity);
        const group = text(row.Group);
        const state = text(row.State);
        const gstin = text(row["GSTIN/UIN"]);
        const existing = optionsByName.get(key);
        if (!existing) {
          optionsByName.set(key, { entity, group, gstin, state });
        } else {
          optionsByName.set(key, {
            entity: existing.entity,
            group: existing.group || group,
            gstin: existing.gstin || gstin,
            state: existing.state || state
          });
        }
      }
      setEntityMasters(Array.from(optionsByName.values()).sort((a, b) => a.entity.localeCompare(b.entity, undefined, { numeric: true })));
    } catch {
      entityMastersRequestedRef.current = false;
      // Existing values remain visible if the client master is temporarily unavailable.
    }
  }

  function loadDropdownOptions(columnKey: string) {
    if (columnKey === "entity") {
      void loadEntityMasters();
    } else if (columnKey === "name" || columnKey === "resource") {
      void loadTeamMembers();
    } else if (columnKey === "task") {
      void loadMasters();
    } else if (columnKey === "stage") {
      void loadStageMasters();
    }
  }

  const loadDropdownOptionsRef = useRef(loadDropdownOptions);
  loadDropdownOptionsRef.current = loadDropdownOptions;
  const handleDropdownOpen = useCallback((columnKey: string) => loadDropdownOptionsRef.current(columnKey), []);

  function loadEditorOptions() {
    void Promise.all([loadMasters(), loadStageMasters(), loadTeamMembers(), loadEntityMasters()]);
  }

  async function loadViews(applyDefault = false) {
    try {
      const response = await fetch("/api/taskline/views");
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: TaskLineSavedView[] };
      if (!response.ok) {
        if (result.error) setMessage(result.error);
        return;
      }
      // GSTAT keeps its own saved views in this same table under a prefixed
      // name; they belong to that register's menu, not this one.
      const views = (result.views ?? []).filter((view) => !String(view.name ?? "").startsWith("gstat::"));
      setSavedViews(views);
      if (applyDefault) {
        const preferred = views.find((view) => view.is_default);
        if (preferred) {
          applyViewConfig(preferred.config ?? {});
          setActiveViewId(preferred.id);
        }
      }
    } catch {
      // saved views are non-critical; ignore load failures
    }
  }

  async function setDefaultView(view: TaskLineSavedView) {
    const makeDefault = !view.is_default;
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ action: makeDefault ? "set_default" : "clear_default", id: view.id }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: TaskLineSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not update the default view.");
        return;
      }
      setSavedViews(result.views ?? []);
      setMessage(makeDefault ? `"${view.name}" will open by default.` : "Default view cleared.");
    } catch {
      setMessage("Could not update the default view.");
    }
  }

  function captureViewConfig(): TaskLineViewConfig {
    return {
      activeColumnGroup,
      columnFilters,
      dueColorFilter,
      dueRange,
      layout: { frozenColumnKeys: [...frozenColumnKeys], hiddenColumnKeys: [...hiddenColumnKeys], order: columnOrder },
      search,
      sortState,
      statusFilter,
      valueFilters
    };
  }

  function applyViewConfig(config: TaskLineViewConfig) {
    setColumnFilters(config.columnFilters ?? {});
    setValueFilters(config.valueFilters ?? {});
    setDueColorFilter(config.dueColorFilter ?? []);
    setDueRange(config.dueRange ?? { end: "", preset: "", start: "" });
    setStatusFilter(config.statusFilter ?? "");
    setSearch(config.search ?? "");
    setSortState(config.sortState ?? null);
    if (config.activeColumnGroup) setActiveColumnGroup(hiddenColumnGroupKeys.has(config.activeColumnGroup) ? "core" : config.activeColumnGroup);
    if (config.layout) {
      const normalized = normalizeTaskLineColumnLayout(config.layout);
      setColumnOrder(normalized.order);
      setHiddenColumnKeys(new Set(normalized.hiddenColumnKeys));
      setFrozenColumnKeys(new Set(normalized.frozenColumnKeys));
      saveTaskLineColumnLayout(normalized);
    }
    setTablePage(1);
  }

  async function saveView(name: string, id?: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    setMessage(id ? "Updating view..." : "Saving view...");
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ config: captureViewConfig(), id: id ?? undefined, name: trimmed }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: TaskLineSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not save the view.");
        return;
      }
      setSavedViews(result.views ?? []);
      const saved = (result.views ?? []).find((view) => view.name === trimmed);
      if (saved) setActiveViewId(saved.id);
      setViewNameDraft("");
      setMessage(id ? "View updated." : `View "${trimmed}" saved.`);
    } catch {
      setMessage("Could not save the view.");
    }
  }

  function applyView(view: TaskLineSavedView) {
    applyViewConfig(view.config ?? {});
    setActiveViewId(view.id);
    setIsViewsOpen(false);
    setMessage(`Showing view "${view.name}".`);
  }

  function resetTaskLineView() {
    const defaultLayout: TaskLineColumnLayout = {
      frozenColumnKeys: [],
      hiddenColumnKeys: [],
      order: [...defaultTaskLineColumnOrder]
    };

    setColumnFilters({});
    setValueFilters({});
    setDueColorFilter([]);
    setDueRange({ end: "", preset: "", start: "" });
    setStatusFilter("");
    setSearch("");
    setSortState(null);
    setActiveColumnGroup("core");
    setColumnOrder(defaultLayout.order);
    setHiddenColumnKeys(new Set());
    setFrozenColumnKeys(new Set());
    setActiveViewId(null);
    setTablePage(1);
    setViewMode("register");
    setIsDateRangeOpen(false);
    setIsViewsOpen(false);
    setIsToolbarMenuOpen(false);
    setIsMasterSubmenuOpen(false);
    closeColumnFilter();

    if (typeof window !== "undefined") {
      window.localStorage.removeItem(taskLineColumnLayoutStorageKey);
    }

    setMessage("TaskLine view reset to default.");
  }

  async function deleteView(view: TaskLineSavedView) {
    if (!window.confirm(`Delete the view "${view.name}"?`)) return;
    try {
      const response = await fetch(`/api/taskline/views?id=${encodeURIComponent(view.id)}`, { method: "DELETE" });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: TaskLineSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not delete the view.");
        return;
      }
      setSavedViews(result.views ?? []);
      if (activeViewId === view.id) setActiveViewId(null);
      setMessage(`View "${view.name}" deleted.`);
    } catch {
      setMessage("Could not delete the view.");
    }
  }

  async function renameView(view: TaskLineSavedView) {
    const next = window.prompt("Rename view", view.name)?.trim();
    if (!next || next === view.name) return;
    setMessage("Renaming view...");
    try {
      const response = await fetch("/api/taskline/views", {
        body: JSON.stringify({ config: view.config ?? {}, id: view.id, name: next }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; views?: TaskLineSavedView[] };
      if (!response.ok) {
        setMessage(result.error ?? "Could not rename the view.");
        return;
      }
      setSavedViews(result.views ?? []);
      setMessage("View renamed.");
    } catch {
      setMessage("Could not rename the view.");
    }
  }

  async function loadAllTaskLine(useCache = true) {
    const requestId = ++taskLineRequestIdRef.current;
    const cached = useCache ? getCached<{ rows?: TaskLineRow[] }>(taskLineRowsCacheKey) : undefined;

    if (cached?.rows?.length) {
      setRows(dedupeTaskLineRows(cached.rows.map(canonicalizeTaskLineRowName)));
      setIsLoading(false);
    } else {
      setIsLoading(true);
    }

    try {
      // Every register loads progressively: a fast first page renders almost
      // immediately while the full list streams in behind it.
      return await loadOverviewProgressively(requestId, cached?.rows ?? [], useCache);
    } catch (error) {
      console.error("TaskLine load error:", error);
      if (requestId === taskLineRequestIdRef.current) {
        setMessage(`Could not load ${registerName}.`);
      }
      return cached?.rows ?? [];
    } finally {
      if (requestId === taskLineRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  }

  async function loadOverviewProgressively(requestId: number, fallbackRows: TaskLineRow[], useCache = true) {
    const firstPageSize = 100;
    const parseRows = async (response: Response) => {
      const result = (await response.json()) as { error?: string; rows?: TaskLineRow[] };
      if (!response.ok) {
        throw new Error(result.error ?? `Could not load ${registerName}.`);
      }
      return dedupeTaskLineRows((result.rows ?? []).map(canonicalizeTaskLineRowName));
    };

    const fullRequest = fetch(useCache ? taskLineApiPath : `${taskLineApiPath}&fresh=1`, { cache: "no-store" });

    if (!fallbackRows.length) {
      try {
        const firstRows = await parseRows(await fetch(taskLineApiQuery(`limit=${firstPageSize}&offset=0`), { cache: "no-store" }));
        if (requestId !== taskLineRequestIdRef.current) {
          return firstRows;
        }
        setRows(firstRows);
        setIsLoading(false);
        setMessage(`Showing first ${firstRows.length} rows, loading the full list...`);
      } catch {
        // Fall through to the full load.
      }
    }

    try {
      const allRows = await parseRows(await fullRequest);
      if (requestId !== taskLineRequestIdRef.current) {
        return allRows;
      }
      setCached(taskLineRowsCacheKey, { rows: allRows });
      setRows(allRows);
      setMessage("");
      return allRows;
    } catch (error) {
      if (requestId === taskLineRequestIdRef.current) {
        setMessage(error instanceof Error ? error.message : `Could not load ${registerName}.`);
      }
      return fallbackRows;
    }
  }

  async function reloadTaskLine() {
    clearCached(taskLineRowsCacheKey);
    // Fresh server data is authoritative, so drop the "keep visible" edit pins.
    setStickyRowIds((current) => (current.size ? new Set<string>() : current));
    return loadAllTaskLine(false);
  }

  const clearPendencyFocus = useCallback(() => {
    setPendencyFocus(null);
    setSortState(null);
  }, []);

  function goToPage(nextPage: number) {
    setTablePage(Math.max(1, Math.min(pageCount, nextPage)));
  }

  async function showAuditTrail(selectedRow?: TaskLineRow) {
    setViewMode("audit");
    setSelectedAuditRow(selectedRow ?? null);

    if (selectedRow) {
      setMessage(`Showing audit trail for Task Code ${text(selectedRow.task_code) || "-"}.`);
    } else if (isAuditLoading) {
      return;
    }

    // Always fetch fresh for the requested scope: the full Edit History and a
    // single task's trail share this state, so reusing the previous fetch
    // would show one view's rows under the other's heading.
    setAuditLogs([]);

    setIsAuditLoading(true);
    try {
      const auditQuery = selectedRow
        ? `view=audit&entityId=${encodeURIComponent(selectedRow.__id)}`
        : "view=audit";
      const response = await fetch(taskLineApiQuery(auditQuery), { cache: "no-store" });
      const result = (await response.json()) as { auditLogs?: Array<Record<string, unknown>>; error?: string };
      if (!response.ok) {
        setMessage(result.error ?? "Could not load TaskLine audit trail.");
        return;
      }
      setAuditLogs((result.auditLogs ?? []).map(formatServerAuditLog));
    } catch (error) {
      console.error("TaskLine audit load error:", error);
      setMessage("Could not load TaskLine audit trail.");
    } finally {
      setIsAuditLoading(false);
    }
  }

  function queueEditorOptionsLoad() {
    if (typeof window === "undefined") {
      loadEditorOptions();
      return;
    }
    window.setTimeout(loadEditorOptions, 0);
  }

  function addRow() {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    setEditingRowId(null);
    const draft = createEmptyRow(`draft-${crypto.randomUUID()}`);
    if (currentUserTeam) {
      draft.team = currentUserTeam;
    }
    draft.status_open_close = "Open";
    draft.stage = "Open";
    setFormDraft(draft);
    queueEditorOptionsLoad();
  }

  function openEditForm(row: TaskLineRow) {
    if (!canEditRegisterRef.current) {
      setIsViewOnlyDialogOpen(true);
      return;
    }
    if (text(row.__id).startsWith("draft-")) {
      setMessage("This row is still saving - try editing it again in a moment.");
      return;
    }
    setEditingRowId(row.__id);
    setFormDraft({ ...row });
    queueEditorOptionsLoad();
  }

  function updateFormDraft(key: string, value: string) {
    setFormDraft((current) => {
      if (!current) return current;

      if (key === "gstin") {
        const detail = entityDetailByGstin.get(text(value).toUpperCase());
        if (detail) {
          setMessage("");
          return { ...current, gstin: value, entity: detail.entity, entity_group: detail.group, state_name: detail.state };
        }
        return { ...current, gstin: value };
      }

      if (key === "billable") {
        return { ...current, billable: value, billing_status: value === "Yes" ? "No" : "NA" };
      }

      if (key !== "entity") return { ...current, [key]: value };

      const group = entityGroupByName.get(normalizeOptionKey(value)) ?? "";
      setMessage("");
      return { ...current, entity: value, entity_group: group };
    });
  }

  async function saveFormDraft() {
    if (!formDraft) {
      return;
    }

    // Optimistic save: apply the change to the table and close the form
    // immediately, then reconcile with the server response in the background.
    const draft = { ...formDraft };
    const savedEditingRowId = editingRowId;
    const existingRow = savedEditingRowId ? rows.find((row) => row.__id === savedEditingRowId) : null;
    const snapshot = existingRow ? { ...existingRow } : null;
    const tempId = savedEditingRowId ?? draft.__id ?? `draft-${crypto.randomUUID()}`;
    const optimisticRow: TaskLineRow = { ...draft, __id: tempId };

    if (savedEditingRowId) {
      setRows((current) => current.map((row) => (row.__id === savedEditingRowId ? optimisticRow : row)));
      setMessage("TaskLine row updated.");
    } else {
      setRows((current) => [optimisticRow, ...current]);
      setMessage("TaskLine row added.");
    }

    setEditingRowId(null);
    setFormDraft(null);

    if (savedEditingRowId) {
      addAuditLog({
        action: "taskline.edit_row",
        entityId: existingRow?.__id,
        newValue: getChangedFields(existingRow ?? undefined, draft).join(", ") || "Row saved",
        rowLabel: getRowLabel(existingRow ?? undefined, rows),
        taskCode: text(draft.task_code)
      });
    } else {
      addAuditLog({ action: "taskline.add_row", newValue: getRowLabel(draft, [draft]) || "New row added", taskCode: text(draft.task_code) });
    }

    const revert = (errorMessage: string) => {
      if (savedEditingRowId && snapshot) {
        setRows((current) => current.map((row) => (row.__id === savedEditingRowId ? snapshot : row)));
      } else {
        setRows((current) => current.filter((row) => row.__id !== tempId));
      }
      // Reopen the form with the draft intact so nothing typed is lost.
      setEditingRowId(savedEditingRowId);
      setFormDraft(draft);
      setMessage(errorMessage);
    };

    try {
      const response = await fetch(taskLineApiPath, {
        body: JSON.stringify({ action: "save", record: draft }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json()) as { error?: string; record?: TaskLineRow };

      if (!response.ok || !result.record) {
        revert(result.error ?? "Could not save TaskLine row.");
        return;
      }

      const serverRecord = result.record;
      // Keep any cells the user edited inline while the save was in flight,
      // layered over the server's version of the row.
      const rowNow = rowsRef.current.find((row) => row.__id === tempId);
      const localEdits: Record<string, string> = {};
      if (rowNow) {
        for (const key of Object.keys(rowNow)) {
          if (key !== "__id" && rowNow[key] !== optimisticRow[key]) {
            localEdits[key] = rowNow[key];
          }
        }
      }
      const reconciledRow = { ...serverRecord, ...localEdits, __id: serverRecord.__id };
      setRows((current) => current.map((row) => (row.__id === tempId ? reconciledRow : row)));
      const undoApiPath = taskLineApiPath;
      if (savedEditingRowId && snapshot) {
        const priorRow = { ...snapshot };
        pushUndo({
          label: `edit to ${text(priorRow.task_code) || text(priorRow.entity) || "row"}`,
          run: async () => {
            await fetch(undoApiPath, {
              body: JSON.stringify({ action: "save", record: priorRow }),
              headers: { "Content-Type": "application/json" },
              method: "POST"
            });
            await reloadTaskLine();
          }
        });
      } else if (!savedEditingRowId) {
        const newId = text(serverRecord.__id);
        pushUndo({
          label: `new row ${text(serverRecord.task_code) || text(serverRecord.entity) || ""}`.trim(),
          run: async () => {
            if (newId) {
              await fetch(`${undoApiPath}&id=${encodeURIComponent(newId)}`, { method: "DELETE" });
            }
            await reloadTaskLine();
          }
        });
      }
      if (Object.keys(localEdits).length && !savedEditingRowId) {
        // Persist those in-flight edits now that the row has a real id.
        void saveInlineRow(reconciledRow);
      }
    } catch (error) {
      console.error("TaskLine save error:", error);
      revert("Could not save TaskLine row.");
    }
  }

  // Typing in a cell fires updateRow once per keystroke. Batch those into ONE
  // audit entry and ONE server save per completed edit: the pending edit is
  // flushed after a short pause, when a different cell is edited, or on
  // unmount - with the old value captured from before the first keystroke.
  const pendingCellEditRef = useRef<{ key: string; oldValue: string; rowId: string; timer: number } | null>(null);

  const flushPendingCellEdit = useCallback(() => {
    const pending = pendingCellEditRef.current;
    if (!pending) {
      return;
    }
    pendingCellEditRef.current = null;
    window.clearTimeout(pending.timer);

    const row = rowsRef.current.find((item) => item.__id === pending.rowId);
    if (!row) {
      return;
    }

    const newValue = row[pending.key] ?? "";
    if (pending.oldValue !== newValue) {
      addAuditLog({
        action: "taskline.update_cell",
        entityId: pending.rowId,
        field: taskLineColumnByKey.get(pending.key)?.label ?? pending.key,
        newValue,
        oldValue: pending.oldValue,
        rowLabel: getRowLabel(row, rowsRef.current),
        taskCode: text(row.task_code)
      });
      const undoKey = pending.key;
      const undoOldValue = pending.oldValue;
      const undoRow = { ...row };
      const undoApiPath = taskLineApiPath;
      pushUndo({
        label: `edit to ${text(row.task_code) || text(row.entity) || "row"}`,
        run: async () => {
          await fetch(undoApiPath, {
            body: JSON.stringify({ action: "save", record: { ...undoRow, [undoKey]: undoOldValue } }),
            headers: { "Content-Type": "application/json" },
            method: "POST"
          });
          await reloadTaskLine();
        }
      });
    }
    void saveInlineRow(row);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => flushPendingCellEdit(), [flushPendingCellEdit]);

  const updateRow = useCallback((rowId: string, key: string, value: string) => {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    const currentRows = rowsRef.current;
    const existing = currentRows.find((item) => item.__id === rowId);

    // Editing a different cell completes any pending edit first.
    const pending = pendingCellEditRef.current;
    if (pending && (pending.rowId !== rowId || pending.key !== key)) {
      flushPendingCellEdit();
    }
    if (!pendingCellEditRef.current) {
      pendingCellEditRef.current = { key, oldValue: existing?.[key] ?? "", rowId, timer: 0 };
    } else {
      window.clearTimeout(pendingCellEditRef.current.timer);
    }
    pendingCellEditRef.current.timer = window.setTimeout(flushPendingCellEdit, 1200);

    const changes: Record<string, string> = { [key]: value };
    if (key === "entity") {
      const group = entityGroupByName.get(normalizeOptionKey(value)) ?? "";
      changes.entity_group = group;
      setMessage(value && !group ? `No Entity Group mapping found for "${value}".` : "");
    }

    setRows((current) => current.map((item) => (item.__id === rowId ? { ...item, ...changes } : item)));
    // Keep this row on screen while it is being edited, even if its new value
    // no longer matches an active filter.
    setStickyRowIds((current) => (current.has(rowId) ? current : new Set(current).add(rowId)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityGroupByName, flushPendingCellEdit]);

  async function saveInlineRow(row: TaskLineRow) {
    // A draft-/initial- id means the row's create request is still in flight;
    // posting it would make the server create a duplicate. The reconciliation
    // in saveFormDraft carries these in-flight cell edits over instead.
    const rowId = text(row.__id);
    if (!rowId || rowId.startsWith("draft-") || rowId.startsWith("initial-")) {
      return;
    }

    try {
      await fetch(taskLineApiPath, {
        body: JSON.stringify({ action: "save", record: row }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
    } catch (error) {
      console.error("TaskLine inline save error:", error);
    }
  }


  /** Permanently deletes a saved row (Senior Manager / Partner only). */
  async function deleteTaskRow(row: TaskLineRow) {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    const label = getRowLabel(row, rowsRef.current) || "this task";
    if (!window.confirm(`Delete ${label}? This removes the row permanently and is written to the audit trail.`)) {
      return;
    }
    const previous = rowsRef.current;
    setRows((current) => current.filter((item) => item.__id !== row.__id));
    try {
      const response = await fetch(taskLineApiQuery(`id=${encodeURIComponent(row.__id)}`), { method: "DELETE" });
      const result = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setRows(previous);
        setMessage(result?.error ?? "Could not delete the task.");
        return;
      }
      setMessage(`Deleted ${label}.`);
      const undoApiPath = taskLineApiPath;
      const deletedRow = { ...row };
      pushUndo({
        label: `delete of ${text(deletedRow.task_code) || label}`,
        run: async () => {
          await fetch(undoApiPath, {
            body: JSON.stringify({
              action: "import",
              importRows: [{ ...deletedRow, import_action: "Add", target_id: "" }],
              returnRows: false
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST"
          });
          await reloadTaskLine();
        }
      });
    } catch {
      setRows(previous);
      setMessage("Could not delete the task.");
    }
  }

  function viewRowHistory(row: TaskLineRow) {
    void showAuditTrail(row);
  }

  async function openBillingDraft(row: TaskLineRow) {
    const rowId = text(row.__id);

    if (!rowId || rowId.startsWith("draft-") || rowId.startsWith("initial-")) {
      setMessage("Save this TaskLine row before creating a bill.");
      return;
    }

    const gstin = text(row.gstin);
    const taskCode = text(row.task_code);
    const taskName = text(row.task);
    const refNo = text(row.ref_no);
    const description = `Professional Fees for ${taskName || "TaskLine task"}${refNo ? ` in the matter of ${refNo}` : ""}`;

    // A task can be pushed to Billing only once.
    const billedOnDate = taskCode ? billedTaskCodes.get(taskCode.toUpperCase()) : undefined;
    if (billedOnDate !== undefined) {
      setBillingDuplicateNotice({ code: taskCode, date: billedOnDate });
      return;
    }

    setBillingMessage("");
    setBillingFieldErrorsVisible(false);
    setBillingDraft({
      client: text(row.entity),
      group_name: text(row.entity_group),
      gstin,
      include_ope_in_fees: "No",
      matter_description: description,
      ope: "",
      ope_remarks: "",
      owner_team: text(row.team),
      place_of_supply: text(row.state_name) || stateFromGstin(gstin),
      poc_email: "",
      poc_email_options: [],
      professional_fee: text(row.total_agreed_fee),
      remarks: text(row.fee_comments),
      rowId,
      rowLabel: getRowLabel(row, rowsRef.current) || taskCode || "TaskLine row",
      task_code: taskCode,
      voucher_type: "Proforma Invoice"
    });

    const matchedClients = await findBillingClients(gstin, text(row.entity));

    if (matchedClients.length > 0) {
      const emails = getClientEmails(matchedClients);
      const matchedGstin = text(matchedClients[0]["GSTIN/UIN"]);
      setBillingDraft((currentDraft) => {
        if (!currentDraft || currentDraft.rowId !== rowId) {
          return currentDraft;
        }
        const nextGstin = text(currentDraft.gstin) || matchedGstin;
        return {
          ...currentDraft,
          client: getClientName(matchedClients[0]) || currentDraft.client,
          gstin: nextGstin,
          place_of_supply: currentDraft.place_of_supply || stateFromGstin(nextGstin),
          poc_email: emails[0] ?? currentDraft.poc_email,
          poc_email_options: emails
        };
      });
    }
  }

  async function saveBillingDraft() {
    if (!billingDraft || isSavingBilling) {
      return;
    }

    if (!text(billingDraft.gstin) || !text(billingDraft.poc_email)) {
      setBillingFieldErrorsVisible(true);
      setBillingMessage("GSTIN and POC Email are mandatory before creating the bill.");
      return;
    }

    setBillingFieldErrorsVisible(false);

    setIsSavingBilling(true);
    setBillingMessage("Creating billing record...");
    setMessage(`Creating billing record for ${billingDraft.rowLabel}...`);

    try {
      const response = await fetch("/api/billing", {
        body: JSON.stringify({
          record: {
            amount: billingDraft.professional_fee,
            billing_status: "Draft",
            cgst: 0,
            client: billingDraft.client,
            description: billingDraft.matter_description,
            group_name: billingDraft.group_name,
            gstin: billingDraft.gstin,
            igst: 0,
            include_ope_in_fees: billingDraft.include_ope_in_fees,
            ope: billingDraft.ope,
            ope_remarks: billingDraft.ope_remarks,
            owner_team: billingDraft.owner_team,
            place_of_supply: billingDraft.place_of_supply,
            poc_email: billingDraft.poc_email,
            remarks: billingDraft.remarks,
            sgst: 0,
            source_module: "taskline",
            task_code: billingDraft.task_code,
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

      const currentRow = rowsRef.current.find((row) => row.__id === billingDraft.rowId);
      if (currentRow) {
        const nextRow = { ...currentRow, billing_status: text(currentRow.billing_status) || "Draft" };
        setRows((currentRows) => currentRows.map((row) => (row.__id === billingDraft.rowId ? nextRow : row)));
        void saveInlineRow(nextRow);
      }

      if (billingDraft.task_code) {
        const codeKey = billingDraft.task_code.toUpperCase();
        const pushedToday = new Date().toISOString().slice(0, 10);
        setBilledTaskCodes((current) => {
          const next = new Map(current);
          next.set(codeKey, pushedToday);
          return next;
        });
      }

      setMessage("Billing record created.");
      setBillingDraft(null);
      setIsSavingBilling(false);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Could not create billing record.";
      setBillingMessage(errorMessage);
      setMessage(errorMessage);
      setIsSavingBilling(false);
    }
  }

  // Double-clicking "Show Billables" opens a popup splitting the billable
  // count by register (Litigation / Non-Litigation / CESTAT / High Court).
  function buildBillableBreakdownItems(allRows: TaskLineRow[]): [string, number][] {
    const counts = new Map<string, number>();

    for (const row of allRows) {
      if (!isPendingBillableRow(row, billedTaskCodes)) {
        continue;
      }
      const label = text(row.register_name) || "Other";
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }

    const preferredOrder = ["Litigation", "Non-Litigation", "CESTAT", "High Court"];

    return [
      ...preferredOrder.filter((label) => counts.has(label)).map((label) => [label, counts.get(label) ?? 0] as [string, number]),
      ...[...counts.entries()].filter(([label]) => !preferredOrder.includes(label))
    ];
  }

  async function openBillableBreakdown() {
    // Count instantly from the cached overview rows when available; the
    // fresh fetch then corrects the numbers quietly in the background.
    const cachedRows =
      getCached<{ rows?: TaskLineRow[] }>("all:rows:v2")?.rows ??
      getCached<{ rows?: TaskLineRow[] }>("all:rows:v1")?.rows;

    if (cachedRows?.length) {
      setBillableBreakdown({ items: buildBillableBreakdownItems(dedupeTaskLineRows(cachedRows)), loading: false });
    } else {
      setBillableBreakdown({ items: [], loading: true });
    }

    try {
      const response = await fetch("/api/taskline?register=all", { cache: "no-store", credentials: "include" });
      const result = (await response.json().catch(() => ({}))) as { rows?: TaskLineRow[] };
      const allRows = dedupeTaskLineRows(result.rows ?? []);
      setCached("all:rows:v2", { rows: allRows });
      setBillableBreakdown((current) => (current ? { items: buildBillableBreakdownItems(allRows), loading: false } : current));
    } catch (error) {
      console.error("Billable breakdown load failed:", error);
      setBillableBreakdown((current) => (current ? { ...current, loading: false } : current));
    }
  }

  function loadBillingClientRows(refresh = false): Promise<ClientRegisterRow[]> {
    if (!refresh) {
      const cached = getCached<{ rows?: ClientRegisterRow[] }>(billingClientRowsCacheKey);
      if (cached && Array.isArray(cached.rows)) {
        return Promise.resolve(cached.rows);
      }
    }

    if (!billingClientRowsFetchRef.current) {
      billingClientRowsFetchRef.current = fetch("/api/client-records/managed", { cache: "no-store" })
        .then(async (response) => {
          const result = (await response.json().catch(() => ({}))) as { rows?: ClientRegisterRow[] };
          if (!response.ok || !Array.isArray(result.rows)) {
            return [];
          }
          setCached(billingClientRowsCacheKey, { rows: result.rows });
          return result.rows;
        })
        .catch((error) => {
          console.error("Client lookup for billing failed:", error);
          return [] as ClientRegisterRow[];
        })
        .finally(() => {
          billingClientRowsFetchRef.current = null;
        });
    }

    return billingClientRowsFetchRef.current;
  }

  async function findBillingClients(gstin: string, clientName: string) {
    const normalizedGstin = normalizeGstin(gstin);
    const normalizedName = normalizeClientName(clientName);

    if (!normalizedGstin && !normalizedName) {
      return [];
    }

    const rows = await loadBillingClientRows();

    const matchedByGstin = normalizedGstin
      ? rows.filter((row) => normalizeGstin(row["GSTIN/UIN"]) === normalizedGstin)
      : [];

    if (matchedByGstin.length > 0) {
      return matchedByGstin;
    }

    return normalizedName ? rows.filter((row) => normalizeClientName(row.Particulars) === normalizedName) : [];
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
            place_of_supply: stateFromGstin(value) || currentDraft.place_of_supply
          }
        : currentDraft
    );

    const matchedClients = await findBillingClients(value, "");

    if (matchedClients.length > 0) {
      const emails = getClientEmails(matchedClients);
      setBillingDraft((currentDraft) =>
        currentDraft
          ? {
              ...currentDraft,
              client: getClientName(matchedClients[0]) || currentDraft.client,
              poc_email: emails.includes(currentDraft.poc_email) ? currentDraft.poc_email : emails[0] ?? currentDraft.poc_email,
              poc_email_options: emails
            }
          : currentDraft
      );
    }
  }

  function downloadTemplate() {
    setMessage("Preparing the TaskLine import template...");
    downloadImportTemplate({
      actionOptions: importActionOptions,
      fileName: "workline-taskline-import-template.xlsx",
      headers: [importActionColumn, ...importTaskLineColumns.map((column) => column.label)],
      mandatoryHeaders: ["Task Code", "Team", "Entity", "Task"],
      protectionPassword: importTemplatePassword,
      sheetName: "TaskLine Import"
    })
      .then(() => setMessage("TaskLine import template downloaded."))
      .catch(() => setMessage("Could not build the TaskLine import template."));
    addAuditLog({ action: "taskline.download_template", newValue: "Downloaded import template" });
  }

  async function exportView() {
    setMessage("Preparing TaskLine export...");
    let sourceRows = rows;

    if (fullRowsCacheRef.current) {
      sourceRows = fullRowsCacheRef.current;
    } else {
      try {
        const response = await fetch(taskLineApiQuery("all=1"), { cache: "no-store" });
        const result = (await response.json()) as { error?: string; rows?: TaskLineRow[] };
        if (!response.ok) {
          setMessage(result.error ?? "Could not prepare TaskLine export.");
          return;
        }
        sourceRows = result.rows ?? [];
        fullRowsCacheRef.current = sourceRows;
      } catch {
        setMessage("Could not prepare TaskLine export.");
        return;
      }
    }

    // Resolve Entity Group from Client Records first (same as the on-screen
    // rows), then filter with the SAME function the table uses so the export
    // matches exactly what is visible — including filters on hidden columns and
    // the date-range filter, which the old export logic ignored.
    const resolvedSourceRows = entityGroupByName.size
      ? sourceRows.map((row) => {
          const key = normalizeOptionKey(row.entity);
          const group = key ? entityGroupByName.get(key) : undefined;
          return group && text(group) !== text(row.entity_group) ? { ...row, entity_group: group } : row;
        })
      : sourceRows;
    const exportSourceRows = applyTaskLineFilters(resolvedSourceRows, {
      columnFilters,
      dueColorFilter,
      dueRange,
      search,
      sortState,
      statusFilter,
      valueFilters
    });
    const exportRows = exportSourceRows.map((row, index) =>
      importTaskLineColumns.reduce<Record<string, string | number>>(
        (result, column) => {
          result[column.label] = column.key === "serial_no" ? index + 1 : row[column.key] ?? "";
          return result;
        },
        { [importActionColumn]: "Update" }
      )
    );
    const worksheet = XLSX.utils.json_to_sheet(exportRows.length ? exportRows : [blankExportRow()], {
      header: [importActionColumn, ...importTaskLineColumns.map((column) => column.label)]
    });
    worksheet["!cols"] = [importActionColumn, ...importTaskLineColumns.map((column) => column.label)].map(() => ({ wch: 22 }));
    addImportActionDropdown(worksheet, Math.max(exportRows.length + 100, 500));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "TaskLine");
    XLSX.writeFile(workbook, "workline-taskline-current-view.xlsx");
    addAuditLog({ action: "taskline.export_view", newValue: `${exportRows.length} rows exported` });
    setMessage(`Exported ${exportRows.length} TaskLine rows.`);
  }

  async function importWorkbook(file: File) {
    if (!canEditRegisterRef.current) {
      setMessage(viewOnlyRegisterMessage);
      return;
    }
    setMessage(`Importing ${file.name}...`);

    try {
      const data = await file.arrayBuffer();
      const workbook = XLSX.read(data);
      const sheet = workbook.Sheets[workbook.SheetNames[0]];

      if (!sheet) {
        setMessage(`No worksheet found in ${file.name}.`);
        return;
      }

      const importedRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });

      if (!importedRows.length) {
        setMessage(`No TaskLine rows found in ${file.name}.`);
        return;
      }

      const importSourceRows = importedRows.map((rawRow, index) => ({
        importAction: text(rawRow[importActionColumn] || "Add"),
        row: rowFromImport(rawRow),
        sourceRow: index + 2
      }));
      const needsImportTargets = importSourceRows.some(({ importAction }) =>
        ["update", "delete"].includes(importAction.toLowerCase())
      );
      let importTargetRows = rows;

      if (needsImportTargets) {
        let completeRows = fullRowsCacheRef.current;
        if (!completeRows) {
          setMessage(`Resolving TaskLine rows by Task Code before importing ${file.name}...`);
          const response = await fetch(taskLineApiQuery("all=1"), { cache: "no-store" });
          const result = (await response.json()) as { error?: string; rows?: TaskLineRow[] };
          if (!response.ok) {
            setMessage(result.error ?? "Could not resolve TaskLine rows for this import.");
            return;
          }
          completeRows = result.rows ?? [];
          fullRowsCacheRef.current = completeRows;
        }
        importTargetRows = completeRows;
      }

      const rowsByTaskCode = new Map<string, TaskLineRow[]>();
      for (const targetRow of importTargetRows) {
        const taskCodeKey = normalizeTaskCode(targetRow.task_code);
        if (!taskCodeKey) {
          continue;
        }
        rowsByTaskCode.set(taskCodeKey, [...(rowsByTaskCode.get(taskCodeKey) ?? []), targetRow]);
      }

      const validationErrors: string[] = [];
      const referencedTaskCodes = new Set<string>();
      const dateColumns = taskLineColumns.filter((column) => column.type === "date");
      for (const { row, sourceRow } of importSourceRows) {
        for (const column of dateColumns) {
          const value = text(row[column.key]);
          if (value && normalizeEditableTaskLineDate(value) === null) {
            validationErrors.push(`row ${sourceRow} has invalid ${column.label}: "${value}"`);
          }
        }
      }

      const importRows = importSourceRows
        .map(({ importAction, row, sourceRow }) => {
          const action = importAction.toLowerCase();
          const taskCode = text(row.task_code);
          const taskCodeKey = normalizeTaskCode(taskCode);
          let targetId = "";

          if (!taskCodeKey) {
            validationErrors.push(`row ${sourceRow} has no Task Code`);
          } else if (referencedTaskCodes.has(taskCodeKey)) {
            validationErrors.push(`Task Code ${taskCode} appears more than once`);
          } else {
            referencedTaskCodes.add(taskCodeKey);
            if (action === "update" || action === "delete") {
              const matches = rowsByTaskCode.get(taskCodeKey) ?? [];
              if (matches.length === 1) {
                targetId = text(matches[0].__id);
              } else {
                validationErrors.push(matches.length ? `Task Code ${taskCode} is duplicated in TaskLine` : `Task Code ${taskCode} was not found`);
              }
            }
          }

          return {
            ...row,
            import_action: importAction,
            target_id: targetId
          };
        })
        .filter(hasTaskLineValue);

      if (validationErrors.length) {
        setMessage(
          `Import stopped before making changes: ${validationErrors.slice(0, 5).join("; ")}${validationErrors.length > 5 ? `; and ${validationErrors.length - 5} more` : ""}.`
        );
        return;
      }

      if (!importRows.length) {
        setMessage(`No filled TaskLine rows found in ${file.name}. Please enter data below the headers before importing.`);
        return;
      }

      const summary = { added: 0, deleted: 0, skipped: 0, updated: 0 };

      const batches = Array.from({ length: Math.ceil(importRows.length / taskLineImportBatchSize) }, (_, index) =>
        importRows.slice(index * taskLineImportBatchSize, (index + 1) * taskLineImportBatchSize)
      );
      let processed = 0;

      for (let index = 0; index < batches.length; index += taskLineImportConcurrency) {
        const batchGroup = batches.slice(index, index + taskLineImportConcurrency);
        const results = await Promise.all(batchGroup.map((batch) => postTaskLineImportBatch(batch, taskLineApiPath)));
        for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
          const result = results[resultIndex];
          summary.added += result.summary?.added ?? 0;
          summary.updated += result.summary?.updated ?? 0;
          summary.deleted += result.summary?.deleted ?? 0;
          summary.skipped += result.summary?.skipped ?? 0;
          processed += batchGroup[resultIndex].length;
        }
        setMessage(`Importing ${file.name}: ${processed} of ${importRows.length} rows processed...`);
      }

      setMessage(`Imported ${file.name}: ${summary.added} added, ${summary.updated} updated, ${summary.deleted} deleted, ${summary.skipped} already present.`);
      const allAdd = importRows.every((importRow) => text(importRow.import_action || "Add").toLowerCase() === "add");
      const addedCodes = importRows
        .filter((importRow) => text(importRow.import_action || "Add").toLowerCase() === "add")
        .map((importRow) => text((importRow as { task_code?: string }).task_code))
        .filter(Boolean);
      if (allAdd && summary.added > 0 && addedCodes.length) {
        const undoApiPath = taskLineApiPath;
        const deleteRows = addedCodes.map((code) => ({ task_code: code, import_action: "Delete" }));
        pushUndo({
          label: `import of ${addedCodes.length} row${addedCodes.length === 1 ? "" : "s"}`,
          run: async () => {
            for (let start = 0; start < deleteRows.length; start += taskLineImportBatchSize) {
              await fetch(undoApiPath, {
                body: JSON.stringify({ action: "import", importRows: deleteRows.slice(start, start + taskLineImportBatchSize), returnRows: false }),
                headers: { "Content-Type": "application/json" },
                method: "POST"
              });
            }
            await reloadTaskLine();
          }
        });
      }
      await reloadTaskLine();
    } catch (error) {
      console.error("TaskLine import error:", error);
      setMessage(error instanceof Error ? error.message : "Could not import TaskLine rows. Please check the file and try again.");
    }
  }

  function addAuditLog(log: Omit<TaskLineAuditLog, "createdAt" | "id">) {
    setAuditLogs((current) => [
      {
        ...log,
        createdAt: new Date().toISOString(),
        id: crypto.randomUUID()
      },
      ...current
    ]);
  }

  return (
    <section className={`w-full rounded-lg border border-slate-200 bg-white p-3 shadow-[0_18px_60px_rgba(15,23,42,0.10)] ${fillAvailableHeight ? "lg:flex lg:min-h-0 lg:flex-1 lg:flex-col" : ""}`}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="shrink-0">
          <h2 className="text-lg font-black leading-tight text-slate-950">Task Register</h2>
          <p className="text-xs font-bold text-slate-500">
            {hasActiveDataQuery
              ? `${filteredRows.length.toLocaleString()} matching · ${rows.length.toLocaleString()} rows`
              : `${rows.length.toLocaleString()} rows`}
          </p>
        </div>

        <label className="flex h-10 min-w-[220px] flex-1 items-center gap-2 rounded-md border border-slate-200 bg-white px-3">
          <Search className="size-4 text-slate-400" />
          <input
            className="min-w-0 flex-1 border-0 bg-transparent text-sm font-semibold outline-none"
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search task, entity, owner, document, invoice"
            value={search}
          />
        </label>

        <div className="relative shrink-0">
          <button
            className={`${buttonClass("light")} ${dueRange.preset ? "border-navy-300 text-navy-800" : ""}`}
            onClick={() => setIsDateRangeOpen((current) => !current)}
            type="button"
          >
            <CalendarDays className="size-4" />
            {dueRangeLabel(dueRange) || "Date range"}
            <ChevronDown className="size-3.5" />
          </button>
          {isDateRangeOpen ? (
            <>
              <div className="fixed inset-0 z-[70]" onClick={() => setIsDateRangeOpen(false)} />
              <div className="absolute right-0 z-[75] mt-1 w-64 rounded-xl border border-slate-200 bg-white p-2 shadow-xl">
                <p className="px-2 pb-1 text-[10px] font-black uppercase tracking-wide text-slate-400">Due date range</p>
                {dueRangePresets.map((preset) => (
                  <button
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs font-bold ${dueRange.preset === preset.key ? "bg-navy-50 text-navy-800" : "text-slate-700 hover:bg-slate-50"}`}
                    key={preset.key}
                    onClick={() => { setDueRange({ end: "", preset: preset.key, start: "" }); if (preset.key !== "custom") setIsDateRangeOpen(false); }}
                    type="button"
                  >
                    {preset.label}
                    {dueRange.preset === preset.key ? <CircleDot className="size-3.5" /> : null}
                  </button>
                ))}
                {dueRange.preset === "custom" ? (
                  <div className="mt-2 space-y-2 border-t border-slate-100 pt-2">
                    <label className="block text-[10px] font-black uppercase text-slate-400">From
                      <input className="mt-1 h-8 w-full rounded-md border border-slate-200 px-2 text-xs font-semibold outline-none focus:border-navy-400" onChange={(event) => setDueRange((current) => ({ ...current, start: event.target.value }))} type="date" value={dueRange.start} />
                    </label>
                    <label className="block text-[10px] font-black uppercase text-slate-400">To
                      <input className="mt-1 h-8 w-full rounded-md border border-slate-200 px-2 text-xs font-semibold outline-none focus:border-navy-400" onChange={(event) => setDueRange((current) => ({ ...current, end: event.target.value }))} type="date" value={dueRange.end} />
                    </label>
                  </div>
                ) : null}
                {dueRange.preset ? (
                  <button
                    className="mt-2 flex w-full items-center justify-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
                    onClick={() => { setDueRange({ end: "", preset: "", start: "" }); setIsDateRangeOpen(false); }}
                    type="button"
                  >
                    <X className="size-3.5" /> Clear date range
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
        </div>

        <div className="relative shrink-0">
          <button
            className={`${buttonClass("light")} ${activeViewId ? "border-navy-300 text-navy-800" : ""}`}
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
              <div className="absolute right-0 z-[75] mt-1 w-72 rounded-xl border border-slate-200 bg-white p-2 shadow-xl">
                <p className="px-2 pb-1 text-[10px] font-black uppercase tracking-wide text-slate-400">Saved views</p>
                <div className="max-h-56 overflow-y-auto">
                  {savedViews.length ? (
                    savedViews.map((view) => (
                      <div
                        className={`group flex items-center gap-1 rounded-md px-1 ${activeViewId === view.id ? "bg-navy-50" : "hover:bg-slate-50"}`}
                        key={view.id}
                      >
                        <button
                          className={`flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1.5 text-left text-xs font-bold ${activeViewId === view.id ? "text-navy-800" : "text-slate-700"}`}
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
                    <p className="px-2 py-2 text-xs font-semibold text-slate-400">No saved views yet.</p>
                  )}
                </div>
                {activeViewId ? (
                  <button
                    className="mt-1 flex w-full items-center justify-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
                    onClick={() => { const active = savedViews.find((view) => view.id === activeViewId); if (active) void saveView(active.name, active.id); }}
                    type="button"
                  >
                    Update this view with current filters
                  </button>
                ) : null}
                <div className="mt-2 space-y-2 border-t border-slate-100 pt-2">
                  <p className="px-1 text-[10px] font-black uppercase tracking-wide text-slate-400">Save current as new view</p>
                  <div className="flex gap-1.5">
                    <input
                      className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 px-2 text-xs font-semibold outline-none focus:border-navy-400"
                      onChange={(event) => setViewNameDraft(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter" && viewNameDraft.trim()) void saveView(viewNameDraft); }}
                      placeholder="View name"
                      value={viewNameDraft}
                    />
                    <button
                      className="inline-flex h-8 items-center gap-1 rounded-md bg-navy-700 px-2.5 text-xs font-bold text-white transition hover:bg-navy-800 disabled:opacity-40"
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

        <Link className={`${buttonClass("light")} shrink-0`} href="/task-hub">
          <Workflow className="size-4" />
          Task Hub
        </Link>

        <div className="relative shrink-0">
          <button
            aria-label="Actions menu"
            className={buttonClass("dark")}
            onClick={() => setIsToolbarMenuOpen((current) => !current)}
            type="button"
          >
            <Menu className="size-4" />
            Actions
          </button>
          {isToolbarMenuOpen ? (
            <>
              <div className="fixed inset-0 z-30" onClick={() => { setIsToolbarMenuOpen(false); setIsMasterSubmenuOpen(false); }} />
              <div className="absolute right-0 top-12 z-40 w-52 overflow-hidden rounded-md border border-slate-200 bg-white py-1 shadow-2xl">
                <button
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
                  onClick={() => setIsMasterSubmenuOpen((current) => !current)}
                  type="button"
                >
                  <span className="flex items-center gap-2"><ListChecks className="size-4 shrink-0 text-slate-500" />Master</span>
                  <ChevronDown className={`size-4 shrink-0 text-slate-400 transition ${isMasterSubmenuOpen ? "rotate-180" : ""}`} />
                </button>
                {isMasterSubmenuOpen ? (
                  <div className="border-y border-slate-100 bg-slate-50 pl-3">
                    <ToolbarMenuItem icon={ListChecks} label="Task Master" onClick={() => { setIsToolbarMenuOpen(false); setIsMasterSubmenuOpen(false); setMasterKind("task"); setIsMasterOpen(true); void loadMasters(); }} />
                    <ToolbarMenuItem icon={CircleDot} label="Stage Master" onClick={() => { setIsToolbarMenuOpen(false); setIsMasterSubmenuOpen(false); setMasterKind("stage"); setIsMasterOpen(true); void loadStageMasters(); }} />
                  </div>
                ) : null}
                <ToolbarMenuItem icon={Settings2} label="Columns" onClick={() => { setIsToolbarMenuOpen(false); setIsColumnOptionsOpen(true); }} />
                <ToolbarMenuItem icon={RotateCcw} label="Reset TaskLine view" onClick={resetTaskLineView} />
                <ToolbarMenuItem icon={Download} label="Export view" onClick={() => { setIsToolbarMenuOpen(false); void exportView(); }} />
                <ToolbarMenuItem icon={Download} label="Download template" onClick={() => { setIsToolbarMenuOpen(false); downloadTemplate(); }} />
                <ToolbarMenuItem icon={Upload} label="Import" onClick={() => { setIsToolbarMenuOpen(false); fileInputRef.current?.click(); }} />
                <ToolbarMenuItem icon={History} label={viewMode === "register" ? "Audit Trail" : "Back to Register"} onClick={() => { setIsToolbarMenuOpen(false); if (viewMode === "register") void showAuditTrail(); else setViewMode("register"); }} />
                {hasActiveColumnFilters ? (
                  <ToolbarMenuItem icon={X} label="Clear column filters" onClick={() => { setIsToolbarMenuOpen(false); setColumnFilters({}); }} />
                ) : null}
              </div>
            </>
          ) : null}
          {isColumnOptionsOpen ? (
            <TaskLineColumnOptionsPanel
              frozenColumnKeys={frozenColumnKeys}
              hiddenColumnKeys={hiddenColumnKeys}
              onApply={(layout) => {
                const normalizedLayout = normalizeTaskLineColumnLayout(layout);
                setColumnOrder(normalizedLayout.order);
                setHiddenColumnKeys(new Set(normalizedLayout.hiddenColumnKeys));
                setFrozenColumnKeys(new Set(normalizedLayout.frozenColumnKeys));
                setIsColumnOptionsOpen(false);
                saveTaskLineColumnLayout(normalizedLayout);
                addAuditLog({
                  action: "taskline.column_layout",
                  newValue: `${taskLineColumns.length - normalizedLayout.hiddenColumnKeys.length} visible columns`
                });
              }}
              onClose={() => setIsColumnOptionsOpen(false)}
              orderedColumns={orderedColumns}
            />
          ) : null}
        </div>
      </div>

      <input
        accept=".xlsx,.xls,.csv"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void importWorkbook(file);
          event.target.value = "";
        }}
        ref={fileInputRef}
        type="file"
      />

      {message ? (
        <p className="mt-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-900">{message}</p>
      ) : null}

      {pendencyFocus ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-navy-200 bg-navy-50 px-3 py-2">
          <p className="text-sm font-bold text-navy-800">
            {pendencyFocusLabel(pendencyFocus)}
            <span className="ml-2 font-semibold text-navy-600">
              {filteredRows.length.toLocaleString("en-IN")} {filteredRows.length === 1 ? "matter" : "matters"}
            </span>
          </p>
          <button
            className="inline-flex h-8 items-center gap-1 rounded-md border border-navy-200 bg-white px-2.5 text-xs font-bold text-navy-700 transition hover:bg-navy-50"
            onClick={clearPendencyFocus}
            type="button"
          >
            <X className="size-3.5" />
            Show all rows
          </button>
        </div>
      ) : null}

      {viewMode === "register" ? (
      <div className={`mt-3 ${fillAvailableHeight ? "lg:flex lg:min-h-0 lg:flex-1 lg:flex-col" : ""}`}>
        <div className="mb-2 flex shrink-0 flex-wrap gap-1.5">
          {visibleColumnGroups.map((group) => (
            <button
              className={`inline-flex h-8 items-center rounded-md border px-3 text-xs font-black transition ${
                activeColumnGroup === group.key
                  ? "border-navy-700 bg-navy-700 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
              key={group.key}
              onClick={() => setActiveColumnGroup(group.key)}
              type="button"
            >
              {group.label}
            </button>
          ))}
        </div>
        <div className="mb-1.5 flex shrink-0 items-center justify-end gap-1.5">
          {isLoading ? <span className="mr-auto text-xs font-bold text-slate-500">Loading {registerName} rows...</span> : null}
          <label
            className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-xs font-bold transition ${
              showBillablesOnly ? "border-amber-500 bg-amber-50 text-amber-700" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
            onDoubleClick={() => void openBillableBreakdown()}
            title="Show only billable, work-done tasks (W-codes) that are not yet in the Billing register. Double-click for the register-wise split."
          >
            <input checked={showBillablesOnly} className="accent-amber-600" onChange={(event) => setShowBillablesOnly(event.target.checked)} type="checkbox" />
            Show Billables
            {pendingBillableCount > 0 ? (
              <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-[11px] font-black text-white">
                {pendingBillableCount}
              </span>
            ) : null}
          </label>
          {isCombinedView ? null : (
            <button
              className="inline-flex h-8 items-center gap-1 rounded-md border border-navy-700 bg-navy-700 px-3 text-xs font-bold text-white transition hover:bg-navy-800 disabled:cursor-not-allowed disabled:opacity-40"
              disabled={isLoading}
              onClick={addRow}
              title={`Add a new ${registerName} task`}
              type="button"
            >
              <Plus className="size-3.5" />
              Add Task
            </button>
          )}
          <button
            className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
            disabled={tablePage <= 1 || isLoading}
            onClick={() => goToPage(tablePage - 1)}
            type="button"
          >
            Prev
          </button>
          <span className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-black text-slate-700">
            Page {tablePage} of {pageCount}
          </span>
          <button
            className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
            disabled={tablePage >= pageCount || isLoading}
            onClick={() => goToPage(tablePage + 1)}
            type="button"
          >
            Next
          </button>
        </div>
        <div className={`max-h-[calc(100vh-135px)] overflow-auto rounded-md border border-slate-200 bg-white ${fillAvailableHeight ? "lg:min-h-0 lg:max-h-none lg:flex-1" : ""}`}>
          <table className="table-fixed border-separate border-spacing-0 text-left text-sm" style={{ minWidth: tableWidth, width: tableWidth }}>
            <colgroup>
              {actionColumnHidden ? null : <col style={{ width: actionColumnWidth }} />}
              {visibleColumns.map((column) => (
                <col key={column.key} style={{ width: column.width }} />
              ))}
            </colgroup>
            <thead className="sticky top-0 z-10 bg-slate-100 text-[11px] font-semibold uppercase tracking-wide text-slate-600 [&_th]:border-b [&_th]:border-slate-200">
            <tr>
              {actionColumnHidden ? null : (
                <th
                  className={`border-r border-white/10 px-3 py-2 ${actionColumnFrozen ? "sticky left-0 z-20 bg-slate-100" : ""}`}
                  style={actionColumnFrozen ? { left: 0, width: actionColumnWidth } : { width: actionColumnWidth }}
                >
                  Actions
                </th>
              )}
              {visibleColumns.map((column) => {
                const isAsc = sortState?.key === column.key && sortState.dir === "asc";
                const isDesc = sortState?.key === column.key && sortState.dir === "desc";
                const hasValueFilter = Boolean(valueFilters[column.key]) || (column.key === "due_date" && dueColorFilter.length > 0);
                const frozen = frozenInfo(column.key);
                return (
                  <th
                    className={`border-r border-white/10 px-3 py-2 last:border-r-0 ${frozen.isFrozen ? "sticky z-20 bg-slate-100" : ""}`}
                    key={column.key}
                    style={frozen.isFrozen ? { left: frozen.left } : undefined}
                  >
                    <div className="relative flex items-center gap-1">
                      <button
                        className="flex min-w-0 flex-1 items-center justify-between gap-1 text-left"
                        onClick={() => toggleSort(column.key)}
                        title={`Sort by ${column.label}`}
                        type="button"
                      >
                        <span className={`min-w-0 leading-tight ${column.key === "serial_no" ? "whitespace-nowrap" : "whitespace-normal break-words"}`}>{column.label}</span>
                        <span className="flex shrink-0 flex-col leading-none">
                          <ArrowUp className={`size-3 ${isAsc ? "text-navy-700" : "text-slate-300"}`} />
                          <ArrowDown className={`-mt-1 size-3 ${isDesc ? "text-navy-700" : "text-slate-300"}`} />
                        </span>
                      </button>
                      <button
                        aria-label={`Filter ${column.label}`}
                        className={`inline-flex size-5 shrink-0 items-center justify-center rounded border transition ${
                          hasValueFilter
                            ? "border-navy-600 bg-navy-600 text-white"
                            : "border-slate-300 bg-white text-slate-500 hover:bg-slate-100"
                        }`}
                        onClick={(event) => openColumnFilter(column.key, event.currentTarget)}
                        title={`Filter ${column.label}`}
                        type="button"
                      >
                        <Filter className="size-3" />
                      </button>
                      <button
                        aria-label={`Resize ${column.label} column`}
                        className="absolute -right-3 -top-2 z-30 h-[42px] w-3 cursor-col-resize touch-none border-r-2 border-slate-300 transition hover:border-navy-500 hover:bg-navy-100/40 focus:border-navy-600 focus:bg-navy-100/40 focus:outline-none"
                        onDoubleClick={() => resetColumnWidth(column)}
                        onPointerDown={(event) => startColumnResize(event, column)}
                        title={`Drag to resize ${column.label}; double-click to reset`}
                        type="button"
                      />
                    </div>
                    {openFilterKey === column.key && filterMenuPos ? (
                      <TaskLineFilterMenu
                        colorOptions={column.key === "due_date" ? dueColorCategories : undefined}
                         colorSelected={dueColorFilter}
                         columnLabel={column.label}
                         draft={filterDraft}
                         hasFilter={hasValueFilter}
                         isLoading={isFilterOptionsLoading}
                        onToggleColor={toggleDueColor}
                        menuPos={filterMenuPos}
                        onApply={() => applyColumnFilter(column.key)}
                        onCancel={closeColumnFilter}
                        onClear={() => {
                          clearColumnFilter(column.key);
                          if (column.key === "due_date") {
                            setDueColorFilter([]);
                          }
                        }}
                        onSearchChange={setFilterSearch}
                        onSortAsc={() => {
                          setSortState({ dir: "asc", key: column.key });
                          closeColumnFilter();
                        }}
                        onSortDesc={() => {
                          setSortState({ dir: "desc", key: column.key });
                          closeColumnFilter();
                        }}
                        onToggleAll={toggleVisibleDraftValues}
                        onToggleValue={toggleDraftValue}
                        search={filterSearch}
                        visibleOptions={visibleFilterOptions}
                      />
                    ) : null}
                  </th>
                );
              })}
            </tr>
            <tr className="bg-slate-50">
              {actionColumnHidden ? null : (
                <th
                  className={`border-r border-slate-200 px-2 py-1 ${actionColumnFrozen ? "sticky left-0 z-20 bg-slate-50" : ""}`}
                  style={actionColumnFrozen ? { left: 0 } : undefined}
                />
              )}
              {visibleColumns.map((column) => {
                const frozen = frozenInfo(column.key);
                return (
                  <th
                    className={`border-r border-slate-200 px-3 py-1 last:border-r-0 ${frozen.isFrozen ? "sticky z-20 bg-slate-50" : ""}`}
                    key={`filter-${column.key}`}
                    style={frozen.isFrozen ? { left: frozen.left } : undefined}
                  >
                    {column.key === "serial_no" ? null : (
                      <input
                        aria-label={`Filter ${column.label}`}
                        className="h-7 w-full rounded-md border border-slate-200 bg-white px-2 text-xs font-semibold normal-case text-slate-950 outline-none focus:border-navy-400"
                        onChange={(event) => setColumnFilters((current) => ({ ...current, [column.key]: event.target.value }))}
                        placeholder="Filter"
                        value={columnFilters[column.key] ?? ""}
                      />
                    )}
                  </th>
                );
              })}
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td className="px-4 py-8 font-bold text-slate-500" colSpan={visibleColumns.length + (actionColumnHidden ? 0 : 1)}><LoadingIndicator label="Loading TaskLine rows..." /></td></tr>
              ) : pagedRows.length ? pagedRows.map((row, rowIndex) => {
                const rowNameOptions = nameOptionsForTeam(text(row.team));
                const rowResourceOptions = resourceOptionsForTeam(text(row.team));
                return (
                <tr className="border-b border-slate-100 last:border-b-0" key={row.__id}>
                  {actionColumnHidden ? null : (
                  <td className={`border-r border-slate-100 px-2 py-1 ${actionColumnFrozen ? "sticky left-0 z-[5] bg-white" : ""}`} style={actionColumnFrozen ? { left: 0 } : undefined}>
                    <div className="flex items-center gap-1">
                      <button className="inline-flex size-7 items-center justify-center rounded border border-sky-200 text-sky-700 hover:bg-sky-50" onClick={() => openEditForm(row)} title="Edit row" type="button">
                        <Pencil className="size-3.5" />
                      </button>
                      <button className="inline-flex size-7 items-center justify-center rounded border border-navy-200 text-navy-700 hover:bg-navy-50" onClick={() => viewRowHistory(row)} title="View history" type="button">
                        <History className="size-3.5" />
                      </button>
                      <button
                        aria-label={`Create bill for ${getRowLabel(row, rowsRef.current) || "TaskLine row"}`}
                        className="inline-flex size-7 items-center justify-center rounded border border-lime-200 text-lime-700 transition hover:bg-lime-50 disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={hasTaskLineBillingRecord(row.billing_status)}
                        onClick={() => void openBillingDraft(row)}
                        title={hasTaskLineBillingRecord(row.billing_status) ? "Billing record already created" : "Create billing record"}
                        type="button"
                      >
                        <ReceiptText className="size-3.5" />
                      </button>
                      {row.gstat_appeal_id ? (
                        <button
                          aria-label={`Open linked GSTAT Task Code ${row.gstat_task_code || ""}`}
                          className="inline-flex size-7 items-center justify-center rounded border border-indigo-200 text-indigo-700 transition hover:bg-indigo-50"
                          onClick={() =>
                            setGstatDetailsModal({
                              appealId: row.gstat_appeal_id,
                              taskCode: row.gstat_task_code || ""
                            })
                          }
                          title={`Open GSTAT Task Code ${row.gstat_task_code || ""}`}
                          type="button"
                        >
                          <Scale className="size-3.5" />
                        </button>
                      ) : null}
                      {canDeleteRows && !text(row.__id).startsWith("draft-") ? (
                        <button
                          aria-label={`Delete ${getRowLabel(row, rowsRef.current) || "TaskLine row"}`}
                          className="inline-flex size-7 items-center justify-center rounded border border-rose-200 text-rose-700 transition hover:bg-rose-50"
                          onClick={() => void deleteTaskRow(row)}
                          title="Delete this task (Senior Manager / Partner only)"
                          type="button"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                  </td>
                  )}
                  {visibleColumns.map((column) => {
                    const frozen = frozenInfo(column.key);
                    return (
                      <TaskLineCell
                        column={column}
                        entityOptions={entityOptions}
                        frozenLeft={frozen.left}
                        isFrozen={frozen.isFrozen}
                        key={`${row.__id}-${column.key}`}
                        nameOptions={rowNameOptions}
                        onCellChange={updateRow}
                        onDropdownOpen={handleDropdownOpen}
                        resourceOptions={rowResourceOptions}
                        row={row}
                        sectionOptions={sectionOptions}
                        serialNumber={(tablePage - 1) * taskLinePageSize + rowIndex + 1}
                        stageMasterNames={stageMasterNames}
                        taskMasterNames={taskMasterNames}
                      />
                    );
                  })}
                </tr>
                );
              }) : (
                <tr><td className="px-4 py-8 font-bold text-slate-500" colSpan={visibleColumns.length + (actionColumnHidden ? 0 : 1)}>No TaskLine rows match the current filters.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      ) : null}

      {viewMode === "audit" ? (
        isAuditLoading
          ? <p className="mt-4 rounded-md border border-slate-200 bg-slate-50 px-4 py-8 text-center text-sm font-bold text-slate-500"><LoadingIndicator label="Loading audit trail..." /></p>
          : <TaskLineAuditTable logs={auditLogs} onBack={() => { setViewMode("register"); setSelectedAuditRow(null); }} selectedRow={selectedAuditRow} />
      ) : null}

      {billableReminderOpen ? (
        <div className="fixed inset-0 z-[85] flex items-center justify-center bg-navy-950/55 p-4" onClick={() => setBillableReminderOpen(false)}>
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-lg text-amber-700">₹</div>
              <div className="min-w-0">
                <h3 className="text-base font-black text-navy-800">Pending billable tasks</h3>
                <p className="mt-1 text-sm font-bold text-slate-500">
                  {pendingBillableCount} task{pendingBillableCount === 1 ? "" : "s"} {pendingBillableCount === 1 ? "is" : "are"} done and billable but not yet in the Billing register.
                </p>
                <p className="mt-2 text-xs font-bold text-amber-700">
                  If a task has already been billed, please update its Task Code so it matches the Billing register and drops off this list.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                className="inline-flex h-9 items-center rounded-md border border-slate-200 bg-white px-3 text-sm font-bold text-slate-600 hover:bg-slate-50"
                onClick={() => {
                  window.localStorage.setItem(showBillablesSnoozeKey, String(Date.now() + 4 * 60 * 60 * 1000));
                  setBillableReminderOpen(false);
                }}
                type="button"
              >
                Remind later
              </button>
              <button
                className="inline-flex h-9 items-center rounded-md border border-amber-600 bg-amber-500 px-3 text-sm font-black text-white hover:bg-amber-600"
                onClick={() => {
                  setShowBillablesOnly(true);
                  setBillableReminderOpen(false);
                }}
                type="button"
              >
                Show list
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {formDraft ? (
        <TaskLineForm
          draft={formDraft}
          entityOptions={entityOptions}
          hiddenSectionKeys={hiddenColumnGroupKeys}
          isEdit={Boolean(editingRowId)}
          onChange={updateFormDraft}
          onClose={() => {
            setEditingRowId(null);
            setFormDraft(null);
          }}
          onSubmit={saveFormDraft}
          nameOptionsForTeam={nameOptionsForTeam}
          resourceOptionsForTeam={resourceOptionsForTeam}
          sectionOptions={sectionOptions}
          stageMasterNames={stageMasterNames}
          taskMasterNames={taskMasterNames}
        />
      ) : null}

      {gstatDetailsModal ? (
        <div
          aria-labelledby="linked-gstat-details-title"
          aria-modal="true"
          className="fixed inset-0 z-[80] flex items-center justify-center bg-navy-950/55 p-3 sm:p-5"
          role="dialog"
        >
          <button
            aria-label="Close GSTAT details"
            className="absolute inset-0 cursor-default"
            onClick={() => setGstatDetailsModal(null)}
            type="button"
          />
          <section className="relative flex h-[min(92vh,980px)] w-full max-w-[1500px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-[0_28px_100px_rgba(15,23,42,0.45)]">
            <header className="flex shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
              <div className="min-w-0">
                <p className="text-[10px] font-black uppercase tracking-[0.16em] text-indigo-700">Linked GSTAT matter</p>
                <h3 className="truncate text-lg font-black text-slate-950" id="linked-gstat-details-title">
                  GSTAT Task Code {gstatDetailsModal.taskCode || "—"}
                </h3>
              </div>
              <button
                aria-label="Close GSTAT details"
                className="inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-700 transition hover:bg-slate-50"
                onClick={() => setGstatDetailsModal(null)}
                title="Close"
                type="button"
              >
                <X className="size-4" />
              </button>
            </header>
            <iframe
              className="min-h-0 flex-1 bg-[#f4f6fa]"
              src={`/gstat?appeal=${encodeURIComponent(gstatDetailsModal.appealId)}&taskCode=${encodeURIComponent(gstatDetailsModal.taskCode)}&embed=1`}
              title={`GSTAT details for Task Code ${gstatDetailsModal.taskCode}`}
            />
          </section>
        </div>
      ) : null}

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
                <h3 className="mt-1 text-xl font-black text-slate-950">
                  {billingDraft.task_code ? `Task Code ${billingDraft.task_code}` : `TaskLine row ${billingDraft.rowLabel}`}
                </h3>
                <p className="mt-1 text-sm font-semibold text-slate-500">
                  Review the billing details picked from TaskLine and client records before creating the bill.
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
                hasError={billingFieldErrorsVisible && !text(billingDraft.gstin)}
                label="GSTIN *"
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
              <label>
                <span className="text-[10px] font-black uppercase text-slate-500">POC Email *</span>
                {billingDraft.poc_email_options.length > 1 ? (
                  <select
                    className={`mt-1 h-10 w-full rounded-xl border bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:ring-2 ${
                      billingFieldErrorsVisible && !text(billingDraft.poc_email)
                        ? "border-red-400 ring-2 ring-red-100 focus:border-red-400 focus:ring-red-100"
                        : "border-slate-200 focus:border-navy-300 focus:ring-navy-100"
                    }`}
                    onChange={(event) => updateBillingDraft("poc_email", event.target.value)}
                    value={billingDraft.poc_email}
                  >
                    {billingDraft.poc_email_options.map((option) => (
                      <option key={option}>{option}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    className={`mt-1 h-10 w-full rounded-xl border bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:ring-2 ${
                      billingFieldErrorsVisible && !text(billingDraft.poc_email)
                        ? "border-red-400 ring-2 ring-red-100 focus:border-red-400 focus:ring-red-100"
                        : "border-slate-200 focus:border-navy-300 focus:ring-navy-100"
                    }`}
                    onChange={(event) => updateBillingDraft("poc_email", event.target.value)}
                    type="email"
                    value={billingDraft.poc_email}
                  />
                )}
              </label>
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
              <p
                className={`mt-4 rounded-xl border px-4 py-3 text-sm font-bold ${
                  billingMessage.startsWith("Creating")
                    ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                    : "border-red-200 bg-red-50 text-red-800"
                }`}
              >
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
                onClick={() => void saveBillingDraft()}
                type="button"
              >
                {isSavingBilling ? "Creating..." : "Create"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {billableBreakdown ? (
        <div className="fixed inset-0 z-[86] flex items-center justify-center bg-navy-700/40 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl">
            <p className="text-xs font-black uppercase tracking-[0.14em] text-amber-600">Billables by register</p>
            {billableBreakdown.loading ? (
              <p className="mt-3 text-sm font-bold text-slate-500">Counting billable tasks...</p>
            ) : billableBreakdown.items.length ? (
              <ul className="mt-3 space-y-1.5">
                {billableBreakdown.items.map(([label, count]) => (
                  <li className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-sm font-bold text-slate-900" key={label}>
                    <span>{label}</span>
                    <span className="inline-flex min-w-6 items-center justify-center rounded-full bg-amber-500 px-2 text-xs font-black text-white">{count}</span>
                  </li>
                ))}
                <li className="flex items-center justify-between px-3 pt-2 text-sm font-black text-slate-950">
                  <span>Total</span>
                  <span>{billableBreakdown.items.reduce((sum, [, count]) => sum + count, 0)}</span>
                </li>
              </ul>
            ) : (
              <p className="mt-3 text-sm font-bold text-slate-500">No pending billable tasks.</p>
            )}
            <div className="mt-4 flex justify-end">
              <button
                className="inline-flex h-10 items-center justify-center rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white transition hover:bg-navy-800"
                onClick={() => setBillableBreakdown(null)}
                type="button"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {billingDuplicateNotice ? (
        <div className="fixed inset-0 z-[86] flex items-center justify-center bg-navy-700/40 p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl">
            <p className="text-xs font-black uppercase tracking-[0.14em] text-red-600">Already pushed to Billing</p>
            <p className="mt-2 text-sm font-bold text-slate-900">
              {`Task Code ${billingDuplicateNotice.code} was already pushed to Billing${billingDuplicateNotice.date ? ` on ${billingDuplicateNotice.date}` : ""}. It cannot be entered twice.`}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                className="inline-flex h-10 items-center justify-center rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white transition hover:bg-navy-800"
                onClick={() => setBillingDuplicateNotice(null)}
                type="button"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <ViewOnlyAccessDialog
        message={isCombinedView ? combinedRegisterReadOnlyMessage : undefined}
        onClose={() => setIsViewOnlyDialogOpen(false)}
        open={isViewOnlyDialogOpen}
        title={isCombinedView ? "Read-only overview" : undefined}
      />

      {isMasterOpen ? (
        masterKind === "stage" ? (
          <TaskLineMasterPanel
            addPlaceholder="Add a new stage type"
            emptyText="No stage types yet. Add one above."
            heading="Stage Master"
            masters={stageMasters}
            message={stageMasterMessage}
            onClose={() => setIsMasterOpen(false)}
            onDelete={deleteStageMaster}
            onSave={saveStageMaster}
            subheading="Stage in TaskLine can only be chosen from this list."
            title="Manage stage types"
          />
        ) : (
          <TaskLineMasterPanel
            addPlaceholder="Add a new task type"
            emptyText="No task types yet. Add one above."
            heading="Task Master"
            masters={taskMasters}
            message={masterMessage}
            onClose={() => setIsMasterOpen(false)}
            onDelete={deleteTaskMaster}
            onSave={saveTaskMaster}
            subheading="Tasks in TaskLine can only be chosen from this list."
            title="Manage task types"
          />
        )
      ) : null}
    </section>
  );
}

function buildTaskLineQueryString(
  visibleColumns: TaskLineColumn[],
  options: {
    columnFilters: Record<string, string>;
    dueColorFilter: string[];
    search: string;
    sortState: { dir: "asc" | "desc"; key: string } | null;
    statusFilter: string;
    valueFilters: Record<string, string[]>;
  }
) {
  const params = new URLSearchParams();
  const visibleKeys = new Set(visibleColumns.map((column) => column.key));
  const activeColumnFilters = Object.fromEntries(
    Object.entries(options.columnFilters)
      .filter(([key, value]) => visibleKeys.has(key) && value.trim())
      .sort(([first], [second]) => first.localeCompare(second))
  );
  const activeValueFilters = Object.fromEntries(
    Object.entries(options.valueFilters)
      .filter(([key, values]) => visibleKeys.has(key) && values.length)
      .sort(([first], [second]) => first.localeCompare(second))
  );

  if (options.search.trim()) params.set("q", options.search.trim());
  if (options.statusFilter) params.set("status", options.statusFilter);
  if (options.sortState) {
    params.set("sortKey", options.sortState.key);
    params.set("sortDir", options.sortState.dir);
  }
  if (Object.keys(activeColumnFilters).length) params.set("columnFilters", JSON.stringify(activeColumnFilters));
  if (Object.keys(activeValueFilters).length) params.set("valueFilters", JSON.stringify(activeValueFilters));
  if (options.dueColorFilter.length) params.set("dueColors", JSON.stringify([...options.dueColorFilter].sort()));
  return params.toString();
}

function filterAndSortTaskLineRows(
  sourceRows: TaskLineRow[],
  visibleColumns: TaskLineColumn[],
  options: {
    columnFilters: Record<string, string>;
    dueColorFilter: string[];
    search: string;
    sortState: { dir: "asc" | "desc"; key: string } | null;
    statusFilter: string;
    valueFilters: Record<string, string[]>;
  }
) {
  const query = options.search.trim().toLowerCase();
  const result = sourceRows.filter((row) => {
    const matchesSearch = !query || taskLineColumns.some((column) => text(row[column.key]).toLowerCase().includes(query));
    const matchesStatus = !options.statusFilter || row.status_open_close === options.statusFilter;
    const matchesColumnFilters = visibleColumns.every((column) => {
      const filter = text(options.columnFilters[column.key]).trim().toLowerCase();
      return !filter || text(row[column.key]).toLowerCase().includes(filter);
    });
    const matchesValueFilters = visibleColumns.every((column) => {
      const selected = options.valueFilters[column.key];
      return !selected || selected.includes(text(row[column.key]));
    });
    const matchesDueColor = !options.dueColorFilter.length || options.dueColorFilter.includes(dueDateCategory(text(row.due_date)));

    return matchesSearch && matchesStatus && matchesColumnFilters && matchesValueFilters && matchesDueColor;
  });

  if (!options.sortState) {
    return result;
  }

  const factor = options.sortState.dir === "asc" ? 1 : -1;
  const sortKey = options.sortState.key;
  const sortType = taskLineColumnByKey.get(sortKey)?.type;

  return [...result].sort((first, second) => {
    const rawA = text(first[sortKey]);
    const rawB = text(second[sortKey]);

    if (sortType === "date") {
      const dateA = parseTaskLineDueDate(rawA);
      const dateB = parseTaskLineDueDate(rawB);
      if (!dateA && !dateB) return 0;
      if (!dateA) return 1;
      if (!dateB) return -1;
      return factor * (dateA.getTime() - dateB.getTime());
    }

    if (sortType === "number" || sortType === "money") {
      const numA = rawA === "" ? NaN : Number(rawA.replace(/[^0-9.-]/g, ""));
      const numB = rawB === "" ? NaN : Number(rawB.replace(/[^0-9.-]/g, ""));
      const validA = !Number.isNaN(numA);
      const validB = !Number.isNaN(numB);
      if (!validA && !validB) return 0;
      if (!validA) return 1;
      if (!validB) return -1;
      return factor * (numA - numB);
    }

    return factor * rawA.localeCompare(rawB, undefined, { numeric: true });
  });
}

const TaskLineCell = memo(function TaskLineCell({
  column,
  entityOptions,
  frozenLeft,
  isFrozen,
  nameOptions,
  onCellChange,
  onDropdownOpen,
  resourceOptions,
  row,
  sectionOptions,
  serialNumber,
  stageMasterNames,
  taskMasterNames
}: {
  column: TaskLineColumn;
  entityOptions: string[];
  frozenLeft: number;
  isFrozen: boolean;
  nameOptions: string[];
  onCellChange: (rowId: string, key: string, value: string) => void;
  onDropdownOpen: (columnKey: string) => void;
  resourceOptions: string[];
  row: TaskLineRow;
  sectionOptions: string[];
  serialNumber: number;
  stageMasterNames: string[];
  taskMasterNames: string[];
}) {
  const frozenStyle = isFrozen ? { left: frozenLeft } : undefined;
  const rowId = row.__id;
  const columnKey = column.key;
  const onChange = useCallback((value: string) => onCellChange(rowId, columnKey, value), [columnKey, onCellChange, rowId]);
  const onOpen = useCallback(() => onDropdownOpen(columnKey), [columnKey, onDropdownOpen]);

  if (column.key === "serial_no") {
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <span className="block h-7 px-1.5 py-1 font-semibold text-slate-700">{serialNumber}</span>
      </td>
    );
  }

  if (column.key === "task_code") {
    const fullTaskCode = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <span className="block h-7 whitespace-nowrap px-1.5 py-1 font-bold text-navy-700" title={String(fullTaskCode || serialNumber)}>
          {fullTaskCode || serialNumber}
        </span>
      </td>
    );
  }

  if (column.key === "team") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <span className="block truncate px-1 py-1 text-xs font-bold text-slate-700" title="Team is locked to the logged-in user's team">
          {current || "—"}
        </span>
      </td>
    );
  }

  if (["entity", "state_name", "section"].includes(column.key)) {
    const current = row[column.key] ?? "";
    const options = column.key === "entity"
      ? entityOptions
      : column.key === "state_name"
        ? gstinStateNameOptions
        : sectionOptions;
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect
          current={current}
          onChange={onChange}
          onOpen={onOpen}
          options={options}
          placeholder={column.key === "section" ? "Select Section" : `Select ${column.label}`}
        />
      </td>
    );
  }

  if (column.key === "entity_group") {
    return (
      <td className={`border-r border-slate-100 bg-slate-50 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5]" : ""}`} style={frozenStyle}>
        <input className="h-7 w-full cursor-not-allowed border-0 bg-transparent px-1.5 text-xs font-semibold text-slate-600 outline-none" readOnly title="Filled automatically from Entity" value={row[column.key] ?? ""} />
      </td>
    );
  }

  if (column.key === "period") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={current} onChange={onChange} options={financialPeriodOptions} placeholder="Select period" />
      </td>
    );
  }

  if (column.key === "name") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={current} matchNames onChange={onChange} onOpen={onOpen} options={nameOptions} placeholder="Select" />
      </td>
    );
  }

  if (column.key === "resource") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={current} matchNames onChange={onChange} onOpen={onOpen} options={resourceOptions} placeholder="Select" />
      </td>
    );
  }

  if (column.key === "task") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={current} onChange={onChange} onOpen={onOpen} options={taskMasterNames} placeholder="Select task" />
      </td>
    );
  }

  if (column.key === "stage") {
    const current = row[column.key] ?? "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={current} onChange={onChange} onOpen={onOpen} options={stageMasterNames} placeholder="Select stage" />
      </td>
    );
  }

  if (column.key === "billable") {
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={row[column.key] ?? ""} onChange={onChange} options={billableOptions} placeholder="Select" />
      </td>
    );
  }

  if (column.type === "select") {
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${isFrozen ? "sticky z-[5] bg-white" : ""}`} style={frozenStyle}>
        <LazyTaskLineSelect current={row[column.key] ?? ""} onChange={onChange} options={statusOptions} placeholder="Select" />
      </td>
    );
  }

  if (column.type === "date") {
    const dueColor = column.key === "due_date" ? dueDateColorClass(row[column.key] ?? "") : "";
    return (
      <td className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${dueColor} ${isFrozen ? (dueColor ? "sticky z-[5]" : "sticky z-[5] bg-white") : ""}`} style={frozenStyle}>
        <TaskLineDateInput compact onChange={onChange} value={row[column.key] ?? ""} />
      </td>
    );
  }

  const dueColor = column.key === "due_date" ? dueDateColorClass(row[column.key] ?? "") : "";

  return (
    <td
      className={`border-r border-slate-100 px-3 py-1 last:border-r-0 ${dueColor} ${isFrozen ? (dueColor ? "sticky z-[5]" : "sticky z-[5] bg-white") : ""}`}
      style={frozenStyle}
    >
      <input
        className="h-7 w-full rounded-md border border-transparent bg-transparent px-1.5 text-xs font-semibold text-slate-700 outline-none hover:border-slate-200 hover:bg-white focus:border-rose-300 focus:bg-white focus:ring-2 focus:ring-rose-100"
        onChange={(event) => onChange(event.target.value)}
        // Total Agreed Fee takes free text too ("25000 + GST", "per hearing");
        // sorting still reads the number out of whatever is typed.
        type={column.key === "total_agreed_fee" ? "text" : column.type === "number" || column.type === "money" ? "number" : "text"}
        value={row[column.key] ?? ""}
      />
    </td>
  );
});

function LazyTaskLineSelect({
  current,
  matchNames = false,
  onChange,
  onOpen,
  options,
  placeholder
}: {
  current: string;
  matchNames?: boolean;
  onChange: (value: string) => void;
  onOpen?: () => void;
  options: readonly string[];
  placeholder: string;
}) {
  const [isActive, setIsActive] = useState(false);
  const normalizedOptions = matchNames ? canonicalTaskLineNameOptions(options) : options;
  const resolved = matchNames ? resolvePersonOption(current, normalizedOptions) : current;

  function activate() {
    if (!isActive) {
      setIsActive(true);
    }
    onOpen?.();
  }

  return (
    <select
      className={compactSelectClass}
      onBlur={() => setIsActive(false)}
      onMouseEnter={activate}
      onPointerDown={activate}
      onChange={(event) => {
        onChange(event.target.value);
        setIsActive(false);
      }}
      onFocus={activate}
      onMouseDown={activate}
      value={resolved}
    >
      {isActive ? (
        <>
          <option value="">{placeholder}</option>
          {normalizedOptions.filter(Boolean).map((option) => <option key={option} value={option}>{option}</option>)}
          {resolved && !normalizedOptions.includes(resolved) ? <option value={resolved}>{resolved}</option> : null}
        </>
      ) : (
        <option value={resolved}>{resolved || placeholder}</option>
      )}
    </select>
  );
}

function TaskLineForm({
  draft,
  entityOptions,
  hiddenSectionKeys,
  isEdit,
  nameOptionsForTeam,
  onChange,
  onClose,
  onSubmit,
  resourceOptionsForTeam,
  sectionOptions,
  stageMasterNames,
  taskMasterNames
}: {
  draft: TaskLineRow;
  entityOptions: string[];
  hiddenSectionKeys?: Set<string>;
  isEdit: boolean;
  nameOptionsForTeam: (team: string) => string[];
  onChange: (key: string, value: string) => void;
  onClose: () => void;
  onSubmit: () => void;
  resourceOptionsForTeam: (team: string) => string[];
  sectionOptions: string[];
  stageMasterNames: string[];
  taskMasterNames: string[];
}) {
  const [openSections, setOpenSections] = useState<Set<string>>(() => new Set(["core"]));
  const [formError, setFormError] = useState("");
  const [draftingEL, setDraftingEL] = useState(false);
  const [gstatPreview, setGstatPreview] = useState<GstatLinkPreview | null>(null);
  const [isVerifyingGstat, setIsVerifyingGstat] = useState(false);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (gstatPreview) {
          setGstatPreview(null);
        } else {
          onClose();
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [gstatPreview, onClose]);

  function handleFormSubmit() {
    const missing = requiredTaskLineFormKeys.filter((key) => !text(draft[key]));
    if (missing.length) {
      const labels = missing.map((key) => taskLineColumnByKey.get(key)?.label ?? key);
      setFormError(`Please fill the required field${labels.length === 1 ? "" : "s"}: ${labels.join(", ")}.`);
      return;
    }
    setFormError("");
    onSubmit();
  }

  // Draft an Engagement Letter from this task's row — generated and downloaded
  // right here (no page change). The EL format is chosen from the task wording;
  // Entity, GSTIN and Task Code (as EL No) come from the row.
  async function openDraftEL() {
    try {
      setFormError("");
      setDraftingEL(true);
      await downloadTaskEngagementLetter(pickTeam03FormatId(text(draft.task)), {
        entity: text(draft.entity),
        gstin: text(draft.gstin),
        taskCode: text(draft.task_code)
      });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not draft the engagement letter.");
    } finally {
      setDraftingEL(false);
    }
  }

  function toggleSection(key: string) {
    setOpenSections((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  async function verifyGstatTaskCode() {
    const taskCode = text(draft.gstat_task_code);

    if (!taskCode) {
      setFormError("Enter a GSTAT Task Code to verify.");
      return;
    }

    setIsVerifyingGstat(true);
    setFormError("");

    try {
      const response = await fetch(
        `/api/gstat?view=link-preview&taskCode=${encodeURIComponent(taskCode)}`,
        { cache: "no-store" }
      );
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
        linkPreview?: GstatLinkPreview;
      };

      if (!response.ok || !result.linkPreview) {
        setFormError(result.error ?? `Could not verify GSTAT Task Code ${taskCode}.`);
        return;
      }

      setGstatPreview(result.linkPreview);
    } catch {
      setFormError(`Could not verify GSTAT Task Code ${taskCode}.`);
    } finally {
      setIsVerifyingGstat(false);
    }
  }

  function confirmGstatLink() {
    if (!gstatPreview) {
      return;
    }

    onChange("gstat_task_code", gstatPreview.taskCode);
    onChange("gstat_appeal_id", gstatPreview.id);

    const commonFields: Array<[string, string]> = [
      ["entity", gstatPreview.entityName],
      ["state_name", gstatPreview.stateName],
      ["period", gstatPreview.fy],
      ["due_date", gstatPreview.dueDate],
      ["appeal_no", gstatPreview.oiaNo]
    ];

    commonFields.forEach(([field, value]) => {
      if (text(value)) {
        onChange(field, value);
      }
    });

    if (!text(draft.team) && text(gstatPreview.personHandling)) {
      const teamNumber = gstatPreview.personHandling.match(/\d+/)?.[0];
      onChange("team", teamNumber ? `Team-${teamNumber.padStart(2, "0")}` : gstatPreview.personHandling);
    }

    setGstatPreview(null);
    setFormError("");
  }

  function renderField(column: TaskLineColumn) {
    const currentValue = draft[column.key] ?? "";
    const withCurrentValue = (options: string[], value = currentValue) =>
      Array.from(new Set([...options.filter(Boolean), ...(value ? [value] : [])]));

    if (column.key === "gstat_task_code") {
      const isLinked = Boolean(draft.gstat_appeal_id && currentValue);

      return (
        <div key={column.key}>
          <span className="text-[10px] font-black uppercase text-slate-500">{column.label}</span>
          <div className="mt-1 flex gap-2">
            <input
              className={formControlClass}
              inputMode="numeric"
              onChange={(event) => {
                onChange("gstat_task_code", event.target.value);
                onChange("gstat_appeal_id", "");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void verifyGstatTaskCode();
                }
              }}
              placeholder="Enter GSTAT Task Code"
              value={currentValue}
            />
            <button
              className="inline-flex h-10 shrink-0 items-center justify-center rounded-md border border-indigo-200 bg-indigo-50 px-3 text-xs font-black text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isVerifyingGstat || !text(currentValue)}
              onClick={() => void verifyGstatTaskCode()}
              type="button"
            >
              {isVerifyingGstat ? "Checking..." : "Verify Code"}
            </button>
          </div>
          {isLinked ? (
            <div className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-bold text-emerald-800">
              <span>Linked to GSTAT Task Code {currentValue}</span>
              <button
                className="text-rose-700 hover:underline"
                onClick={() => {
                  onChange("gstat_task_code", "");
                  onChange("gstat_appeal_id", "");
                }}
                type="button"
              >
                Remove
              </button>
            </div>
          ) : (
            <p className="mt-1 text-[10px] font-semibold text-slate-500">
              Enter the GSTAT code and verify the basic details before linking.
            </p>
          )}
        </div>
      );
    }

    return (
      <label className={["remarks", "issue", "document_link", "el_reference", "fee_comments"].includes(column.key) ? "xl:col-span-2" : ""} key={column.key}>
        <span className="text-[10px] font-black uppercase text-slate-500">
          {column.label}{requiredTaskLineFormKeys.includes(column.key) ? <span className="text-rose-600"> *</span> : null}
        </span>
        {column.key === "team" ? (
          <TaskLineSearchableSelect
            disabled={Boolean(currentValue)}
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(teamOptions)}
            placeholder="Select team"
            title="Set from your logged-in team"
            value={currentValue}
          />
        ) : ["entity", "state_name", "section"].includes(column.key) ? (
          <TaskLineSearchableSelect
            allowCustom={column.key === "entity"}
            onChange={(value) => onChange(column.key, value)}
            options={
              column.key === "entity"
                ? entityOptions
                : withCurrentValue(
                    column.key === "state_name"
                      ? gstinStateOptions.map(([, state]) => state)
                      : sectionOptions
                  )
            }
            placeholder={column.key === "section" ? "Select Section" : `Select ${column.label}`}
            value={currentValue}
          />
        ) : column.key === "entity_group" ? (
          <input
            className={`${formControlClass} ${entityOptions.some((entity) => normalizeOptionKey(entity) === normalizeOptionKey(draft.entity)) ? "cursor-not-allowed bg-slate-50 text-slate-600" : ""}`}
            onChange={(event) => onChange(column.key, event.target.value)}
            readOnly={entityOptions.some((entity) => normalizeOptionKey(entity) === normalizeOptionKey(draft.entity))}
            title={entityOptions.some((entity) => normalizeOptionKey(entity) === normalizeOptionKey(draft.entity)) ? "Filled automatically from Entity" : "Enter an Entity Group for this custom entity"}
            value={currentValue}
          />
        ) : column.key === "period" ? (
          <>
            <input
              className={formControlClass}
              list="taskline-period-options"
              onChange={(event) => onChange(column.key, event.target.value)}
              placeholder="Select or type a period"
              value={currentValue}
            />
            <datalist id="taskline-period-options">
              {financialPeriodOptions.map((period) => <option key={period} value={period} />)}
            </datalist>
          </>
        ) : column.type === "date" ? (
          <TaskLineDateInput onChange={(value) => onChange(column.key, value)} value={currentValue} />
        ) : column.key === "name" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(
              nameOptionsForTeam(draft.team ?? ""),
              resolvePersonOption(currentValue, nameOptionsForTeam(draft.team ?? ""))
            )}
            placeholder="Select"
            value={resolvePersonOption(currentValue, nameOptionsForTeam(draft.team ?? ""))}
          />
        ) : column.key === "resource" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(
              resourceOptionsForTeam(draft.team ?? ""),
              resolvePersonOption(currentValue, resourceOptionsForTeam(draft.team ?? ""))
            )}
            placeholder="Select"
            value={resolvePersonOption(currentValue, resourceOptionsForTeam(draft.team ?? ""))}
          />
        ) : column.key === "task" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(taskMasterNames)}
            placeholder="Select task"
            value={currentValue}
          />
        ) : column.key === "stage" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(["Open", ...stageMasterNames.filter((name) => name !== "Open")])}
            placeholder="Select stage"
            value={currentValue}
          />
        ) : column.key === "billable" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(billableOptions)}
            placeholder="Select"
            value={currentValue}
          />
        ) : column.key === "billing_status" ? (
          <input
            className={formControlClass}
            onChange={(event) => onChange(column.key, event.target.value)}
            placeholder="e.g. To be Billed, Billed, Partially Billed, On Hold, NA"
            value={currentValue}
          />
        ) : column.type === "select" ? (
          <TaskLineSearchableSelect
            onChange={(value) => onChange(column.key, value)}
            options={withCurrentValue(statusOptions)}
            placeholder="Select"
            value={currentValue}
          />
        ) : (
          <input
            className={formControlClass}
            onChange={(event) => onChange(column.key, event.target.value)}
            type={column.key === "total_agreed_fee" ? "text" : column.type === "number" || column.type === "money" ? "number" : "text"}
            value={currentValue}
          />
        )}
      </label>
    );
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-navy-700/45 px-4 py-6">
      <section className="flex h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-[0_24px_90px_rgba(15,23,42,0.30)]">
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.14em] text-rose-700">{isEdit ? "Edit TaskLine row" : "New TaskLine row"}</p>
            <h3 className="mt-1 text-2xl font-black text-slate-950">{isEdit ? "Update task entry" : "Create task entry"}</h3>
          </div>
          <button className="inline-flex size-9 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50" onClick={onClose} title="Close form" type="button">
            <X className="size-4" />
          </button>
        </header>

        {formError ? (
          <div className="border-b border-rose-200 bg-rose-50 px-5 py-2.5 text-sm font-bold text-rose-700">{formError}</div>
        ) : null}

        <div className="min-h-0 flex-1 space-y-3 overflow-auto p-5">
          {taskLineFormSections.map((section) => {
            if (hiddenSectionKeys?.has(section.key)) {
              return null;
            }
            const sectionColumns = section.columns
              .map((key) => taskLineFormColumnByKey.get(key))
              .filter((column): column is TaskLineColumn => Boolean(column));
            if (!sectionColumns.length) {
              return null;
            }
            const isOpen = openSections.has(section.key);
            return (
              <div className="overflow-hidden rounded-xl border border-slate-200" key={section.key}>
                <button
                  className="flex w-full items-center justify-between gap-2 bg-slate-50 px-4 py-2.5 text-left transition hover:bg-slate-100"
                  onClick={() => toggleSection(section.key)}
                  type="button"
                >
                  <span className="flex items-center gap-2 text-xs font-black uppercase tracking-wide text-slate-700">
                    {section.label}
                    <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-black text-slate-600">{sectionColumns.length}</span>
                  </span>
                  <ChevronDown className={`size-4 text-slate-500 transition ${isOpen ? "rotate-180" : ""}`} />
                </button>
                {isOpen ? (
                  <div className="grid gap-3 border-t border-slate-200 p-4 md:grid-cols-2 xl:grid-cols-4">
                    {sectionColumns.map((column) => renderField(column))}
                    {section.key === "billing" ? (
                      <div className="flex items-end">
                        <button
                          className={`${buttonClass("light")} w-full`}
                          onClick={() => window.open("/engagement-letter", "_blank", "noopener,noreferrer")}
                          type="button"
                        >
                          <ReceiptText className="size-4" />
                          Create EL
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button
            className="mr-auto inline-flex h-10 items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-3 text-sm font-black text-emerald-700 transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={draftingEL}
            onClick={openDraftEL}
            title="Draft and download an Engagement Letter from this task's data"
            type="button"
          >
            <ReceiptText className="size-4" />
            {draftingEL ? "Drafting..." : "Draft EL"}
          </button>
          <button className={buttonClass("light")} onClick={onClose} type="button">Cancel</button>
          <button className={buttonClass("primary")} onClick={handleFormSubmit} type="button">
            {isEdit ? <Pencil className="size-4" /> : <Plus className="size-4" />}
            {isEdit ? "Save Changes" : "Create"}
          </button>
        </footer>
      </section>

      {gstatPreview ? (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-navy-950/45 p-4 backdrop-blur-[2px]">
          <button
            aria-label="Close GSTAT confirmation"
            className="absolute inset-0 cursor-default"
            onClick={() => setGstatPreview(null)}
            type="button"
          />
          <section
            aria-labelledby="gstat-link-confirmation-title"
            aria-modal="true"
            className="relative w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
            role="dialog"
          >
            <header className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.14em] text-indigo-700">Confirm GSTAT link</p>
                <h4 className="mt-1 text-xl font-black text-slate-950" id="gstat-link-confirmation-title">
                  Is this the correct GSTAT matter?
                </h4>
                <p className="mt-1 text-xs font-semibold text-slate-500">
                  Confirming will fill the matching TaskLine fields automatically.
                </p>
              </div>
              <button
                className="inline-flex size-9 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50"
                onClick={() => setGstatPreview(null)}
                title="Close"
                type="button"
              >
                <X className="size-4" />
              </button>
            </header>

            <div className="grid gap-3 p-5 sm:grid-cols-2">
              {[
                ["Task Code", gstatPreview.taskCode],
                ["Entity Name", gstatPreview.entityName],
                ["Due Date", gstatPreview.dueDate],
                ["State Name", gstatPreview.stateName],
                ["Status", gstatPreview.status],
                ["Person Handling", gstatPreview.personHandling],
                ["Financial Year", gstatPreview.fy],
                ["OIA No.", gstatPreview.oiaNo],
                ["ARN of First Appeal", gstatPreview.arn],
                ["Next Hearing Date", gstatPreview.nextHearingDate]
              ].map(([label, value]) => (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5" key={label}>
                  <p className="text-[10px] font-black uppercase tracking-wide text-slate-500">{label}</p>
                  <p className="mt-1 break-words text-sm font-bold text-slate-900">{value || "-"}</p>
                </div>
              ))}
            </div>

            <footer className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
              <button className={buttonClass("light")} onClick={() => setGstatPreview(null)} type="button">
                Use another code
              </button>
              <button className={buttonClass("primary")} onClick={confirmGstatLink} type="button">
                <Check className="size-4" />
                Confirm and link
              </button>
            </footer>
          </section>
        </div>
      ) : null}
    </div>
  );
}


function TaskLineSearchableSelect({
  allowCustom = false,
  disabled = false,
  onChange,
  options,
  placeholder,
  title,
  value
}: {
  allowCustom?: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
  options: string[];
  placeholder: string;
  title?: string;
  value: string;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [menuPosition, setMenuPosition] = useState({ left: 0, maxHeight: 280, top: 0, width: 0 });
  const normalizedOptions = useMemo(
    () => {
      if (!isOpen) {
        return value ? [value] : [];
      }
      return Array.from(new Set(options.map((option) => text(option)).filter(Boolean)));
    },
    [isOpen, options, value]
  );
  const visibleOptions = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    if (!normalizedQuery) {
      return normalizedOptions;
    }
    return normalizedOptions.filter((option) => option.toLocaleLowerCase().includes(normalizedQuery));
  }, [normalizedOptions, query]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target;
      if (
        target instanceof Node &&
        !buttonRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setIsOpen(false);
        setQuery("");
      }
    }
    function onResize() {
      setIsOpen(false);
      setQuery("");
    }
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", onResize);
    };
  }, [isOpen]);

  function openMenu() {
    if (disabled || !buttonRef.current) {
      return;
    }
    const rect = buttonRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openBelow = spaceBelow >= 220 || spaceBelow >= spaceAbove;
    const maxHeight = Math.max(150, Math.min(320, openBelow ? spaceBelow : spaceAbove));
    setMenuPosition({
      left: rect.left,
      maxHeight,
      top: openBelow ? rect.bottom + 4 : Math.max(8, rect.top - maxHeight - 4),
      width: rect.width
    });
    setQuery("");
    setIsOpen(true);
  }

  function selectValue(nextValue: string) {
    onChange(nextValue);
    setIsOpen(false);
    setQuery("");
  }

  return (
    <div
      className="mt-1"
      onKeyDown={(event) => {
        if (event.key === "Escape" && isOpen) {
          event.preventDefault();
          event.stopPropagation();
          setIsOpen(false);
          setQuery("");
          buttonRef.current?.focus();
        }
      }}
    >
      <button
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        className={`flex h-10 w-full items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-3 text-left text-sm font-bold text-slate-900 outline-none transition focus:border-rose-300 focus:ring-2 focus:ring-rose-100 ${disabled ? "cursor-not-allowed bg-slate-50 text-slate-600" : "hover:border-slate-300"}`}
        disabled={disabled}
        onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
        ref={buttonRef}
        title={value || title || placeholder}
        type="button"
      >
        <span className={`min-w-0 flex-1 truncate ${value ? "" : "text-slate-500"}`} title={value || undefined}>
          {value || placeholder}
        </span>
        <ChevronDown className={`size-4 shrink-0 text-slate-500 transition ${isOpen ? "rotate-180" : ""}`} />
      </button>
      {isOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              className="fixed z-[120] overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl"
              ref={menuRef}
              style={{ left: menuPosition.left, top: menuPosition.top, width: menuPosition.width }}
            >
              <div className="border-b border-slate-200 bg-white p-2">
                <label className="flex h-9 items-center gap-2 rounded-md border border-slate-200 px-2 focus-within:border-rose-300 focus-within:ring-2 focus-within:ring-rose-100">
                  <Search className="size-4 shrink-0 text-slate-400" />
                  <input
                    autoFocus
                    className="min-w-0 flex-1 border-0 bg-transparent text-sm font-semibold text-slate-900 outline-none"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      const customValue = query.trim();
                      if (event.key === "Enter" && allowCustom && customValue) {
                        event.preventDefault();
                        selectValue(customValue);
                      }
                    }}
                    placeholder={allowCustom ? "Search or enter a new entity" : `Search ${placeholder.replace(/^Select\s*/i, "").toLowerCase() || "options"}`}
                    value={query}
                  />
                </label>
              </div>
              <div className="overflow-y-auto p-1" role="listbox" style={{ maxHeight: Math.max(90, menuPosition.maxHeight - 58) }}>
                {value ? (
                  <button
                    className="flex w-full items-center rounded-md px-3 py-2 text-left text-sm font-semibold text-slate-500 hover:bg-slate-50"
                    onClick={() => selectValue("")}
                    type="button"
                  >
                    Clear selection
                  </button>
                ) : null}
                {allowCustom && query.trim() && !normalizedOptions.some((option) => option.toLocaleLowerCase() === query.trim().toLocaleLowerCase()) ? (
                  <button
                    className="flex w-full items-center rounded-md bg-emerald-50 px-3 py-2 text-left text-sm font-black text-emerald-800 hover:bg-emerald-100"
                    onClick={() => selectValue(query.trim())}
                    type="button"
                  >
                    Use “{query.trim()}”
                  </button>
                ) : null}
                {visibleOptions.length ? (
                  visibleOptions.map((option) => (
                    <button
                      aria-selected={option === value}
                      className={`flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm font-bold transition ${option === value ? "bg-navy-700 text-white" : "text-slate-800 hover:bg-navy-50 hover:text-navy-800"}`}
                      key={option}
                      onClick={() => selectValue(option)}
                      role="option"
                      title={option}
                      type="button"
                    >
                      <span className="min-w-0 flex-1 truncate" title={option}>{option}</span>
                      {option === value ? <Check className="size-4 shrink-0" /> : null}
                    </button>
                  ))
                ) : (
                  <p className="px-3 py-4 text-center text-sm font-semibold text-slate-500">No matching options</p>
                )}
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

function TaskLineDateInput({ compact = false, onChange, value }: { compact?: boolean; onChange: (value: string) => void; value: string }) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  function commitManualValue(input: HTMLInputElement) {
    const normalized = normalizeEditableTaskLineDate(draft);
    if (normalized === null) {
      input.setCustomValidity("Enter a valid date in DD-MM-YYYY format.");
      input.reportValidity();
      setDraft(value);
      return;
    }

    input.setCustomValidity("");
    setDraft(normalized);
    if (normalized !== value) onChange(normalized);
  }

  return (
    <div className={`relative ${compact ? "" : "mt-1"}`}>
      <input
        aria-label="Date in DD-MM-YYYY format"
        className={compact
          ? "h-7 w-full rounded-md border border-transparent bg-transparent py-1 pl-1.5 pr-8 text-xs font-semibold text-slate-700 outline-none hover:border-slate-200 hover:bg-white focus:border-rose-300 focus:bg-white focus:ring-2 focus:ring-rose-100"
          : `${formControlClass.replace("mt-1 ", "")} pr-10`}
        onBlur={(event) => commitManualValue(event.currentTarget)}
        onChange={(event) => {
          event.currentTarget.setCustomValidity("");
          setDraft(event.target.value);
        }}
        placeholder="dd-mm-yyyy"
        type="text"
        value={draft}
      />
      <label className={`absolute right-1 top-1/2 -translate-y-1/2 cursor-pointer rounded text-slate-500 hover:bg-slate-100 hover:text-navy-700 ${compact ? "p-1" : "p-2"}`} title="Open calendar">
        <CalendarDays className={compact ? "size-3.5" : "size-4"} />
        <input
          aria-label="Choose date from calendar"
          className="absolute inset-0 size-full cursor-pointer opacity-0"
          onChange={(event) => {
            const normalized = normalizeEditableTaskLineDate(event.target.value) ?? "";
            setDraft(normalized);
            onChange(normalized);
          }}
          tabIndex={-1}
          type="date"
          value={displayDateToIso(draft)}
        />
      </label>
    </div>
  );
}

/**
 * `scope: "all"` comes from the personal team board, which counts every kind of
 * task rather than only notices and appeals, optionally narrowed to one task
 * type or one person.
 */
type PendencyFocus = {
  due: "month" | "overdue" | "soon" | "today" | null;
  kinds: PendencyKind[];
  name: string;
  scope: "all" | "kinds";
  task: string;
  team: string;
};

function readPendencyFocus(search: string): PendencyFocus | null {
  const params = new URLSearchParams(search);

  if (params.get("pendency") !== "1") {
    return null;
  }

  const due = params.get("due");
  const requested = [params.get("kind") ?? "", ...(params.get("kinds") ?? "").split(",")]
    .map((value) => value.trim())
    .filter((value): value is PendencyKind => pendencyKinds.includes(value as PendencyKind));

  return {
    due: due === "overdue" || due === "soon" || due === "month" || due === "today" ? due : null,
    kinds: Array.from(new Set(requested)),
    name: text(params.get("name")),
    scope: params.get("scope") === "all" ? "all" : "kinds",
    task: text(params.get("task")),
    team: text(params.get("team"))
  };
}

/** A Task cell against a board label, where "Not set" means blank. */
function matchesFocusLabel(value: unknown, expected: string) {
  const actual = String(value ?? "").trim();
  return expected === teamFocusEmptyLabel ? !actual : actual.toLowerCase() === expected.toLowerCase();
}

/**
 * A Name cell against a board label. Matched on the normalised person key, so
 * the link works whichever honorific spelling the row happens to carry.
 */
function matchesFocusName(value: unknown, expected: string) {
  if (expected === teamFocusEmptyLabel) {
    return !String(value ?? "").trim();
  }

  return isSamePersonName(value, expected);
}

/**
 * Rows behind a pendency figure on the partner dashboard. Kept in step with
 * lib/pendency.ts so the count there and the list here always agree.
 */
function matchesPendencyFocus(row: TaskLineRow, focus: PendencyFocus) {
  if (!isPendingMatter(row.stage, row.status_open_close)) {
    return false;
  }

  if (focus.scope === "all") {
    // The team board leaves personal hearings out, so its links must too.
    if (isPersonalHearingTask(row.task)) {
      return false;
    }
  } else {
    const kind = classifyPendencyKind(row.task);

    if (!kind || (focus.kinds.length && !focus.kinds.includes(kind))) {
      return false;
    }
  }

  if (focus.task && !matchesFocusLabel(row.task, focus.task)) {
    return false;
  }

  if (focus.name && !matchesFocusName(row.name, focus.name)) {
    return false;
  }

  if (focus.team && teamMatchKey(row.team) !== teamMatchKey(focus.team)) {
    return false;
  }

  if (focus.due) {
    const today = todayKey();

    if (focus.due === "today") {
      return pendencyUrgency(row.due_date, today) === "today";
    }

    if (focus.due === "month") {
      return isDueThisMonth(row.due_date, today);
    }

    const state = pendencyDueState(row.due_date, today, dueSoonCutoffKey(today));
    return focus.due === "overdue" ? state === "overdue" : state === "dueSoon";
  }

  return true;
}

function pendencyFocusLabel(focus: PendencyFocus) {
  const kind =
    focus.scope === "all"
      ? focus.task
        ? focus.task
        : focus.name
          ? `tasks with ${focus.name}`
          : "tasks"
      : focus.kinds.length
        ? focus.kinds.map((item) => pendencyKindShortLabels[item]).join(" and ")
        : "matters";
  const team = focus.team ? ` for ${focus.team}` : " across all teams";
  const due =
    focus.due === "overdue"
      ? ", overdue"
      : focus.due === "soon"
        ? ", due within 7 days"
        : focus.due === "month"
          ? ", due this month"
          : focus.due === "today"
            ? ", due today"
            : "";

  return `Pending ${kind}${team}${due}`;
}

const gstinStateNameOptions = gstinStateOptions.map(([, state]) => state);
const canonicalOptionsCache = new WeakMap<readonly string[], string[]>();

function canonicalTaskLineNameOptions(options: readonly string[]) {
  const cached = canonicalOptionsCache.get(options);
  if (cached) {
    return cached;
  }
  const normalized = Array.from(new Set(options.map(canonicalTaskLineName).filter(Boolean)));
  canonicalOptionsCache.set(options, normalized);
  return normalized;
}

const compactSelectClass = "h-7 w-full rounded-md border border-slate-200 bg-white pl-2 pr-7 text-xs font-bold outline-none focus:border-rose-300 focus:ring-2 focus:ring-rose-100";
const formControlClass = "mt-1 h-10 w-full rounded-md border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-rose-300 focus:ring-2 focus:ring-rose-100";
const formSelectControlClass = `${formControlClass} pr-9`;

function TaskLineColumnOptionsPanel({
  frozenColumnKeys,
  hiddenColumnKeys,
  onApply,
  onClose,
  orderedColumns
}: {
  frozenColumnKeys: Set<string>;
  hiddenColumnKeys: Set<string>;
  onApply: (layout: TaskLineColumnLayout) => void;
  onClose: () => void;
  orderedColumns: TaskLineColumn[];
}) {
  const [draftHiddenColumnKeys, setDraftHiddenColumnKeys] = useState<Set<string>>(() => new Set(hiddenColumnKeys));
  const [draftFrozenColumnKeys, setDraftFrozenColumnKeys] = useState<Set<string>>(() => new Set(frozenColumnKeys));
  const [draftOrder, setDraftOrder] = useState<string[]>(() => orderedColumns.map((column) => column.key));
  const draftColumns = useMemo(
    () => draftOrder.map((key) => taskLineColumnByKey.get(key)).filter((column): column is TaskLineColumn => Boolean(column)),
    [draftOrder]
  );

  function toggleHiddenKey(key: string) {
    setDraftHiddenColumnKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  function toggleFrozenKey(key: string) {
    setDraftFrozenColumnKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  function toggleColumn(column: TaskLineColumn) {
    setDraftHiddenColumnKeys((current) => {
      const next = new Set(current);
      if (next.has(column.key)) {
        next.delete(column.key);
      } else {
        next.add(column.key);
      }
      return next;
    });
  }

  function toggleFreeze(column: TaskLineColumn) {
    setDraftFrozenColumnKeys((current) => {
      const next = new Set(current);
      if (next.has(column.key)) {
        next.delete(column.key);
      } else {
        next.add(column.key);
      }
      return next;
    });
  }

  function moveColumn(column: TaskLineColumn, direction: "down" | "up") {
    setDraftOrder((current) => {
      const index = current.indexOf(column.key);
      const nextIndex = direction === "up" ? index - 1 : index + 1;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.length) {
        return current;
      }

      const next = [...current];
      [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
      return next;
    });
  }

  return (
    <div className="absolute right-0 top-12 z-40 w-[390px] rounded-md border border-slate-200 bg-white p-3 text-slate-950 shadow-2xl">
      <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.14em] text-rose-700">Columns</p>
          <p className="mt-1 text-sm font-bold text-slate-500">Hide, reorder, or freeze (pin) columns to the left.</p>
        </div>
        <button className="rounded-md border border-slate-200 px-2 py-1 text-xs font-black text-slate-700" onClick={onClose} type="button">Close</button>
      </div>
      <div className="mt-3 max-h-[420px] space-y-2 overflow-y-auto pr-1">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2 py-2">
          <label className="flex min-w-0 cursor-pointer items-center gap-2">
            <input checked={!draftHiddenColumnKeys.has(actionColumnKey)} onChange={() => toggleHiddenKey(actionColumnKey)} type="checkbox" />
            <span className="min-w-0 truncate text-sm font-bold text-slate-700">Actions</span>
          </label>
          <button
            aria-label="Freeze Actions"
            className={`inline-flex size-7 items-center justify-center rounded-md border transition ${
              draftFrozenColumnKeys.has(actionColumnKey)
                ? "border-navy-600 bg-navy-600 text-white"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            }`}
            onClick={() => toggleFrozenKey(actionColumnKey)}
            title={draftFrozenColumnKeys.has(actionColumnKey) ? "Unfreeze column" : "Freeze column (pin to left)"}
            type="button"
          >
            <Pin className="size-3.5" />
          </button>
          <span />
          <span />
        </div>
        {draftColumns.map((column, index) => (
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md border border-slate-200 px-2 py-2" key={column.key}>
            <label className="flex min-w-0 cursor-pointer items-center gap-2">
              <input checked={!draftHiddenColumnKeys.has(column.key)} onChange={() => toggleColumn(column)} type="checkbox" />
              <span className="min-w-0 truncate text-sm font-bold text-slate-700">{column.label}</span>
            </label>
            <button
              aria-label={`Freeze ${column.label}`}
              className={`inline-flex size-7 items-center justify-center rounded-md border transition ${
                draftFrozenColumnKeys.has(column.key)
                  ? "border-navy-600 bg-navy-600 text-white"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
              onClick={() => toggleFreeze(column)}
              title={draftFrozenColumnKeys.has(column.key) ? "Unfreeze column" : "Freeze column (pin to left)"}
              type="button"
            >
              <Pin className="size-3.5" />
            </button>
            <button
              aria-label={`Move ${column.label} up`}
              className="inline-flex size-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35"
              disabled={index === 0}
              onClick={() => moveColumn(column, "up")}
              type="button"
            >
              <ArrowUp className="size-3.5" />
            </button>
            <button
              aria-label={`Move ${column.label} down`}
              className="inline-flex size-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35"
              disabled={index === draftColumns.length - 1}
              onClick={() => moveColumn(column, "down")}
              type="button"
            >
              <ArrowDown className="size-3.5" />
            </button>
          </div>
        ))}
      </div>
      <div className="mt-3 flex justify-end gap-2 border-t border-slate-200 pt-3">
        <button
          className={buttonClass("light")}
          onClick={() => {
            setDraftOrder(defaultTaskLineColumnOrder);
            setDraftHiddenColumnKeys(new Set());
            setDraftFrozenColumnKeys(new Set());
          }}
          type="button"
        >
          Reset
        </button>
        <button className={buttonClass("primary")} onClick={() => onApply({ frozenColumnKeys: Array.from(draftFrozenColumnKeys), hiddenColumnKeys: Array.from(draftHiddenColumnKeys), order: draftOrder })} type="button">
          Apply
        </button>
      </div>
    </div>
  );
}

function TaskLineAuditTable({
  logs,
  onBack,
  selectedRow
}: {
  logs: TaskLineAuditLog[];
  onBack: () => void;
  selectedRow: TaskLineRow | null;
}) {
  // Rows where nothing actually changed (field/old/new all "-") say nothing -
  // keep the trail focused on real changes.
  const visibleLogs = logs.filter(
    (log) => !((log.field ?? "-") === "-" && (log.oldValue ?? "-") === "-" && (log.newValue ?? "-") === "-")
  );

  return (
    <section className="mt-4 overflow-hidden rounded-md border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-3">
        <History className="size-4 text-rose-700" />
        <div className="min-w-0">
          <h3 className="text-sm font-black uppercase tracking-[0.14em] text-slate-700">
            {selectedRow ? "Task Audit Trail" : "Edit History"}
          </h3>
          {selectedRow ? (
            <p className="mt-0.5 truncate text-xs font-bold text-slate-500">
              {[text(selectedRow.task_code), text(selectedRow.entity), text(selectedRow.task)].filter(Boolean).join(" · ")}
            </p>
          ) : null}
        </div>
        <button
          className="ml-auto inline-flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50"
          onClick={onBack}
          type="button"
        >
          <RotateCcw className="size-3.5" />
          Back to register
        </button>
      </div>
      <div className="max-h-[calc(100vh-130px)] overflow-auto">
        <table className="w-full min-w-[760px] border-collapse text-left text-sm">
          <thead className="sticky top-0 z-10 bg-slate-100 text-[11px] font-semibold uppercase tracking-wide text-slate-600 [&_th]:border-b [&_th]:border-slate-200">
            <tr>
              <th className="px-3 py-2">Time</th>
              <th className="px-3 py-2">Action</th>
              <th className="px-3 py-2">Changed By</th>
              {selectedRow ? null : <th className="px-3 py-2">Task Code</th>}
              <th className="px-3 py-2">Field</th>
              <th className="px-3 py-2">Old Value</th>
              <th className="px-3 py-2">New Value</th>
            </tr>
          </thead>
          <tbody>
            {visibleLogs.length ? visibleLogs.map((log) => (
              <tr className="border-b border-slate-100 last:border-b-0" key={log.id}>
                <td className="px-3 py-2 text-xs font-bold text-slate-500">{formatAuditTime(log.createdAt)}</td>
                <td className="px-3 py-2 font-black text-slate-900">{formatAuditAction(log.action)}</td>
                <td className="px-3 py-2 font-bold text-slate-700">{log.actorName || "-"}</td>
                {selectedRow ? null : (
                  <td className="whitespace-nowrap px-3 py-2 font-black text-navy-700" title={log.rowLabel || ""}>{log.taskCode || "-"}</td>
                )}
                <td className="px-3 py-2 font-semibold text-slate-700">{log.field || "-"}</td>
                <td className="max-w-[280px] whitespace-normal px-3 py-2 font-semibold leading-5 text-slate-500" title={log.oldValue || ""}>{log.oldValue || "-"}</td>
                <td className="max-w-[280px] whitespace-normal px-3 py-2 font-semibold leading-5 text-slate-900" title={log.newValue || ""}>{log.newValue || "-"}</td>
              </tr>
            )) : (
              <tr>
                <td className="px-4 py-8 text-center font-bold text-slate-500" colSpan={selectedRow ? 6 : 7}>{selectedRow ? "No history is available for this task." : "No TaskLine edit history yet."}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
      <p className="text-[10px] uppercase tracking-[0.14em] text-slate-500">{label}</p>
      <p className="mt-1 truncate text-sm text-slate-950">{value}</p>
    </div>
  );
}

function buttonClass(tone: "dark" | "light" | "primary") {
  const base = "inline-flex h-11 items-center justify-center gap-2 rounded-md px-4 text-sm font-black transition disabled:cursor-not-allowed disabled:opacity-50";
  if (tone === "primary") {
    return `${base} bg-navy-700 text-white hover:bg-navy-800`;
  }
  if (tone === "dark") {
    return `${base} bg-navy-700 text-white hover:bg-navy-800`;
  }

  return `${base} border border-slate-200 bg-white text-slate-800 hover:bg-slate-50`;
}

function createEmptyRow(id: string): TaskLineRow {
  return taskLineColumns.reduce<TaskLineRow>(
    (row, column) => {
      row[column.key] = "";
      return row;
    },
    { __id: id }
  );
}

function rowFromImport(rawRow: Record<string, unknown>) {
  return taskLineColumns.reduce<TaskLineRow>(
    (row, column) => {
      const value = rawRow[column.label];
      row[column.key] = column.type === "date" ? normalizeTaskLineDateInput(value) : text(value);
      return row;
    },
    { __id: `import-${crypto.randomUUID()}` }
  );
}


function BillingDraftInput({
  hasError = false,
  label,
  onChange,
  type = "text",
  value
}: {
  hasError?: boolean;
  label: string;
  onChange: (value: string) => void;
  type?: "date" | "number" | "text";
  value: string;
}) {
  return (
    <label>
      <span className="text-[10px] font-black uppercase text-slate-500">{label}</span>
      <input
        className={`mt-1 h-10 w-full rounded-xl border bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:ring-2 ${
          hasError
            ? "border-red-400 ring-2 ring-red-100 focus:border-red-400 focus:ring-red-100"
            : "border-slate-200 focus:border-navy-300 focus:ring-navy-100"
        }`}
        min={type === "number" ? "0" : undefined}
        onChange={(event) => onChange(event.target.value)}
        type={type}
        value={value}
      />
    </label>
  );
}

function normalizeTaskCode(value: unknown) {
  return text(value).toLocaleLowerCase();
}

function normalizeGstin(value: unknown) {
  return String(value ?? "").replace(/[^0-9a-z]/gi, "").toUpperCase();
}

function normalizeClientName(value: unknown) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function stateFromGstin(value: unknown) {
  const code = String(value ?? "").trim().slice(0, 2);
  return gstinStateOptions.find(([stateCode]) => stateCode === code)?.[1] ?? "";
}

function getClientName(row: ClientRegisterRow | null) {
  return String(row?.Particulars ?? row?.name ?? "").trim();
}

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

function hasTaskLineBillingRecord(value: unknown) {
  const status = text(value).toLowerCase();
  return ["draft", "raised", "invoiced", "billed", "tax invoice", "proforma invoice"].includes(status);
}

function normalizeTaskLineDateInput(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return toDisplayDate(value);
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return excelSerialDateToDisplay(value);
  }

  const rawValue = text(value);

  if (!rawValue) {
    return "";
  }

  const excelSerial = Number(rawValue);

  if (/^\d{4,6}(\.0+)?$/.test(rawValue) && Number.isFinite(excelSerial)) {
    return excelSerialDateToDisplay(excelSerial);
  }

  const dayMonthYear = rawValue.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/);

  if (dayMonthYear) {
    const day = Number(dayMonthYear[1]);
    const month = Number(dayMonthYear[2]);
    const year = Number(dayMonthYear[3].length === 2 ? `20${dayMonthYear[3]}` : dayMonthYear[3]);
    return makeDisplayDate(year, month, day);
  }

  const yearMonthDay = rawValue.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);

  if (yearMonthDay) {
    return makeDisplayDate(Number(yearMonthDay[1]), Number(yearMonthDay[2]), Number(yearMonthDay[3]));
  }

  const parsed = new Date(rawValue);
  return Number.isNaN(parsed.getTime()) ? rawValue : toDisplayDate(parsed);
}

function excelSerialDateToDisplay(value: number) {
  const date = new Date(Date.UTC(1899, 11, 30));
  date.setUTCDate(date.getUTCDate() + Math.floor(value));
  return toDisplayDate(date);
}

function makeDisplayDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));

  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return "";
  }

  return toDisplayDate(date);
}

function toDisplayDate(value: Date) {
  return `${pad2(value.getUTCDate())}-${pad2(value.getUTCMonth() + 1)}-${value.getUTCFullYear()}`;
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

async function postTaskLineImportBatch(importRows: TaskLineRow[], apiPath: string) {
  const canRetrySafely = importRows.every((row) => text(row.import_action || "Add").toLowerCase() === "add");

  for (let attempt = 1; attempt <= taskLineImportMaxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), taskLineImportRequestTimeoutMs);
    let response: Response;

    try {
      response = await fetch(apiPath, {
        body: JSON.stringify({ action: "import", importRows, returnRows: false }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        signal: controller.signal
      });
    } catch (error) {
      if (!canRetrySafely || attempt === taskLineImportMaxAttempts) {
        const reason = error instanceof Error && error.name === "AbortError"
          ? "The import request timed out."
          : error instanceof Error
            ? error.message
            : "The import connection failed.";
        throw new Error(`${reason} No duplicate rows were created; please try the import again.`);
      }

      await new Promise((resolve) => window.setTimeout(resolve, taskLineImportRetryDelayMs * attempt));
      continue;
    } finally {
      window.clearTimeout(timeout);
    }

    const result = (await response.json().catch(() => ({}))) as {
      error?: string;
      summary?: { added: number; deleted: number; skipped?: number; updated: number };
    };

    if (response.ok) {
      return result;
    }

    const retryableStatus = response.status === 429 || response.status >= 500;
    if (!canRetrySafely || !retryableStatus || attempt === taskLineImportMaxAttempts) {
      throw new Error(result.error ?? `Could not import TaskLine rows. Server returned ${response.status}.`);
    }

    await new Promise((resolve) => window.setTimeout(resolve, taskLineImportRetryDelayMs * attempt));
  }

  throw new Error("Could not import TaskLine rows.");
}

function hasTaskLineValue(row: TaskLineRow) {
  return taskLineColumns.some((column) => column.key !== "serial_no" && text(row[column.key]).trim());
}

function getRowLabel(row: TaskLineRow | undefined, rows: TaskLineRow[]) {
  if (!row) {
    return "";
  }

  const serialNumber = rows.findIndex((item) => item.__id === row.__id) + 1;
  const name = text(row.name || row.task || row.entity);
  return [serialNumber ? `#${serialNumber}` : "", name].filter(Boolean).join(" - ");
}

function getChangedFields(oldRow: TaskLineRow | undefined, nextRow: TaskLineRow) {
  if (!oldRow) {
    return ["Row saved"];
  }

  return taskLineColumns
    .filter((column) => text(oldRow[column.key]) !== text(nextRow[column.key]))
    .map((column) => column.label);
}

function toDisplayRow(row: TaskLineRow) {
  return taskLineColumns.reduce<Record<string, string>>((result, column) => {
    result[column.label] = row[column.key] ?? "";
    return result;
  }, {});
}

function formatAuditAction(action: string) {
  if (action === "billing.create") {
    return "pushed to billing";
  }

  if (action.startsWith("billing.")) {
    return `billing ${action.replace("billing.", "").replace(/[._]/g, " ")}`;
  }

  return action.replace("taskline.", "").replace(/_/g, " ");
}

function formatAuditTime(value: string) {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(new Date(value));
}

function formatServerAuditLog(log: Record<string, unknown>): TaskLineAuditLog {
  const oldValue = readAuditValue(log.old_value);
  const newValue = readAuditValue(log.new_value);
  const change = text(log.action).startsWith("billing.")
    ? summarizeBillingAuditChange(oldValue, newValue, text(log.action))
    : summarizeAuditChange(oldValue, newValue);

  return {
    action: text(log.action),
    actorName: text(log.actor_name),
    createdAt: text(log.created_at),
    entityId: text(log.entity_id) || readAuditId(log.old_value) || readAuditId(log.new_value),
    field: change.field,
    id: text(log.id) || crypto.randomUUID(),
    newValue: change.newValue,
    oldValue: change.oldValue,
    rowLabel: getAuditRowLabel(oldValue || newValue),
    taskCode: text((newValue ?? oldValue)?.task_code)
  };
}

function readAuditId(value: unknown) {
  if (value && typeof value === "object" && "id" in value) {
    return text((value as { id?: unknown }).id);
  }
  return "";
}

function summarizeAuditChange(oldValue: TaskLineRow | null, newValue: TaskLineRow | null) {
  const summarySource = newValue ?? oldValue;
  if (summarySource && ("added" in summarySource || "updated" in summarySource || "deleted" in summarySource)) {
    return { field: "Import", newValue: summarizeAuditValue(newValue), oldValue: summarizeAuditValue(oldValue) };
  }

  if (oldValue && newValue) {
    const changed = taskLineColumns.filter((column) => text(oldValue[column.key]) !== text(newValue[column.key]));
    if (!changed.length) {
      return { field: "-", newValue: "-", oldValue: "-" };
    }
    return {
      field: changed.map((column) => column.label).join(", "),
      newValue: changed.map((column) => text(newValue[column.key]) || "-").join("; "),
      oldValue: changed.map((column) => text(oldValue[column.key]) || "-").join("; ")
    };
  }

  if (newValue) {
    return { field: "New row", newValue: getAuditRowLabel(newValue) || "New row", oldValue: "-" };
  }

  if (oldValue) {
    return { field: "Deleted row", newValue: "-", oldValue: getAuditRowLabel(oldValue) || "Deleted row" };
  }

  return { field: "-", newValue: "-", oldValue: "-" };
}

// Billing audit entries carry billing-register fields, so they are diffed
// generically (every changed field) instead of against the TaskLine columns.
const billingAuditSkipFields = new Set([
  "created_at",
  "created_by",
  "gstat_appeal_id",
  "id",
  "organisation_id",
  "pushed_by",
  "serial_no",
  "source_module",
  "updated_at",
  "updated_by",
  "version_no"
]);

function billingAuditFieldLabel(field: string) {
  return field.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function summarizeBillingAuditChange(oldValue: TaskLineRow | null, newValue: TaskLineRow | null, action: string) {
  if (oldValue && newValue) {
    const fields = Array.from(new Set([...Object.keys(oldValue), ...Object.keys(newValue)])).filter(
      (field) => !billingAuditSkipFields.has(field)
    );
    const changed = fields.filter((field) => text(oldValue[field]) !== text(newValue[field]));

    if (!changed.length) {
      return { field: "-", newValue: "-", oldValue: "-" };
    }

    return {
      field: changed.map(billingAuditFieldLabel).join(", "),
      newValue: changed.map((field) => text(newValue[field]) || "-").join("; "),
      oldValue: changed.map((field) => text(oldValue[field]) || "-").join("; ")
    };
  }

  const billingRowLabel = (value: TaskLineRow) =>
    [text(value.client), text(value.invoice_no) || text(value.memo_no), text(value.total) ? `Total ${text(value.total)}` : ""]
      .filter(Boolean)
      .join(" · ");

  if (newValue) {
    return {
      field: action === "billing.create" ? "Pushed to Billing" : "New billing row",
      newValue: billingRowLabel(newValue) || "Billing record created",
      oldValue: "-"
    };
  }

  if (oldValue) {
    return {
      field: "Billing row deleted",
      newValue: "-",
      oldValue: billingRowLabel(oldValue) || "Billing record"
    };
  }

  return { field: "-", newValue: "-", oldValue: "-" };
}

function readAuditValue(value: unknown) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as { data?: TaskLineRow } & TaskLineRow;
  return record.data ?? record;
}

function summarizeAuditValue(value: TaskLineRow | null) {
  if (!value) {
    return "";
  }

  if ("added" in value || "updated" in value || "deleted" in value) {
    return [
      `Added: ${text(value.added) || "0"}`,
      `Updated: ${text(value.updated) || "0"}`,
      `Deleted: ${text(value.deleted) || "0"}`
    ].join("; ");
  }

  const priorityKeys = [
    "name",
    "entity",
    "entity_group",
    "task",
    "due_date",
    "stage",
    "status_open_close",
    "poc",
    "pending_from",
    "billing_status",
    "tax_invoice_no",
    "amount_raised",
    "amount_realised"
  ];
  const summaryParts = priorityKeys
    .map((key) => {
      const column = taskLineColumnByKey.get(key);
      const fieldValue = text(value[key]);
      return fieldValue ? `${column?.label ?? key}: ${fieldValue}` : "";
    })
    .filter(Boolean)
    .slice(0, 8);

  if (summaryParts.length) {
    return summaryParts.join("; ");
  }

  const filledFields = taskLineColumns
    .map((column) => {
      const fieldValue = text(value[column.key]);
      return fieldValue ? `${column.label}: ${fieldValue}` : "";
    })
    .filter(Boolean)
    .slice(0, 8);

  return filledFields.length ? filledFields.join("; ") : "Blank row";
}

function getAuditRowLabel(value: TaskLineRow | null) {
  if (!value) {
    return "";
  }

  return [text(value.name), text(value.task), text(value.entity)].filter(Boolean).join(" - ");
}

function blankExportRow() {
  return taskLineColumns.reduce<Record<string, string>>(
    (row, column) => {
      row[column.label] = "";
      return row;
    },
    { [importActionColumn]: "Add" }
  );
}

function addImportActionDropdown(worksheet: XLSX.WorkSheet, rowCount: number) {
  const worksheetWithValidation = worksheet as XLSX.WorkSheet & {
    "!dataValidation"?: Array<Record<string, unknown>>;
  };
  worksheetWithValidation["!dataValidation"] = worksheetWithValidation["!dataValidation"] ?? [];
  worksheetWithValidation["!dataValidation"].push({
    allowBlank: false,
    prompt: "Choose Add, Update, or Delete",
    sqref: `A2:A${rowCount + 1}`,
    type: "list",
    formula1: `"${importActionOptions.join(",")}"`
  });
}

/**
 * Place a column that a saved layout predates straight after the column it
 * follows by default, rather than at the far end of the table.
 */
function mergeTaskLineColumnOrder(savedOrder: string[]) {
  const merged = [...savedOrder];

  defaultTaskLineColumnOrder.forEach((key, defaultIndex) => {
    if (merged.includes(key)) {
      return;
    }

    let insertAt = merged.length;

    for (let previous = defaultIndex - 1; previous >= 0; previous -= 1) {
      const anchor = merged.indexOf(defaultTaskLineColumnOrder[previous]);

      if (anchor >= 0) {
        insertAt = anchor + 1;
        break;
      }
    }

    merged.splice(insertAt, 0, key);
  });

  return merged;
}

function normalizeTaskLineColumnLayout(layout: Partial<TaskLineColumnLayout>): TaskLineColumnLayout {
  const knownColumnKeys = new Set(defaultTaskLineColumnOrder);
  const toggleableKeys = new Set([...defaultTaskLineColumnOrder, actionColumnKey]);
  const savedOrder = Array.isArray(layout.order) ? layout.order.filter((key) => knownColumnKeys.has(key)) : [];
  const order = mergeTaskLineColumnOrder(savedOrder);
  const hiddenColumnKeys = Array.isArray(layout.hiddenColumnKeys)
    ? layout.hiddenColumnKeys.filter((key) => toggleableKeys.has(key))
    : ["serial_no"];
  const frozenColumnKeys = Array.isArray(layout.frozenColumnKeys)
    ? layout.frozenColumnKeys.filter((key) => toggleableKeys.has(key))
    : [actionColumnKey, "team"];

  return { frozenColumnKeys, hiddenColumnKeys, order };
}

function saveTaskLineColumnLayout(layout: TaskLineColumnLayout) {
  if (typeof window === "undefined") {
    return;
  }

  window.localStorage.setItem(taskLineColumnLayoutStorageKey, JSON.stringify(normalizeTaskLineColumnLayout(layout)));
}

function getSavedTaskLineColumnLayout() {
  if (typeof window === "undefined") {
    return { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultTaskLineColumnOrder };
  }

  try {
    const savedLayout = window.localStorage.getItem(taskLineColumnLayoutStorageKey);
    return savedLayout
      ? normalizeTaskLineColumnLayout(JSON.parse(savedLayout) as Partial<TaskLineColumnLayout>)
      : { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultTaskLineColumnOrder };
  } catch {
    return { frozenColumnKeys: [], hiddenColumnKeys: [], order: defaultTaskLineColumnOrder };
  }
}

function saveTaskLineColumnWidths(widths: Record<string, number>) {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.setItem(taskLineColumnWidthsStorageKey, JSON.stringify(widths));
}

function getSavedTaskLineColumnWidths(): Record<string, number> {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    const saved = JSON.parse(window.localStorage.getItem(taskLineColumnWidthsStorageKey) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(saved).filter(
        ([key, width]) =>
          taskLineColumnByKey.has(key) &&
          typeof width === "number" &&
          Number.isFinite(width) &&
          width >= minimumTaskLineColumnWidth &&
          width <= maximumTaskLineColumnWidth
      )
    ) as Record<string, number>;
  } catch {
    return {};
  }
}

type TaskLineFilterInput = {
  columnFilters: Record<string, string>;
  dueColorFilter: string[];
  dueRange: { end: string; preset: string; start: string };
  // Row ids kept visible regardless of the filters, so a row you are editing
  // does not vanish the moment its new value stops matching an active filter.
  keepIds?: Set<string>;
  search: string;
  sortState: { dir: "asc" | "desc"; key: string } | null;
  statusFilter: string;
  valueFilters: Record<string, string[]>;
};

// A row id served twice (older server responses could duplicate rows across
// page boundaries) breaks React's keyed rendering: leftover rows linger in the
// table and ignore the active filters. Keep the first occurrence only.
function dedupeTaskLineRows(sourceRows: TaskLineRow[]) {
  const seen = new Set<string>();
  const result = sourceRows.filter((row) => {
    const id = text(row.__id);
    if (!id || seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
  return result.length === sourceRows.length ? sourceRows : result;
}

function applyTaskLineFilters(sourceRows: TaskLineRow[], filters: TaskLineFilterInput) {
  const query = filters.search.trim().toLowerCase();
  const dueBounds = filters.dueRange.preset
    ? computeDueRangeBounds(filters.dueRange.preset, filters.dueRange.start, filters.dueRange.end)
    : null;
  // Compare value filters with the same normalization the menu uses to build
  // its options (case/space-insensitive), so ticking a value like "Team 03"
  // also keeps rows stored as "team 03" / "TEAM 03".
  const valueFilterSets = Object.entries(filters.valueFilters)
    .filter(([, values]) => values.length)
    .map(([key, values]) => [key, new Set(values.map((value) => normalizeOptionKey(value)))] as const);
  const result = sourceRows.filter((row) => {
    if (filters.keepIds && filters.keepIds.has(text(row.__id))) {
      return true;
    }
    const matchesSearch = !query || taskLineColumns.some((column) => text(row[column.key]).toLowerCase().includes(query));
    const matchesStatus = !filters.statusFilter || text(row.status_open_close) === filters.statusFilter;
    const matchesColumns = Object.entries(filters.columnFilters).every(([key, value]) => {
      const needle = text(value).trim().toLowerCase();
      return !needle || text(row[key]).toLowerCase().includes(needle);
    });
    const matchesValues = valueFilterSets.every(([key, keys]) => keys.has(normalizeOptionKey(row[key])));
    const matchesDueColor = !filters.dueColorFilter.length || filters.dueColorFilter.includes(dueDateCategory(text(row.due_date)));
    let matchesDueRange = true;
    if (dueBounds) {
      const due = parseTaskLineDueDate(text(row.due_date));
      matchesDueRange = Boolean(due) && (!dueBounds.from || due! >= dueBounds.from) && (!dueBounds.to || due! <= dueBounds.to);
    }
    return matchesSearch && matchesStatus && matchesColumns && matchesValues && matchesDueColor && matchesDueRange;
  });

  if (!filters.sortState) {
    return result;
  }

  const factor = filters.sortState.dir === "asc" ? 1 : -1;
  const sortKey = filters.sortState.key;
  const column = taskLineColumnByKey.get(sortKey);
  return [...result].sort((first, second) => {
    const rawA = text(first[sortKey]);
    const rawB = text(second[sortKey]);
    if (column?.type === "date") {
      const dateA = parseTaskLineDueDate(rawA);
      const dateB = parseTaskLineDueDate(rawB);
      if (!dateA && !dateB) return 0;
      if (!dateA) return 1;
      if (!dateB) return -1;
      return factor * (dateA.getTime() - dateB.getTime());
    }
    if (column?.type === "number" || column?.type === "money") {
      const numA = rawA === "" ? Number.NaN : Number(rawA.replace(/[^0-9.-]/g, ""));
      const numB = rawB === "" ? Number.NaN : Number(rawB.replace(/[^0-9.-]/g, ""));
      const validA = !Number.isNaN(numA);
      const validB = !Number.isNaN(numB);
      if (!validA && !validB) return 0;
      if (!validA) return 1;
      if (!validB) return -1;
      return factor * (numA - numB);
    }
    return factor * rawA.localeCompare(rawB, undefined, { numeric: true });
  });
}

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalizeOptionKey(value: unknown) {
  return text(value).toLocaleLowerCase().replace(/\s+/g, " ");
}

function uniqueSortedValues(values: unknown[], includeBlank = false) {
  const unique = new Map<string, string>();
  let hasBlank = false;

  for (const value of values) {
    const display = text(value);

    if (!display) {
      hasBlank = true;
      continue;
    }

    unique.set(normalizeOptionKey(display), unique.get(normalizeOptionKey(display)) ?? display);
  }

  const sortedValues = Array.from(unique.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );

  return includeBlank && hasBlank ? ["", ...sortedValues] : sortedValues;
}

function getFinancialPeriodOptions(now = new Date()) {
  const currentYear = now.getFullYear();
  const currentFinancialYearStart = now.getMonth() >= 3 ? currentYear : currentYear - 1;
  const finalYear = Math.max(2026, currentFinancialYearStart);
  return Array.from({ length: finalYear - 2017 + 1 }, (_, index) => {
    const startYear = 2017 + index;
    return `${startYear}-${String(startYear + 1).slice(-2)}`;
  });
}

function normalizeEditableTaskLineDate(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return "";

  const dmy = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    return makeDisplayDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1])) || null;
  }

  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    return makeDisplayDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) || null;
  }

  return null;
}

function displayDateToIso(value: unknown) {
  const normalized = normalizeEditableTaskLineDate(value);
  if (!normalized) return "";
  const [day, month, year] = normalized.split("-");
  return `${year}-${month}-${day}`;
}

function TaskLineFilterMenu({
  colorOptions,
  colorSelected,
  columnLabel,
  draft,
  hasFilter,
  isLoading,
  menuPos,
  onApply,
  onCancel,
  onClear,
  onSearchChange,
  onSortAsc,
  onSortDesc,
  onToggleAll,
  onToggleColor,
  onToggleValue,
  search,
  visibleOptions
}: {
  colorOptions?: { key: string; label: string; swatch: string }[];
  colorSelected: string[];
  columnLabel: string;
  draft: string[];
  hasFilter: boolean;
  isLoading: boolean;
  menuPos: { left: number; maxHeight: number; top: number };
  onApply: () => void;
  onCancel: () => void;
  onClear: () => void;
  onSearchChange: (value: string) => void;
  onSortAsc: () => void;
  onSortDesc: () => void;
  onToggleAll: () => void;
  onToggleColor: (key: string) => void;
  onToggleValue: (value: string) => void;
  search: string;
  visibleOptions: string[];
}) {
  const { handleMenuKeyDown, highlight, setHighlight } = useFilterMenuKeys({
    itemCount: visibleOptions.length,
    onApply,
    onToggleIndex: (index) => onToggleValue(visibleOptions[index])
  });

  if (typeof document === "undefined") {
    return null;
  }

  const allVisibleSelected = visibleOptions.length > 0 && visibleOptions.every((value) => draft.includes(value));
  const someVisibleSelected = visibleOptions.some((value) => draft.includes(value)) && !allVisibleSelected;

  return createPortal(
    <div
      className="fixed z-[1000] flex w-80 flex-col overflow-hidden rounded-lg border border-slate-300 bg-white p-2 text-left text-slate-900 shadow-2xl"
      data-taskline-filter-menu="true"
      onKeyDown={handleMenuKeyDown}
      style={{ left: menuPos.left, maxHeight: menuPos.maxHeight, top: menuPos.top }}
    >
      <div className="shrink-0 space-y-1 border-b border-slate-200 pb-2">
        <button className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold transition hover:bg-slate-100" onClick={onSortAsc} type="button">
          <span className="flex w-8 items-center justify-center text-xs font-black text-navy-700">A-Z</span>
          Sort A to Z
        </button>
        <button className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold transition hover:bg-slate-100" onClick={onSortDesc} type="button">
          <span className="flex w-8 items-center justify-center text-xs font-black text-navy-700">Z-A</span>
          Sort Z to A
        </button>
      </div>

      {colorOptions ? (
        <div className="mt-2 shrink-0 border-b border-slate-200 pb-2">
          <p className="px-1 pb-1 text-[11px] font-bold uppercase tracking-wide text-slate-500">Filter by colour</p>
          {colorOptions.map((option) => (
            <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm font-semibold text-slate-950 hover:bg-slate-100" key={option.key}>
              <input
                checked={colorSelected.includes(option.key)}
                className="size-4 accent-navy-700"
                onChange={() => onToggleColor(option.key)}
                type="checkbox"
              />
              <span className={`inline-block size-4 shrink-0 rounded ${option.swatch}`} />
              <span className="min-w-0 truncate">{option.label}</span>
            </label>
          ))}
        </div>
      ) : null}

      <button
        className="mt-2 flex w-full shrink-0 items-center gap-2 rounded-md px-2 py-2 text-sm font-semibold text-slate-500 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
        disabled={!hasFilter}
        onClick={onClear}
        type="button"
      >
        <X className="size-4" />
        Clear Filter From &quot;{columnLabel}&quot;
      </button>

      <div className="mt-2 flex shrink-0 justify-end gap-2">
        <button className="inline-flex h-9 items-center justify-center rounded-md border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50" onClick={onCancel} type="button">
          Cancel
        </button>
        <button className="inline-flex h-9 items-center justify-center rounded-md bg-navy-700 px-4 text-sm font-semibold text-white transition hover:bg-navy-800" onClick={onApply} type="button">
          OK
        </button>
      </div>

      <div className="mt-2 flex shrink-0 items-center gap-2 rounded-md border border-slate-300 px-2 py-1.5">
        <Search className="size-4 text-slate-400" />
        <input
          className="min-w-0 flex-1 bg-transparent text-sm font-semibold outline-none placeholder:text-slate-400"
          onChange={(event) => { setHighlight(-1); onSearchChange(event.target.value); }}
          placeholder="Search"
          value={search}
        />
      </div>

      <div className="mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain border border-slate-200 bg-slate-50 p-2">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-slate-950">
          <input
            checked={allVisibleSelected}
            className="size-4 accent-navy-700"
            onChange={onToggleAll}
            ref={(input) => {
              if (input) {
                input.indeterminate = someVisibleSelected;
              }
            }}
            type="checkbox"
          />
          (Select All)
        </label>
        <div className="mt-1 space-y-1">
          {isLoading ? (
            <p className="py-6 text-center text-sm font-semibold text-slate-500"><LoadingIndicator label="Loading values..." /></p>
          ) : visibleOptions.length ? (
            visibleOptions.map((value, optionIndex) => (
              <label className={`flex cursor-pointer items-center gap-2 px-1 text-sm font-semibold text-slate-950${filterOptionHighlightClass(optionIndex === highlight)}`} data-filter-option={optionIndex} key={value || "(blank)"} onMouseEnter={() => setHighlight(optionIndex)}>
                <input checked={draft.includes(value)} className="size-4 accent-navy-700" onChange={() => onToggleValue(value)} type="checkbox" />
                <span className="min-w-0 truncate" title={value || "(Blank)"}>{value || "(Blank)"}</span>
              </label>
            ))
          ) : (
            <p className="py-6 text-center text-sm font-semibold text-slate-500">No values found</p>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

// Due-date conditional colours (matches the TaskLine legend).
// bg-red-200 bg-yellow-300 bg-green-400 bg-blue-300 bg-amber-500 bg-orange-300
const dueColorCategories = [
  { key: "overdue", label: "Overdue", swatch: "bg-red-200" },
  { key: "today", label: "Due Today", swatch: "bg-yellow-300" },
  { key: "d7", label: "Due Within 7 Days", swatch: "bg-green-400" },
  { key: "d15", label: "Due Within 15 Days", swatch: "bg-blue-300" },
  { key: "d30", label: "Due Within 30 Days", swatch: "bg-amber-500" },
  { key: "d90", label: "Due Within 30-90 Days", swatch: "bg-orange-300" },
  { key: "none", label: "No colour (blank / 90+ days)", swatch: "border border-slate-300 bg-white" }
];

function dueDateCategory(value: string): string {
  const due = parseTaskLineDueDate(value);
  if (!due) {
    return "none";
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((due.getTime() - today.getTime()) / 86400000);

  if (diffDays < 0) {
    return "overdue";
  }
  if (diffDays === 0) {
    return "today";
  }
  if (diffDays <= 7) {
    return "d7";
  }
  if (diffDays <= 15) {
    return "d15";
  }
  if (diffDays <= 30) {
    return "d30";
  }
  if (diffDays <= 90) {
    return "d90";
  }
  return "none";
}

function dueDateColorClass(value: string): string {
  const due = parseTaskLineDueDate(value);
  if (!due) {
    return "";
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((due.getTime() - today.getTime()) / 86400000);

  if (diffDays < 0) {
    return "bg-red-200";
  }
  if (diffDays === 0) {
    return "bg-yellow-300";
  }
  if (diffDays <= 7) {
    return "bg-green-400";
  }
  if (diffDays <= 15) {
    return "bg-blue-300";
  }
  if (diffDays <= 30) {
    return "bg-amber-500";
  }
  if (diffDays <= 90) {
    return "bg-orange-300";
  }
  return "";
}

const dueRangePresets = [
  { key: "this_week", label: "This week" },
  { key: "previous_week", label: "Previous week" },
  { key: "this_month", label: "This month" },
  { key: "previous_month", label: "Previous month" },
  { key: "this_quarter", label: "This quarter" },
  { key: "this_year", label: "This year" },
  { key: "previous_year", label: "Previous year" },
  { key: "custom", label: "Custom range" }
];

function dueRangeLabel(range: { end: string; preset: string; start: string }) {
  if (!range.preset) return "";
  if (range.preset === "custom") {
    if (range.start && range.end) return `${range.start} to ${range.end}`;
    if (range.start) return `From ${range.start}`;
    if (range.end) return `Until ${range.end}`;
    return "Custom range";
  }
  return dueRangePresets.find((preset) => preset.key === range.preset)?.label ?? "";
}

function computeDueRangeBounds(preset: string, start: string, end: string): { from: Date | null; to: Date | null } {
  const now = new Date();
  const atStart = (date: Date) => { const value = new Date(date); value.setHours(0, 0, 0, 0); return value; };
  const atEnd = (date: Date) => { const value = new Date(date); value.setHours(23, 59, 59, 999); return value; };
  const weekStart = (date: Date) => { const value = atStart(date); value.setDate(value.getDate() - ((value.getDay() + 6) % 7)); return value; };
  switch (preset) {
    case "this_week": { const from = weekStart(now); const to = new Date(from); to.setDate(from.getDate() + 6); return { from, to: atEnd(to) }; }
    case "previous_week": { const from = weekStart(now); from.setDate(from.getDate() - 7); const to = new Date(from); to.setDate(from.getDate() + 6); return { from, to: atEnd(to) }; }
    case "this_month": return { from: atStart(new Date(now.getFullYear(), now.getMonth(), 1)), to: atEnd(new Date(now.getFullYear(), now.getMonth() + 1, 0)) };
    case "previous_month": return { from: atStart(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: atEnd(new Date(now.getFullYear(), now.getMonth(), 0)) };
    case "this_quarter": { const quarter = Math.floor(now.getMonth() / 3); return { from: atStart(new Date(now.getFullYear(), quarter * 3, 1)), to: atEnd(new Date(now.getFullYear(), quarter * 3 + 3, 0)) }; }
    case "this_year": return { from: atStart(new Date(now.getFullYear(), 0, 1)), to: atEnd(new Date(now.getFullYear(), 11, 31)) };
    case "previous_year": return { from: atStart(new Date(now.getFullYear() - 1, 0, 1)), to: atEnd(new Date(now.getFullYear() - 1, 11, 31)) };
    case "custom": { const from = start ? parseTaskLineDueDate(start) : null; const to = end ? parseTaskLineDueDate(end) : null; return { from: from ? atStart(from) : null, to: to ? atEnd(to) : null }; }
    default: return { from: null, to: null };
  }
}

function parseTaskLineDueDate(value: string): Date | null {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return null;
  }

  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const dmy = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    const date = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  return null;
}

function TaskLineMasterPanel({
  addPlaceholder,
  emptyText,
  heading,
  masters,
  message,
  onClose,
  onDelete,
  onSave,
  subheading,
  title
}: {
  addPlaceholder: string;
  emptyText: string;
  heading: string;
  masters: { id: string; name: string }[];
  message: string;
  onClose: () => void;
  onDelete: (id: string) => void;
  onSave: (name: string, id?: string) => void;
  subheading: string;
  title: string;
}) {
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-navy-700/45 px-4 py-6">
      <section className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-[0_24px_90px_rgba(15,23,42,0.30)]">
        <header className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.14em] text-rose-700">{heading}</p>
            <h3 className="mt-1 text-xl font-black text-slate-950">{title}</h3>
            <p className="mt-1 text-xs font-bold text-slate-500">{subheading}</p>
          </div>
          <button className="inline-flex size-9 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50" onClick={onClose} title="Close" type="button">
            <X className="size-4" />
          </button>
        </header>

        <div className="flex items-center gap-2 border-b border-slate-200 px-5 py-3">
          <input
            className="h-10 flex-1 rounded-md border border-slate-200 bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-rose-300 focus:ring-2 focus:ring-rose-100"
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && newName.trim()) {
                onSave(newName);
                setNewName("");
              }
            }}
            placeholder={addPlaceholder}
            value={newName}
          />
          <button
            className="inline-flex h-10 items-center justify-center gap-1 rounded-md bg-navy-700 px-4 text-sm font-semibold text-white transition hover:bg-navy-800 disabled:opacity-50"
            disabled={!newName.trim()}
            onClick={() => {
              onSave(newName);
              setNewName("");
            }}
            type="button"
          >
            <Plus className="size-4" />
            Add
          </button>
        </div>

        {message ? <p className="border-b border-slate-200 px-5 py-2 text-sm font-bold text-rose-700">{message}</p> : null}

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {masters.length ? (
            <div className="space-y-2">
              {masters.map((master, index) => (
                <div className="flex items-center gap-2 rounded-md border border-slate-200 px-2 py-2" key={master.id}>
                  <span className="w-8 shrink-0 text-center text-xs font-bold text-slate-400">{index + 1}</span>
                  {editingId === master.id ? (
                    <input
                      autoFocus
                      className="h-9 flex-1 rounded-md border border-slate-200 bg-white px-2 text-sm font-bold text-slate-900 outline-none focus:border-rose-300"
                      onChange={(event) => setEditingName(event.target.value)}
                      value={editingName}
                    />
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-sm font-bold text-slate-800">{master.name}</span>
                  )}
                  {editingId === master.id ? (
                    <button
                      className="inline-flex h-8 items-center justify-center rounded-md bg-navy-700 px-3 text-xs font-semibold text-white hover:bg-navy-800"
                      onClick={() => {
                        onSave(editingName, master.id);
                        setEditingId(null);
                      }}
                      type="button"
                    >
                      Save
                    </button>
                  ) : (
                    <button
                      aria-label={`Edit ${master.name}`}
                      className="inline-flex size-8 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50"
                      onClick={() => {
                        setEditingId(master.id);
                        setEditingName(master.name);
                      }}
                      type="button"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                  )}
                  <button
                    aria-label={`Delete ${master.name}`}
                    className="inline-flex size-8 items-center justify-center rounded-md border border-rose-200 text-rose-700 hover:bg-rose-50"
                    onClick={() => onDelete(master.id)}
                    type="button"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="py-8 text-center text-sm font-bold text-slate-500">{emptyText}</p>
          )}
        </div>

        <footer className="flex justify-end border-t border-slate-200 px-5 py-3">
          <button className={buttonClass("light")} onClick={onClose} type="button">Done</button>
        </footer>
      </section>
    </div>
  );
}

function ToolbarMenuItem({
  icon: Icon,
  label,
  onClick
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
      onClick={onClick}
      type="button"
    >
      <Icon className="size-4 shrink-0 text-slate-500" />
      {label}
    </button>
  );
}
