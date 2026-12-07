import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { createClient, type User } from "@supabase/supabase-js";
import { createTransport } from "nodemailer";
import { isViewOnlyRegisterUser, viewOnlyRegisterResponse } from "@/lib/register-access";
import {
  classifyPendencyKind,
  dueSoonCutoffKey,
  emptyKindCounts,
  emptyKindUrgency,
  emptyUrgencyCounts,
  isPendingMatter,
  isPersonalHearingTask,
  monthEndKey,
  pendencyDueState,
  pendencyTeamLabel,
  pendencyUrgency,
  teamFocusEmptyLabel,
  todayKey,
  type PendencySummary,
  type PendencyTeamRow,
  type TeamFocusRow
} from "@/lib/pendency";
import { extraDueRecipientsByTeam, indiaTodayDisplayDate, indiaTodayKey, isEmail, isManagerRoleText, parseEmailAddresses, teamMatchKey } from "@/lib/taskline-reminder-shared";
import { normalizePersonName } from "@/lib/person-name";
import { readPrimaryTeam, readUserTeams, teamIsAllowed, userHasTeam } from "@/lib/user-teams";
import { cookies } from "next/headers";
import { after, NextResponse } from "next/server";

type CookieToSet = { name: string; options: CookieOptions; value: string };
type TaskLineRow = Record<string, string>;
type TaskLineImportRow = TaskLineRow & { import_action?: string; target_id?: string };
type TaskRecord = {
  created_at: string;
  created_by: string | null;
  custom_values: {
    taskline_data?: TaskLineRow;
    workline_module?: string;
  } | null;
  description: string | null;
  due_at: string | null;
  id: string;
  organisation_id: string;
  title: string;
  updated_at: string;
};
type AuditLog = {
  action: string;
  actor_name?: string | null;
  actor_user_id?: string | null;
  created_at: string;
  entity_id: string | null;
  id: string;
  new_value: unknown;
  old_value: unknown;
};
type TaskNotification = {
  due_date: string;
  entity: string;
  id: string;
  kind: "assigned" | "due_tomorrow";
  occurred_at: string;
  task: string;
};
type AccessScope = {
  canViewAll: boolean;
  role: string;
  team: string;
  teams: string[];
};
type TaskLineQuery = {
  columnFilters: Record<string, string>;
  dueColorFilter: string[];
  search: string;
  sortState: { dir: "asc" | "desc"; key: string } | null;
  statusFilter: string;
  valueFilters: Record<string, string[]>;
};

const defaultOrganisationCode = "DCO1433";
const fetchBatchSize = 1000;
const maxTaskLineWindowSize = 400;
const moduleKey = "taskline";
type RegisterKey = "all" | "cestat" | "high_court" | "non_litigation" | "taskline";
const registerKeys = new Set<RegisterKey>(["taskline", "high_court", "cestat", "non_litigation", "all"]);
const combinedRegisterKeys: Exclude<RegisterKey, "all">[] = ["taskline", "non_litigation", "cestat", "high_court"];
const gstatModuleKey = "gstat";
// overviewColumns is defined after taskLineColumns below: the combined view
// carries every register column so no section shows blank cells.
const overviewCacheTtlMs = 60_000;
const overviewCache = new Map<string, { expiresAt: number; rows: TaskLineRow[] }>();

// Full register loads are expensive (count + batched fetches), so warm
// instances keep the records briefly. Every TaskLine mutation clears these
// caches (see writeAuditLog), and explicit client reloads send fresh=1.
const registerRecordsCacheTtlMs = 60_000;
const registerRecordsCache = new Map<string, { expiresAt: number; records: TaskRecord[] }>();

function clearTaskLineCaches() {
  overviewCache.clear();
  registerRecordsCache.clear();
}

function trimToOverviewRow(row: TaskLineRow): TaskLineRow {
  const trimmed: TaskLineRow = {};
  for (const key of overviewColumns) {
    trimmed[key] = row[key] ?? "";
  }
  return trimmed;
}

function overviewCacheKey(organisationId: string, access: AccessScope) {
  return `${organisationId}|${access.canViewAll ? "all" : access.teams.join(",")}`;
}

// The combined view fetches the full taskline_data of every row, so columns
// like Order/SCN Ref. Date, Period, Section and the fee fields show the same
// values as the individual registers.
const overviewTaskSelect = "id,workline_module:custom_values->>workline_module,taskline_data:custom_values->taskline_data";
type LeanOverviewRow = { id: string; taskline_data: TaskLineRow | null; workline_module: string | null };

function leanRowToTaskRecord(row: LeanOverviewRow): TaskRecord {
  const tasklineData: TaskLineRow = row.taskline_data ?? {};
  return {
    created_at: "",
    created_by: null,
    custom_values: { taskline_data: tasklineData, workline_module: row.workline_module ?? undefined },
    description: null,
    due_at: null,
    id: row.id,
    organisation_id: "",
    title: "",
    updated_at: ""
  };
}

function overviewTaskQuery(admin: ReturnType<typeof createAdminClient>, organisationId: string, access: AccessScope) {
  let query = admin
    .from("tasks")
    .select(overviewTaskSelect)
    .eq("organisation_id", organisationId)
    .in("custom_values->>workline_module", modulesForRegister("all"))
    // Bulk-imported rows share created_at, so paging needs the unique id as a
    // tiebreaker - without it page boundaries shift between reads and rows get
    // served twice while others are skipped.
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (!access.canViewAll) {
    const teamValues = Array.from(new Set(access.teams.flatMap(taskLineTeamVariants)));
    query = teamValues.length ? query.in("custom_values->taskline_data->>team", teamValues) : query.eq("id", "00000000-0000-0000-0000-000000000000");
  }
  return query;
}

async function loadOverviewFirstPage(admin: ReturnType<typeof createAdminClient>, organisationId: string, access: AccessScope, limit: number) {
  const { data, error } = await overviewTaskQuery(admin, organisationId, access).range(0, limit - 1);
  if (error) {
    return { error, rows: null };
  }
  const rows = ((data ?? []) as unknown as LeanOverviewRow[])
    .map(leanRowToTaskRecord)
    .filter((record) => isRegisterRecord(record, "all") && canAccessRecord(record, access))
    .map(formatRecord)
    .map(trimToOverviewRow);
  return { error: null, rows };
}

async function loadOverviewRows(admin: ReturnType<typeof createAdminClient>, organisationId: string, access: AccessScope, skipCache = false) {
  const key = overviewCacheKey(organisationId, access);
  const cached = skipCache ? undefined : overviewCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { error: null, rows: cached.rows };
  }

  console.time("taskline:overview:load");
  const gstatPromise = loadGstatRecordsForOverview(admin, access);
  const taskRecords: TaskRecord[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await overviewTaskQuery(admin, organisationId, access).range(from, from + pageSize - 1);
    if (error) {
      return { error, rows: null };
    }
    const batch = ((data ?? []) as unknown as LeanOverviewRow[]).map(leanRowToTaskRecord);
    taskRecords.push(...batch.filter((record) => isRegisterRecord(record, "all") && canAccessRecord(record, access)));
    if (batch.length < pageSize) {
      break;
    }
  }
  const gstatRecords = await gstatPromise;
  if (gstatRecords.error) {
    return { error: gstatRecords.error, rows: null };
  }
  console.timeEnd("taskline:overview:load");

  // Never serve the same record twice: a duplicated id breaks keyed rendering
  // in the register (leftover rows that ignore the active filters).
  const seenIds = new Set<string>();
  const uniqueRecords = [...taskRecords, ...(gstatRecords.data ?? [])].filter((record) => {
    const id = text(record.id);
    if (!id || seenIds.has(id)) {
      return false;
    }
    seenIds.add(id);
    return true;
  });

  // GSTAT: only personal-hearing (GSTAT-PH) rows are shown here; appeals are excluded.
  const rows = uniqueRecords.map(formatRecord).map(trimToOverviewRow);
  overviewCache.set(key, { expiresAt: Date.now() + overviewCacheTtlMs, rows });
  return { error: null, rows };
}
const gstatOrganisationCode = "DCO1433";
const registerLabels: Record<string, string> = {
  cestat: "CESTAT",
  gstat: "GSTAT",
  high_court: "High Court",
  non_litigation: "Non-Litigation",
  taskline: "Litigation"
};
type GstatAppealRow = { data: Record<string, string | number> | null; id: string; row_number: number | null; updated_at?: string | null };
const organisationIdCache = new Map<string, string>();
const taskLineDateColumns = new Set(["due_date", "target_date", "ref_date", "entry_date", "completion_date"]);
const taskLineMoneyColumns = new Set(["total_agreed_fee", "amount_raised", "amount_realised", "counsel_fee", "referral_fee"]);
const taskLineNumberColumns = new Set(["reminder_days"]);
const taskLineColumns = [
  "task_code",
  "gstat_task_code",
  "gstat_appeal_id",
  "team",
  "name",
  "resource",
  "entity_group",
  "entity",
  "state_name",
  "gstin",
  "task",
  "due_date",
  "target_date",
  "stage",
  "status_open_close",
  "billable",
  "remarks",
  "ref_date",
  "ref_no",
  "period",
  "section",
  "issue",
  "refer_other_task",
  "appeal_no",
  "order_type",
  "court_location",
  "engaged_counsel",
  "printing",
  "billing_status",
  "el_reference",
  "tax_invoice_no",
  "realisation_status",
  "reminder_days",
  "reminder_email",
  "remaining_days",
  "status",
  "entry_date",
  "completion_date",
  "poc",
  "pending_from",
  "document_link",
  "total_agreed_fee",
  "amount_raised",
  "amount_realised",
  "counsel_fee",
  "referral_fee",
  "fee_comments",
  "any_other",
  "any_other_1"
];
const overviewColumns = ["__id", "register_name", ...taskLineColumns];

export async function GET(request: Request) {
  const resendSince = text(new URL(request.url).searchParams.get("resend_allocations_since"));

  if (resendSince) {
    return resendAllocationMails(request, resendSince);
  }

  console.time("taskline:requireUser");
  const auth = await requireUser();
  console.timeEnd("taskline:requireUser");

  if ("error" in auth) {
    return auth.error;
  }

  const admin = createAdminClient();
  console.time("taskline:getOrganisationId");
  const organisation = await getOrganisationId(admin, auth.user);
  console.timeEnd("taskline:getOrganisationId");

  if ("error" in organisation) {
    return organisation.error;
  }

  const access = getAccess(auth.user);
  const searchParams = new URL(request.url).searchParams;
  const registerKey = getRegisterKey(searchParams);
  const skipCache = searchParams.get("fresh") === "1";
  const view = searchParams.get("view");

  if (view === "notifications") {
    return loadTaskLineNotifications(admin, organisation.organisationId, auth.user);
  }

  if (view === "calendar") {
    return loadCalendarEvents(admin, organisation.organisationId, auth.user, access);
  }

  if (view === "pendency") {
    return loadPendencySummary(admin, organisation.organisationId, auth.user);
  }

  if (view === "aging") {
    return loadTaskLineAging(admin, organisation.organisationId, access);
  }

  if (view === "billed-codes") {
    return loadBilledTaskCodes(admin, organisation.organisationId);
  }

  if (view === "audit") {
    const entityId = text(searchParams.get("entityId"));

    if (!entityId) {
      return NextResponse.json({ auditLogs: await loadAuditLogs(admin, organisation.organisationId, access, registerKey) });
    }

    if (!isUuid(entityId)) {
      return NextResponse.json({ error: "Invalid TaskLine task id." }, { status: 400 });
    }

    const selectedTask = await admin
      .from("tasks")
      .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
      .eq("id", entityId)
      .eq("organisation_id", organisation.organisationId)
      .maybeSingle();

    if (selectedTask.error) {
      return NextResponse.json({ error: selectedTask.error.message }, { status: 500 });
    }

    const task = selectedTask.data as TaskRecord | null;
    if (!isRegisterRecord(task, registerKey)) {
      return NextResponse.json({ error: "TaskLine task not found." }, { status: 404 });
    }

    if (!canAccessRecord(task, access)) {
      return NextResponse.json({ error: "You do not have access to this task audit trail." }, { status: 403 });
    }

    return NextResponse.json({
      auditLogs: await loadAuditLogs(admin, organisation.organisationId, access, registerKey, entityId, task)
    });
  }

  if (view === "codes") {
    const records = await loadTaskLineRecords(admin, organisation.organisationId, access, registerKey);
    if (records.error) {
      return NextResponse.json({ error: records.error.message }, { status: 500 });
    }
    const codes = (records.data ?? [])
      .map(formatRecord)
      .filter((row) => text(row.task_code))
      .map((row) => ({
        code: text(row.task_code),
        entity: text(row.entity || row.entity_group),
        task: text(row.task),
        team: text(row.team)
      }));
    return NextResponse.json({ codes });
  }

  if (view === "filter-options") {
    const column = text(searchParams.get("column"));

    if (column === "serial_no") {
      return NextResponse.json({ column, values: [] });
    }

    if (!taskLineColumns.includes(column) && column !== "register_name") {
      return NextResponse.json({ error: "Invalid TaskLine filter column." }, { status: 400 });
    }

    const records = await loadTaskLineRecords(admin, organisation.organisationId, access, registerKey);

    if (records.error) {
      return NextResponse.json({ error: records.error.message }, { status: 500 });
    }

    const values = Array.from(
      new Set((records.data ?? []).map((record) => text(formatRecord(record)[column])))
    ).sort((first, second) => first.localeCompare(second, undefined, { numeric: true }));

    return NextResponse.json({ column, values });
  }

  const requestedLimit = Number.parseInt(searchParams.get("limit") ?? "", 10);

  if (Number.isInteger(requestedLimit) && requestedLimit > 0) {
    const offset = Math.max(0, Number.parseInt(searchParams.get("offset") ?? "0", 10) || 0);
    const limit = Math.min(requestedLimit, maxTaskLineWindowSize);
    const query = parseTaskLineQuery(searchParams);

    if (registerKey === "all" && !hasTaskLineQuery(query) && offset === 0) {
      const firstPage = await loadOverviewFirstPage(admin, organisation.organisationId, access, limit);
      if (firstPage.error) {
        return NextResponse.json({ error: firstPage.error.message }, { status: 500 });
      }
      return NextResponse.json({ limit, offset, partial: true, rows: firstPage.rows ?? [], total: (firstPage.rows ?? []).length });
    }

    if (hasTaskLineQuery(query) || registerKey === "all") {
      let sourceRows: TaskLineRow[];
      if (registerKey === "all") {
        const overview = await loadOverviewRows(admin, organisation.organisationId, access);
        if (overview.error) {
          return NextResponse.json({ error: overview.error.message }, { status: 500 });
        }
        sourceRows = overview.rows ?? [];
      } else {
        const records = await loadTaskLineRecords(admin, organisation.organisationId, access, registerKey);
        if (records.error) {
          return NextResponse.json({ error: records.error.message }, { status: 500 });
        }
        sourceRows = (records.data ?? []).map(formatRecord);
      }

      const matchingRows = filterAndSortTaskLineRows(sourceRows, query);
      return NextResponse.json({
        limit,
        offset,
        rows: matchingRows.slice(offset, offset + limit),
        total: matchingRows.length
      });
    }

    const records = await loadTaskLineRecordWindow(admin, organisation.organisationId, access, offset, limit, registerKey);

    if (records.error) {
      return NextResponse.json({ error: records.error.message }, { status: 500 });
    }

    return NextResponse.json({
      limit,
      offset,
      rows: (records.data ?? []).map(formatRecord),
      total: records.count ?? 0
    });
  }

  if (registerKey === "all") {
    const overview = await loadOverviewRows(admin, organisation.organisationId, access, skipCache);
    if (overview.error) {
      return NextResponse.json({ error: overview.error.message }, { status: 500 });
    }
    return NextResponse.json({ rows: overview.rows ?? [] });
  }

  const records = await loadTaskLineRecords(admin, organisation.organisationId, access, registerKey, skipCache);

  if (records.error) {
    return NextResponse.json({ error: records.error.message }, { status: 500 });
  }

  return NextResponse.json({
    rows: (records.data ?? []).map(formatRecord)
  });
}

function parseTaskLineQuery(searchParams: URLSearchParams): TaskLineQuery {
  const allowedColumns = new Set([...taskLineColumns, "register_name"]);
  const rawSortKey = text(searchParams.get("sortKey"));
  const rawSortDir = searchParams.get("sortDir");

  return {
    columnFilters: parseStringRecord(searchParams.get("columnFilters"), allowedColumns),
    dueColorFilter: parseStringArray(searchParams.get("dueColors")),
    search: text(searchParams.get("q")),
    sortState: allowedColumns.has(rawSortKey) && (rawSortDir === "asc" || rawSortDir === "desc")
      ? { dir: rawSortDir, key: rawSortKey }
      : null,
    statusFilter: text(searchParams.get("status")),
    valueFilters: parseStringArrayRecord(searchParams.get("valueFilters"), allowedColumns)
  };
}

function hasTaskLineQuery(query: TaskLineQuery) {
  return Boolean(
    query.search.trim() ||
    query.statusFilter ||
    query.sortState ||
    query.dueColorFilter.length ||
    Object.values(query.columnFilters).some((value) => value.trim()) ||
    Object.values(query.valueFilters).some((values) => values.length)
  );
}

function parseStringRecord(raw: string | null, allowedKeys: Set<string>) {
  const result: Record<string, string> = {};
  const parsed = parseJsonObject(raw);

  for (const [key, value] of Object.entries(parsed)) {
    if (allowedKeys.has(key) && typeof value === "string" && value.trim()) {
      result[key] = value;
    }
  }

  return result;
}

function parseStringArrayRecord(raw: string | null, allowedKeys: Set<string>) {
  const result: Record<string, string[]> = {};
  const parsed = parseJsonObject(raw);

  for (const [key, value] of Object.entries(parsed)) {
    if (!allowedKeys.has(key) || !Array.isArray(value)) {
      continue;
    }

    const values = value.filter((item): item is string => typeof item === "string");
    if (values.length) {
      result[key] = values;
    }
  }

  return result;
}

function parseStringArray(raw: string | null) {
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function filterAndSortTaskLineRows(sourceRows: TaskLineRow[], query: TaskLineQuery) {
  const search = query.search.trim().toLowerCase();
  const result = sourceRows.filter((row) => {
    const matchesSearch = !search || taskLineColumns.some((column) => text(row[column]).toLowerCase().includes(search));
    const matchesStatus = !query.statusFilter || text(row.status_open_close) === query.statusFilter;
    const matchesColumns = Object.entries(query.columnFilters).every(([key, value]) =>
      text(row[key]).toLowerCase().includes(value.trim().toLowerCase())
    );
    // Same normalization as the register's filter menu: case/space-insensitive,
    // so a ticked value matches every stored case/spacing variant of it.
    const matchesValues = Object.entries(query.valueFilters).every(
      ([key, values]) => !values.length || values.some((value) => normalizeFilterValue(value) === normalizeFilterValue(row[key]))
    );
    const matchesDueColor = !query.dueColorFilter.length || query.dueColorFilter.includes(taskLineDueDateCategory(text(row.due_date)));
    return matchesSearch && matchesStatus && matchesColumns && matchesValues && matchesDueColor;
  });

  if (!query.sortState) {
    return result;
  }

  const factor = query.sortState.dir === "asc" ? 1 : -1;
  const sortKey = query.sortState.key;
  return [...result].sort((first, second) => {
    const rawA = text(first[sortKey]);
    const rawB = text(second[sortKey]);

    if (taskLineDateColumns.has(sortKey)) {
      const dateA = parseDisplayDate(normalizeDisplayDate(rawA));
      const dateB = parseDisplayDate(normalizeDisplayDate(rawB));
      if (!dateA && !dateB) return 0;
      if (!dateA) return 1;
      if (!dateB) return -1;
      return factor * (dateA.getTime() - dateB.getTime());
    }

    if (taskLineNumberColumns.has(sortKey) || taskLineMoneyColumns.has(sortKey)) {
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

function normalizeFilterValue(value: unknown) {
  return text(value).toLocaleLowerCase().replace(/\s+/g, " ");
}

function taskLineDueDateCategory(value: string) {
  const due = parseDisplayDate(normalizeDisplayDate(value));
  if (!due) return "none";

  const todayKey = indiaDateKey(0);
  const [year, month, day] = todayKey.split("-").map(Number);
  const today = new Date(Date.UTC(year, month - 1, day));
  const diffDays = Math.round((due.getTime() - today.getTime()) / 86400000);
  if (diffDays < 0) return "overdue";
  if (diffDays === 0) return "today";
  if (diffDays <= 7) return "d7";
  if (diffDays <= 15) return "d15";
  if (diffDays <= 30) return "d30";
  if (diffDays <= 90) return "d90";
  return "none";
}

export async function POST(request: Request) {
  try {
    return await handlePost(request);
  } catch (error) {
    console.error("TaskLine POST error:", error);
    return NextResponse.json({ error: `TaskLine request failed: ${errorMessage(error)}` }, { status: 500 });
  }
}

async function handlePost(request: Request) {
  const registerKey = getRegisterKey(new URL(request.url).searchParams);
  if (registerKey === "all") {
    return NextResponse.json({ error: "The TaskLine overview is read-only. Edit rows from their own register." }, { status: 400 });
  }
  const auth = await requireUser();

  if ("error" in auth) {
    return auth.error;
  }

  if (isViewOnlyRegisterUser(auth.user)) {
    return viewOnlyRegisterResponse("TaskLine");
  }

  const payload = (await request.json()) as {
    action?: "bulk_delete" | "import" | "save";
    importRows?: TaskLineImportRow[];
    record?: TaskLineRow;
    recordIds?: string[];
    returnRows?: boolean;
  };
  const admin = createAdminClient();
  const organisation = await getOrganisationId(admin, auth.user);

  if ("error" in organisation) {
    return organisation.error;
  }
  const access = getAccess(auth.user);

  if (!access.canViewAll && !access.teams.length) {
    return NextResponse.json({ error: "Your profile does not have a team assigned for TaskLine access." }, { status: 403 });
  }

  if (payload.action === "import") {
    return importRows(admin, organisation.organisationId, auth.user, access, payload.importRows ?? [], payload.returnRows !== false, registerKey);
  }

  if (payload.action === "bulk_delete") {
    return bulkDeleteRows(admin, organisation.organisationId, auth.user, access, payload.recordIds ?? [], registerKey);
  }

  const record = payload.record;

  if (!record) {
    return NextResponse.json({ error: "TaskLine record is required." }, { status: 400 });
  }

  const rawId = text(record.__id);
  const existingId = isUuid(rawId) ? rawId : "";
  const cleaned = applyTeamAccess(cleanRecord(record), access);

  if (!existingId) {
    const requiredAddFields: Array<[keyof TaskLineRow, string]> = [
      ["team", "Team"],
      ["entity_group", "Entity Group"],
      ["entity", "Entity"],
      ["state_name", "State Name"],
      ["task", "Task"],
      ["due_date", "Due Date"],
      ["stage", "Stage"],
      ["status_open_close", "Status Open/Close"],
      ["billable", "Billable"],
      ["document_link", "Document Link"],
      ["total_agreed_fee", "Total Agreed Fee"],
      ["fee_comments", "Fee Comments"]
    ];
    const missingFields = requiredAddFields
      .filter(([key]) => !text(cleaned[key]))
      .map(([, label]) => label);

    if (missingFields.length) {
      return NextResponse.json(
        { error: `Complete the required fields before adding this task: ${missingFields.join(", ")}.` },
        { status: 400 }
      );
    }
  }

  const gstatLinkError = await validateGstatLink(admin, auth.user, cleaned);

  if (gstatLinkError) {
    return NextResponse.json({ error: gstatLinkError.message }, { status: gstatLinkError.status });
  }

  const values = toTaskValues(cleaned, registerKey);

  if (existingId) {
    const existing = await admin
      .from("tasks")
      .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
      .eq("id", existingId)
      .eq("organisation_id", organisation.organisationId)
      .maybeSingle();

    if (existing.error) {
      return NextResponse.json({ error: existing.error.message }, { status: 500 });
    }

    if (existing.data && isRegisterRecord(existing.data as TaskRecord, registerKey) && canAccessRecord(existing.data as TaskRecord, access)) {
      const saved = await admin
        .from("tasks")
        .update({
          ...values,
          updated_at: new Date().toISOString()
        })
        .eq("id", existingId)
        .eq("organisation_id", organisation.organisationId)
        .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
        .single();

      if (saved.error) {
        return NextResponse.json({ error: saved.error.message }, { status: 500 });
      }

      await writeAuditLog(
        admin,
        organisation.organisationId,
        auth.user.id,
        "taskline.update",
        auditValue(existing.data as TaskRecord),
        auditValue(saved.data as TaskRecord)
      );

      // Notification mails (allocation, name-tag, due-today) involve slow
      // auth-user listing and SMTP calls, so they run AFTER the response is
      // sent - the UI gets the saved row immediately.
      const previousResource = text((existing.data as TaskRecord).custom_values?.taskline_data?.resource);
      const previousName = text((existing.data as TaskRecord).custom_values?.taskline_data?.name);
      const previousDueDate = text((existing.data as TaskRecord).custom_values?.taskline_data?.due_date);
      const previousStage = text((existing.data as TaskRecord).custom_values?.taskline_data?.stage);
      const savedRecord = saved.data as TaskRecord;

      after(async () => {
        try {
          // Allocation email: when the Resource changes, notify the newly
          // allocated resource (and only the resource).
          if (registerSendsMails(registerKey) && resourceAllocationChanged(previousResource, text(cleaned.resource))) {
            await sendResourceAllocationMail(admin, organisation.organisationId, savedRecord);
          }

          // Name-tag email: when the Name (manager/owner) changes, notify the
          // newly tagged person the same way a resource allocation does.
          if (registerSendsMails(registerKey) && resourceAllocationChanged(previousName, text(cleaned.name))) {
            await sendResourceAllocationMail(admin, organisation.organisationId, savedRecord, "name");
          }

          // Instant due-today reminder: if the daily 09:00 IST mail for today
          // has already gone out, a due date set/changed TO today would
          // otherwise never get its reminder. Send it immediately instead (the
          // audit-log dedupe keys stop double sends either way).
          if (registerSendsMails(registerKey) && text(cleaned.due_date) === indiaTodayDisplayDate() && previousDueDate !== text(cleaned.due_date)) {
            await sendDueTodayReminderNow(admin, organisation.organisationId, savedRecord);
          }

          // Review mail: when a Team 03 task's Stage is set to "Pending for
          // review", notify the review mailbox (only on the change into it).
          if (registerSendsMails(registerKey) && isPendingReviewStage(cleaned.stage) && !isPendingReviewStage(previousStage)) {
            await sendPendingReviewMail(admin, organisation.organisationId, savedRecord);
          }
        } catch (error) {
          console.error("TaskLine post-save notifications failed:", error);
        }
      });


      return NextResponse.json({ record: formatRecord(saved.data as TaskRecord) });
    } else if (existing.data) {
      return NextResponse.json({ error: "You can only update TaskLine rows for your own team." }, { status: 403 });
    }
  }

  let taskCode = "";
  try {
    const fyMonth = taskLineFyMonth(new Date());
    const { data: seq, error: seqError } = await admin.rpc("next_taskline_code_seq", {
      p_fy_month: fyMonth,
      p_org: organisation.organisationId
    });
    if (!seqError && typeof seq === "number") {
      taskCode = `W${fyMonth}-${String(seq).padStart(3, "0")}`;
    }
  } catch {
    // Task code is optional until database/016_taskline_task_code.sql is applied.
  }

  const insertValues = taskCode ? toTaskValues({ ...cleaned, task_code: taskCode }, registerKey) : values;
  const saved = await admin
    .from("tasks")
    .insert({
      ...insertValues,
      created_by: auth.user.id,
      organisation_id: organisation.organisationId,
      priority: "normal"
    })
    .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
    .single();

  if (saved.error) {
    return NextResponse.json({ error: saved.error.message }, { status: 500 });
  }

  await writeAuditLog(admin, organisation.organisationId, auth.user.id, "taskline.create", null, auditValue(saved.data as TaskRecord));

  // Notification mails run AFTER the response is sent (see the update path) -
  // creating a task feels instant while the mails go out in the background.
  const createdRecord = saved.data as TaskRecord;

  after(async () => {
    try {
      // Allocation email: a brand-new row created with a Resource selected
      // notifies that resource straight away.
      if (registerSendsMails(registerKey) && text(cleaned.resource)) {
        await sendResourceAllocationMail(admin, organisation.organisationId, createdRecord);
      }

      if (registerSendsMails(registerKey) && text(cleaned.name)) {
        await sendResourceAllocationMail(admin, organisation.organisationId, createdRecord, "name");
      }

      // Senior Managers are notified of every newly added task, whether or
      // not they appear in the Name or Resource columns.
      if (registerSendsMails(registerKey)) {
        await sendResourceAllocationMail(admin, organisation.organisationId, createdRecord, "senior_manager");
      }

      // Instant due-today reminder for rows created with today's due date
      // (the daily 09:00 IST mail for today may have already gone out).
      if (registerSendsMails(registerKey) && text(cleaned.due_date) === indiaTodayDisplayDate()) {
        await sendDueTodayReminderNow(admin, organisation.organisationId, createdRecord);
      }

      // Review mail for rows created directly in "Pending for review".
      if (registerSendsMails(registerKey) && isPendingReviewStage(cleaned.stage)) {
        await sendPendingReviewMail(admin, organisation.organisationId, createdRecord);
      }
    } catch (error) {
      console.error("TaskLine post-create notifications failed:", error);
    }
  });


  return NextResponse.json({ record: formatRecord(saved.data as TaskRecord) });
}

export async function DELETE(request: Request) {
  const auth = await requireUser();

  if ("error" in auth) {
    return auth.error;
  }

  if (isViewOnlyRegisterUser(auth.user)) {
    return viewOnlyRegisterResponse("TaskLine");
  }

  if (!canDeleteRegisterRows(auth.user)) {
    return deleteRightsResponse();
  }

  const searchParams = new URL(request.url).searchParams;
  const id = searchParams.get("id");
  const registerKey = getRegisterKey(searchParams);
  if (registerKey === "all") {
    return NextResponse.json({ error: "The TaskLine overview is read-only. Delete rows from their own register." }, { status: 400 });
  }

  if (!id) {
    return NextResponse.json({ error: "TaskLine record id is required." }, { status: 400 });
  }

  const admin = createAdminClient();
  const organisation = await getOrganisationId(admin, auth.user);

  if ("error" in organisation) {
    return organisation.error;
  }
  const access = getAccess(auth.user);

  const existing = await admin
    .from("tasks")
    .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
    .eq("id", id)
    .eq("organisation_id", organisation.organisationId)
    .single();

  if (existing.error || !isRegisterRecord(existing.data as TaskRecord | null, registerKey)) {
    return NextResponse.json({ error: existing.error?.message ?? "TaskLine record not found." }, { status: 404 });
  }

  if (!canAccessRecord(existing.data as TaskRecord, access)) {
    return NextResponse.json({ error: "You can only delete TaskLine rows for your own team." }, { status: 403 });
  }

  const deleted = await admin.from("tasks").delete().eq("id", id).eq("organisation_id", organisation.organisationId);

  if (deleted.error) {
    return NextResponse.json({ error: deleted.error.message }, { status: 500 });
  }

  await writeAuditLog(admin, organisation.organisationId, auth.user.id, "taskline.delete", auditValue(existing.data as TaskRecord), null);
  return NextResponse.json({ ok: true });
}

async function bulkDeleteRows(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  user: User,
  access: AccessScope,
  rawRecordIds: string[],
  registerKey: RegisterKey
) {
  if (!canDeleteRegisterRows(user)) {
    return deleteRightsResponse();
  }

  const recordIds = Array.from(new Set(rawRecordIds.map(text).filter(Boolean)));
  if (!recordIds.length || recordIds.length > 10) {
    return NextResponse.json({ error: "Select between 1 and 10 TaskLine tasks to delete." }, { status: 400 });
  }

  const existing = await admin
    .from("tasks")
    .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
    .eq("organisation_id", organisationId)
    .in("id", recordIds);
  if (existing.error) {
    return NextResponse.json({ error: existing.error.message }, { status: 500 });
  }

  const records = ((existing.data ?? []) as TaskRecord[]).filter(
    (record) => isRegisterRecord(record, registerKey) && canAccessRecord(record, access)
  );
  if (records.length !== recordIds.length) {
    return NextResponse.json({ error: "One or more selected tasks are unavailable or outside your team access." }, { status: 403 });
  }

  const deleted = await admin.from("tasks").delete().eq("organisation_id", organisationId).in("id", recordIds);
  if (deleted.error) {
    return NextResponse.json({ error: deleted.error.message }, { status: 500 });
  }

  await writeAuditLog(admin, organisationId, user.id, "taskline.bulk_delete", records.map(auditValue), { deleted: records.length });
  return NextResponse.json({ deleted: records.length });
}

async function importRows(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  user: User,
  access: AccessScope,
  rows: TaskLineImportRow[],
  returnRows: boolean,
  registerKey: RegisterKey
) {
  const actionableRows = rows.map((row, index) => ({
    action: text(row.import_action || "Add").toLowerCase(),
    row,
    rowNumber: index + 2,
    targetId: text(row.target_id),
    taskCodeKey: normalizeTaskCode(row.task_code)
  }));
  const unsupportedActions = actionableRows.filter(({ action }) => !["add", "update", "delete"].includes(action));
  if (unsupportedActions.length) {
    return NextResponse.json(
      { error: `Import stopped: unsupported Import Action in row ${unsupportedActions[0].rowNumber}. Use Add, Update, or Delete.` },
      { status: 400 }
    );
  }

  const missingTaskCodes = actionableRows.filter(({ taskCodeKey }) => !taskCodeKey);
  if (missingTaskCodes.length) {
    return NextResponse.json(
      { error: `Import stopped: Task Code is required for every Add, Update, and Delete row. First missing value is in row ${missingTaskCodes[0].rowNumber}.` },
      { status: 400 }
    );
  }

  const taskCodeRows = new Map<string, number[]>();
  for (const item of actionableRows) {
    taskCodeRows.set(item.taskCodeKey, [...(taskCodeRows.get(item.taskCodeKey) ?? []), item.rowNumber]);
  }
  const duplicateTaskCode = Array.from(taskCodeRows.entries()).find(([, rowNumbers]) => rowNumbers.length > 1);
  if (duplicateTaskCode) {
    return NextResponse.json(
      { error: `Import stopped: Task Code ${text(duplicateTaskCode[0])} appears more than once in this batch (rows ${duplicateTaskCode[1].join(", ")}).` },
      { status: 400 }
    );
  }

  const needsTaskCodeFallback = actionableRows.some(
    ({ action, targetId }) => (action === "update" || action === "delete") && !targetId
  );
  let existingRows: TaskRecord[] = [];

  if (needsTaskCodeFallback) {
    const existing = await loadTaskLineRecords(admin, organisationId, access, registerKey);
    if (existing.error) {
      return NextResponse.json({ error: existing.error.message }, { status: 500 });
    }
    existingRows = existing.data ?? [];
  }

  if (needsTaskCodeFallback) {
    const rowsByTaskCode = new Map<string, TaskRecord[]>();
    for (const record of existingRows) {
      const taskCodeKey = normalizeTaskCode(record.custom_values?.taskline_data?.task_code);
      if (!taskCodeKey) {
        continue;
      }
      rowsByTaskCode.set(taskCodeKey, [...(rowsByTaskCode.get(taskCodeKey) ?? []), record]);
    }

    const targetErrors: string[] = [];
    for (const item of actionableRows) {
      if (item.targetId || (item.action !== "update" && item.action !== "delete")) {
        continue;
      }
      const matches = rowsByTaskCode.get(item.taskCodeKey) ?? [];
      if (matches.length === 1) {
        item.targetId = matches[0].id;
      } else {
        const taskCode = text(item.row.task_code) || `row ${item.rowNumber}`;
        targetErrors.push(matches.length ? `${taskCode} is duplicated` : `${taskCode} was not found`);
      }
    }

    if (targetErrors.length) {
      return NextResponse.json(
        {
          error: `Import stopped: Task Code must uniquely match one TaskLine record. ${targetErrors.slice(0, 5).join("; ")}${targetErrors.length > 5 ? `; and ${targetErrors.length - 5} more` : ""}.`
        },
        { status: 400 }
      );
    }
  }

  const requestedTargetIds = Array.from(
    new Set(actionableRows.map(({ targetId }) => targetId).filter(Boolean))
  );
  const accessibleTargets = new Map<string, TaskRecord>();
  if (requestedTargetIds.length) {
    const targets = await admin
      .from("tasks")
      .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
      .eq("organisation_id", organisationId)
      .in("id", requestedTargetIds);
    if (targets.error) {
      return NextResponse.json({ error: targets.error.message }, { status: 500 });
    }
    for (const record of (targets.data ?? []) as TaskRecord[]) {
      if (isRegisterRecord(record, registerKey) && canAccessRecord(record, access)) {
        accessibleTargets.set(record.id, record);
      }
    }
  }

  const invalidTargets = actionableRows.filter(({ action, targetId, taskCodeKey }) => {
    if (action !== "update" && action !== "delete") {
      return false;
    }
    const target = accessibleTargets.get(targetId);
    return !target || normalizeTaskCode(target.custom_values?.taskline_data?.task_code) !== taskCodeKey;
  });
  if (invalidTargets.length) {
    return NextResponse.json(
      { error: `Import stopped: ${invalidTargets.length} Update/Delete row(s) no longer match their Task Code. Refresh TaskLine, export a new view, and try again.` },
      { status: 409 }
    );
  }
  const accessibleTargetIds = new Set(accessibleTargets.keys());

  const deleteIds = Array.from(
    new Set(
      actionableRows
        .filter(({ action, targetId }) => action === "delete" && accessibleTargetIds.has(targetId))
        .map(({ targetId }) => targetId)
    )
  );
  if (deleteIds.length && !canDeleteRegisterRows(user)) {
    return NextResponse.json(
      { error: "Import stopped: only Senior Managers and Partners can delete register rows. Remove the Delete rows and try again." },
      { status: 403 }
    );
  }
  const updates = actionableRows.filter(
    ({ action, targetId }) => action === "update" && accessibleTargetIds.has(targetId)
  );
  const addTaskCodes = actionableRows
    .filter(({ action }) => action === "add")
    .map(({ row }) => text(row.task_code));
  const existingAddTaskCodeKeys = new Set<string>();

  if (addTaskCodes.length) {
    const existingAdds = await admin
      .from("tasks")
      .select("custom_values")
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleForRegister(registerKey))
      .in("custom_values->taskline_data->>task_code", addTaskCodes);

    if (existingAdds.error) {
      return NextResponse.json({ error: existingAdds.error.message }, { status: 500 });
    }

    for (const record of (existingAdds.data ?? []) as Pick<TaskRecord, "custom_values">[]) {
      if (getStoredRegisterKey(record.custom_values?.taskline_data) !== registerKey) {
        continue;
      }
      const taskCodeKey = normalizeTaskCode(record.custom_values?.taskline_data?.task_code);
      if (taskCodeKey) {
        existingAddTaskCodeKeys.add(taskCodeKey);
      }
    }
  }

  const inserts = actionableRows
    .filter(({ action, row, taskCodeKey }) => action === "add" && hasValue(row) && !existingAddTaskCodeKeys.has(taskCodeKey))
    .map(({ row }) => {
      const cleaned = applyTeamAccess(cleanRecord(row), access);
      return {
        ...toTaskValues(cleaned, registerKey),
        created_by: user.id,
        organisation_id: organisationId,
        priority: "normal"
      };
    });

  const deleteRequest = deleteIds.length
    ? admin.from("tasks").delete().eq("organisation_id", organisationId).in("id", deleteIds)
    : Promise.resolve({ error: null });
  const insertRequest = inserts.length
    ? admin.from("tasks").insert(inserts)
    : Promise.resolve({ error: null });
  const [deleteResult, insertResult] = await Promise.all([deleteRequest, insertRequest]);
  if (deleteResult.error) {
    return NextResponse.json({ error: deleteResult.error.message }, { status: 500 });
  }
  if (insertResult.error) {
    return NextResponse.json({ error: insertResult.error.message }, { status: 500 });
  }

  for (let index = 0; index < updates.length; index += 25) {
    const updateResults = await Promise.all(
      updates.slice(index, index + 25).map(({ row, targetId }) => {
        const cleaned = applyTeamAccess(cleanRecord(row), access);
        return admin
          .from("tasks")
          .update({ ...toTaskValues(cleaned, registerKey), updated_at: new Date().toISOString() })
          .eq("id", targetId)
          .eq("organisation_id", organisationId);
      })
    );
    const failedUpdate = updateResults.find((result) => result.error);
    if (failedUpdate?.error) {
      return NextResponse.json({ error: failedUpdate.error.message }, { status: 500 });
    }
  }

  const added = inserts.length;
  const updated = updates.length;
  const deleted = deleteIds.length;
  const skipped = actionableRows.filter(
    ({ action, taskCodeKey }) => action === "add" && existingAddTaskCodeKeys.has(taskCodeKey)
  ).length;

  await writeAuditLog(admin, organisationId, user.id, "taskline.import", null, { added, deleted, skipped, updated });

  if (!returnRows) {
    return NextResponse.json({
      summary: { added, deleted, skipped, updated }
    });
  }

  const refreshed = await loadTaskLineRecords(admin, organisationId, access, registerKey);

  if (refreshed.error) {
    return NextResponse.json({ error: refreshed.error.message }, { status: 500 });
  }

  return NextResponse.json({
    summary: { added, deleted, skipped, updated },
    rows: (refreshed.data ?? []).map(formatRecord)
  });
}

async function loadTaskLineNotifications(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  user: User
) {
  const identity = taskNotificationIdentity(user);

  if (!identity.name) {
    return NextResponse.json({ notifications: [] as TaskNotification[] });
  }

  const tomorrowKey = indiaDateKey(1);
  const dayAfterTomorrowKey = indiaDateKey(2);
  const assignmentLookback = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [dueTasks, assignmentLogs] = await Promise.all([
    admin
      .from("tasks")
      .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .gte("due_at", `${tomorrowKey}T00:00:00.000Z`)
      .lt("due_at", `${dayAfterTomorrowKey}T00:00:00.000Z`)
      .order("due_at", { ascending: true }),
    admin
      .from("audit_logs")
      .select("id,action,entity_id,old_value,new_value,created_at,actor_user_id")
      .eq("organisation_id", organisationId)
      .eq("entity_type", "taskline_record")
      .in("action", ["taskline.create", "taskline.update"])
      .gte("created_at", assignmentLookback)
      .order("created_at", { ascending: false })
      .limit(500)
  ]);

  if (dueTasks.error) {
    return NextResponse.json({ error: dueTasks.error.message }, { status: 500 });
  }

  const candidateLogs = assignmentLogs.error
    ? []
    : ((assignmentLogs.data ?? []) as AuditLog[]).filter((log) => {
        const previous = taskLineAuditData(log.old_value);
        const next = taskLineAuditData(log.new_value);
        return taskIsAssignedTo(next, identity) && !taskIsAssignedTo(previous, identity);
      });
  const candidateIds = Array.from(new Set(candidateLogs.map((log) => text(log.entity_id) || readId(log.new_value) || "").filter(Boolean)));
  let currentAssignmentTasks: TaskRecord[] = [];

  if (candidateIds.length) {
    const currentTasks = await admin
      .from("tasks")
      .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .in("id", candidateIds);

    if (!currentTasks.error) {
      currentAssignmentTasks = (currentTasks.data ?? []) as TaskRecord[];
    }
  }

  const currentTasksById = new Map(currentAssignmentTasks.map((record) => [record.id, record]));
  const includedAssignmentTaskIds = new Set<string>();
  const assignedNotifications: TaskNotification[] = [];

  for (const log of candidateLogs) {
    const recordId = text(log.entity_id) || readId(log.new_value) || "";
    const record = currentTasksById.get(recordId);
    const row = record?.custom_values?.taskline_data ?? {};

    if (!record || includedAssignmentTaskIds.has(recordId) || !taskIsAssignedTo(row, identity) || taskLineIsClosed(row)) {
      continue;
    }

    includedAssignmentTaskIds.add(recordId);
    assignedNotifications.push({
      due_date: normalizeDisplayDate(row.due_date),
      entity: text(row.entity),
      id: `assigned:${log.id}`,
      kind: "assigned",
      occurred_at: log.created_at,
      task: text(row.task)
    });

    if (assignedNotifications.length >= 20) {
      break;
    }
  }

  const dueNotifications = ((dueTasks.data ?? []) as TaskRecord[])
    .filter((record) => {
      const row = record.custom_values?.taskline_data ?? {};
      return isTaskLineRecord(record) && taskIsAssignedTo(row, identity) && !taskLineIsClosed(row);
    })
    .map<TaskNotification>((record) => {
      const row = record.custom_values?.taskline_data ?? {};
      return {
        due_date: normalizeDisplayDate(row.due_date),
        entity: text(row.entity),
        id: `due:${record.id}:${tomorrowKey}`,
        kind: "due_tomorrow",
        occurred_at: `${tomorrowKey}T00:00:00.000Z`,
        task: text(row.task)
      };
    });

  return NextResponse.json({
    notifications: [...dueNotifications, ...assignedNotifications].slice(0, 40)
  });
}

// Normalise inconsistent team spellings ("Team 03", "Team -03", "Team-03") into
// one canonical "Team NN" label so they group together. Non-numeric team values
// (e.g. a person's name) are kept as typed.
function agingTeamLabel(team: unknown) {
  const raw = text(team).trim();
  const digits = raw.match(/\d+/);
  if (digits) {
    return `Team ${String(parseInt(digits[0], 10)).padStart(2, "0")}`;
  }
  return raw || "Unassigned";
}

// Task codes that already exist in the Billing register (uppercased), so the
// TaskLine "Show Billables" filter can exclude tasks that have already been billed.
async function loadBilledTaskCodes(admin: ReturnType<typeof createAdminClient>, organisationId: string) {
  const codes = new Set<string>();
  // First push date per task code, so the register can say when a task was
  // already pushed to Billing.
  const billedOn: Record<string, string> = {};

  for (let from = 0; ; from += fetchBatchSize) {
    const { data, error } = await admin
      .from("firm_billing_records")
      .select("task_code,created_at")
      .eq("organisation_id", organisationId)
      .order("id", { ascending: true })
      .range(from, from + fetchBatchSize - 1);

    if (error) {
      // Billing table/column may be unavailable — fail soft with an empty set.
      return NextResponse.json({ billedOn: {}, taskCodes: [] as string[] });
    }

    for (const row of (data ?? []) as { created_at?: string | null; task_code?: string | null }[]) {
      const code = text(row.task_code).trim().toUpperCase();
      if (code) {
        codes.add(code);
        const pushedOn = text(row.created_at).slice(0, 10);
        if (pushedOn && (!billedOn[code] || pushedOn < billedOn[code])) {
          billedOn[code] = pushedOn;
        }
      }
    }

    if ((data ?? []).length < fetchBatchSize) {
      break;
    }
  }

  return NextResponse.json({ billedOn, taskCodes: Array.from(codes) });
}

// Aging report: open TaskLine tasks that have not started (stage blank / "Open"
// / any "review" stage) and Status = Open, grouped by team into age buckets by
// days since the task was added (created_at).
async function loadTaskLineAging(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  access: AccessScope
) {
  const rows: TaskRecord[] = [];

  for (let from = 0; ; from += fetchBatchSize) {
    const to = from + fetchBatchSize - 1;
    const { data, error } = await admin
      .from("tasks")
      .select("id,custom_values,created_at")
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .order("id", { ascending: true })
      .range(from, to);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    rows.push(...((data ?? []) as TaskRecord[]).filter(isTaskLineRecord).filter((record) => canAccessRecord(record, access)));

    if ((data ?? []).length < fetchBatchSize) {
      break;
    }
  }

  const now = Date.now();
  type AgingTeam = { b0_7: number; b31_60: number; b60plus: number; b8_30: number; oldest: number; team: string; total: number };
  const teams = new Map<string, AgingTeam>();

  for (const record of rows) {
    const data = record.custom_values?.taskline_data ?? {};

    if (text(data.status_open_close).toLowerCase() !== "open") {
      continue;
    }

    const stage = text(data.stage).toLowerCase();
    const stageQualifies = stage === "" || stage === "open" || stage.includes("review");
    if (!stageQualifies) {
      continue;
    }

    const created = Date.parse(text(record.created_at));
    if (!Number.isFinite(created)) {
      continue;
    }

    const days = Math.max(0, Math.floor((now - created) / 86400000));
    const teamLabel = agingTeamLabel(data.team);
    const entry = teams.get(teamLabel) ?? { b0_7: 0, b31_60: 0, b60plus: 0, b8_30: 0, oldest: 0, team: teamLabel, total: 0 };

    if (days <= 7) {
      entry.b0_7 += 1;
    } else if (days <= 30) {
      entry.b8_30 += 1;
    } else if (days <= 60) {
      entry.b31_60 += 1;
    } else {
      entry.b60plus += 1;
    }
    entry.total += 1;
    entry.oldest = Math.max(entry.oldest, days);
    teams.set(teamLabel, entry);
  }

  const list = Array.from(teams.values()).sort((a, b) => b.total - a.total || a.team.localeCompare(b.team));
  return NextResponse.json({ asOf: new Date().toISOString(), teams: list });
}

async function loadCalendarEvents(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  user: User,
  access: AccessScope
) {
  const rows: TaskRecord[] = [];

  for (let from = 0; ; from += fetchBatchSize) {
    const to = from + fetchBatchSize - 1;
    const { data, error } = await admin
      .from("tasks")
      .select("id,custom_values")
      .eq("organisation_id", organisationId)
      .order("id", { ascending: true })
      .range(from, to);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    rows.push(...((data ?? []) as TaskRecord[]).filter(isTaskLineRecord));

    if ((data ?? []).length < fetchBatchSize) {
      break;
    }
  }

  const fullName = normalizeName(user.user_metadata?.full_name ?? user.user_metadata?.name ?? user.email);
  const roleText = [
    text(user.app_metadata?.workline_role),
    text(user.app_metadata?.role),
    text(user.user_metadata?.role),
    text(user.user_metadata?.designation)
  ].join(" ").toLowerCase();
  const isPartner = access.canViewAll || roleText.includes("partner") || roleText.includes("owner") || roleText.includes("admin");
  const isTeamManager = isManagerRoleText(roleText) && !isPartner;
  const isArticle = roleText.includes("article");
  const events: Array<{ due_date: string; entity: string; name: string; stage: string; task: string }> = [];

  for (const record of rows) {
    const data = record.custom_values?.taskline_data ?? {};
    const dueDate = normalizeDisplayDate(data.due_date);

    if (!dueDate) {
      continue;
    }

    let include = false;

    if (isPartner) {
      include = true;
    } else if (isTeamManager) {
      include = teamIsAllowed(data.team, access.teams);
    } else if (isArticle) {
      include = splitNames(data.resource).includes(fullName);
    } else {
      include = splitNames(data.name).includes(fullName);
    }

    if (!include) {
      continue;
    }

    events.push({
      due_date: dueDate,
      entity: text(data.entity),
      name: text(data.name),
      stage: text(data.stage),
      task: text(data.task)
    });
  }

  return NextResponse.json({ events });
}

const nameHonorifics = new Set(["ca", "cs", "cma", "adv", "advocate", "mr", "mrs", "ms", "dr", "shri", "smt", "sh"]);

function normalizeName(value: unknown) {
  const parts = text(value)
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  while (parts.length > 1 && nameHonorifics.has(parts[0])) {
    parts.shift();
  }

  return parts.join(" ");
}

function splitNames(value: unknown) {
  return text(value)
    .split(/[,;/\n]+/)
    .map(normalizeName)
    .filter(Boolean);
}

function taskNotificationIdentity(user: User) {
  const roleText = `${text(user.user_metadata?.role)} ${text(user.user_metadata?.designation)}`.toLowerCase();
  return {
    field: roleText.includes("article") ? "resource" as const : "name" as const,
    name: normalizeName(user.user_metadata?.full_name ?? user.user_metadata?.name ?? user.email)
  };
}

function taskIsAssignedTo(row: TaskLineRow, identity: ReturnType<typeof taskNotificationIdentity>) {
  return Boolean(identity.name) && splitNames(row[identity.field]).includes(identity.name);
}

function taskLineAuditData(value: unknown): TaskLineRow {
  if (!value || typeof value !== "object") {
    return {};
  }

  const data = (value as { data?: unknown }).data;
  return data && typeof data === "object" ? data as TaskLineRow : {};
}

function taskLineIsClosed(row: TaskLineRow) {
  const status = text(row.status_open_close).toLowerCase();
  return status === "close" || status === "closed";
}

function indiaDateKey(dayOffset: number) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Asia/Kolkata",
    year: "numeric"
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  const date = new Date(Date.UTC(part("year"), part("month") - 1, part("day") + dayOffset));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

async function loadTaskLineRecords(admin: ReturnType<typeof createAdminClient>, organisationId: string, access: AccessScope, registerKey: RegisterKey = "taskline", skipCache = false) {
  const cacheKey = `${organisationId}|${registerKey}|${access.canViewAll ? "all" : access.teams.join(",")}`;
  const cached = skipCache ? undefined : registerRecordsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { data: cached.records, error: null };
  }

  const batchQuery = (from: number) => admin
    .from("tasks")
    .select("id,custom_values,created_at")
    .eq("organisation_id", organisationId)
    .in("custom_values->>workline_module", modulesForRegister(registerKey))
    // The unique id tiebreaker keeps page boundaries stable across batches -
    // bulk-imported rows share created_at.
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .range(from, from + fetchBatchSize - 1);

  // The exact count and the first batch run in parallel; the remaining
  // batches follow in one parallel burst once the total is known.
  console.time("taskline:loadRecords:count");
  const gstatPromise = registerKey === "all" ? loadGstatRecordsForOverview(admin, access) : null;
  const [countResult, firstBatch] = await Promise.all([
    admin
      .from("tasks")
      .select("id", { count: "exact", head: true })
      .eq("organisation_id", organisationId)
      .in("custom_values->>workline_module", modulesForRegister(registerKey)),
    batchQuery(0)
  ]);
  console.timeEnd("taskline:loadRecords:count");

  if (countResult.error) {
    return { data: null, error: countResult.error };
  }

  const total = countResult.count ?? 0;
  const batchCount = Math.max(1, Math.ceil(total / fetchBatchSize));

  console.time(`taskline:loadRecords:fetch(${total} rows, ${batchCount} batches)`);
  const batchResults = [
    firstBatch,
    ...(await Promise.all(Array.from({ length: batchCount - 1 }, (_, index) => batchQuery((index + 1) * fetchBatchSize))))
  ];
  console.timeEnd(`taskline:loadRecords:fetch(${total} rows, ${batchCount} batches)`);

  const rows: TaskRecord[] = [];
  const seenRecordIds = new Set<string>();
  for (const { data, error } of batchResults) {
    if (error) {
      return { data: null, error };
    }
    for (const record of (data ?? []) as TaskRecord[]) {
      // Duplicate ids break keyed rendering in the register, so a record that
      // slips into two batches is only kept once.
      if (seenRecordIds.has(record.id) || !isRegisterRecord(record, registerKey) || !canAccessRecord(record, access)) {
        continue;
      }
      seenRecordIds.add(record.id);
      rows.push(record);
    }
  }

  if (gstatPromise) {
    const gstatRecords = await gstatPromise;
    if (gstatRecords.error) {
      return { data: null, error: gstatRecords.error };
    }
    rows.push(...(gstatRecords.data ?? []));
  }

  registerRecordsCache.set(cacheKey, { expiresAt: Date.now() + registerRecordsCacheTtlMs, records: rows });
  return { data: rows, error: null };
}

async function loadTaskLineRecordWindow(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  access: AccessScope,
  offset: number,
  limit: number,
  registerKey: RegisterKey = "taskline"
) {
  let query = admin
    .from("tasks")
    .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at", { count: "exact" })
    .eq("organisation_id", organisationId)
    .in("custom_values->>workline_module", modulesForRegister(registerKey))
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });

  if (!access.canViewAll) {
    const teamValues = Array.from(new Set(access.teams.flatMap(taskLineTeamVariants)));

    if (!teamValues.length) {
      return { count: 0, data: [] as TaskRecord[], error: null };
    }

    query = query.in("custom_values->taskline_data->>team", teamValues);
  }

  const { count, data, error } = await query.range(offset, offset + limit - 1);

  return {
    count: count ?? 0,
    data: ((data ?? []) as TaskRecord[]).filter((record) => isRegisterRecord(record, registerKey) && canAccessRecord(record, access)),
    error
  };
}

async function loadAuditLogs(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  access: AccessScope,
  registerKey: RegisterKey = "taskline",
  entityId = "",
  selectedTask: TaskRecord | null = null
) {
  let query = admin
    .from("audit_logs")
    .select("id,action,entity_id,old_value,new_value,created_at,actor_user_id")
    .eq("organisation_id", organisationId)
    .eq("entity_type", "taskline_record");

  if (entityId) {
    query = query.eq("entity_id", entityId);
  }

  const logs = await query
    .order("created_at", { ascending: Boolean(entityId) })
    .limit(entityId ? 2000 : 500);

  if (logs.error) {
    return [];
  }

  let taskLineLogs = ((logs.data ?? []) as AuditLog[]).filter((log) => {
    const value = (log.new_value ?? log.old_value) as { data?: TaskLineRow } | null;
    return matchesRegisterKey(getStoredRegisterKey(value?.data), registerKey);
  });

  const visibleLogs = access.canViewAll
    ? taskLineLogs
    : !access.teams.length
      ? []
      : taskLineLogs.filter(
          (log) => canAccessAuditValue(log.old_value, access) || canAccessAuditValue(log.new_value, access)
        );

  taskLineLogs = visibleLogs;

  if (
    entityId &&
    selectedTask &&
    !taskLineLogs.some((log) => log.action === "taskline.create")
  ) {
    taskLineLogs = [
      {
        action: "taskline.create",
        actor_user_id: selectedTask.created_by,
        created_at: selectedTask.created_at,
        entity_id: selectedTask.id,
        id: `task-created-${selectedTask.id}`,
        new_value: auditValue(selectedTask),
        old_value: null
      },
      ...taskLineLogs
    ];
  }

  // A task's audit trail covers its whole life span: once it is pushed to
  // Billing, the billing record's own audit entries (matched by Task Code)
  // are merged in so the journey runs creation -> edits -> billing. Article
  // Assistants cannot access the Billing module, so they keep the
  // TaskLine-only trail.
  if (entityId && selectedTask && access.role !== "article assistant") {
    const taskCode = text(formatRecord(selectedTask).task_code);

    if (taskCode) {
      const billingLogColumns = "id,action,entity_id,old_value,new_value,created_at,actor_user_id";
      const [byNewValue, byOldValue] = await Promise.all([
        admin
          .from("audit_logs")
          .select(billingLogColumns)
          .eq("organisation_id", organisationId)
          .eq("entity_type", "billing_record")
          .ilike("new_value->>task_code", taskCode)
          .order("created_at", { ascending: true })
          .limit(500),
        admin
          .from("audit_logs")
          .select(billingLogColumns)
          .eq("organisation_id", organisationId)
          .eq("entity_type", "billing_record")
          .ilike("old_value->>task_code", taskCode)
          .order("created_at", { ascending: true })
          .limit(500)
      ]);
      const seenLogIds = new Set(taskLineLogs.map((log) => String(log.id)));

      for (const log of [...(byNewValue.data ?? []), ...(byOldValue.data ?? [])] as AuditLog[]) {
        if (!seenLogIds.has(String(log.id))) {
          seenLogIds.add(String(log.id));
          taskLineLogs.push(log);
        }
      }

      taskLineLogs.sort((first, second) => String(first.created_at).localeCompare(String(second.created_at)));
    }
  }

  if (!taskLineLogs.length) {
    return taskLineLogs;
  }

  const actorNames = await loadActorNames(admin);

  return taskLineLogs.map((log) => ({
    ...log,
    actor_name:
      (log.actor_user_id && actorNames.get(log.actor_user_id)) ||
      (log.id.startsWith("task-created-") ? "Original creator not recorded" : "")
  }));
}

async function loadActorNames(admin: ReturnType<typeof createAdminClient>) {
  const names = new Map<string, string>();
  let page = 1;

  while (page <= 20) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });

    if (error || !data) {
      break;
    }

    for (const user of data.users) {
      const metadata = user.user_metadata ?? {};
      const name = String(metadata.full_name ?? metadata.name ?? "").trim() || user.email || "";
      names.set(user.id, name);
    }

    if (data.users.length < 1000) {
      break;
    }

    page += 1;
  }

  return names;
}

async function writeAuditLog(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  userId: string,
  action: string,
  oldValue: unknown,
  newValue: unknown
) {
  // Every TaskLine mutation writes an audit log, so this doubles as the
  // invalidation point for this instance's cached register rows.
  clearTaskLineCaches();

  const entityId = readId(newValue) || readId(oldValue) || null;

  await admin.from("audit_logs").insert({
    action,
    actor_user_id: userId,
    entity_id: entityId,
    entity_type: "taskline_record",
    new_value: newValue,
    old_value: oldValue,
    organisation_id: organisationId
  });
}

function taskLineFyMonth(date: Date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const fyStart = month >= 4 ? year : year - 1;
  const fyEnd = fyStart + 1;
  const fyCode = `${String(fyStart).slice(2)}${String(fyEnd).slice(2)}`;
  return `${fyCode}-${String(month).padStart(2, "0")}`;
}

async function validateGstatLink(
  admin: ReturnType<typeof createAdminClient>,
  user: User,
  row: TaskLineRow
): Promise<{ message: string; status: number } | null> {
  const appealId = text(row.gstat_appeal_id);
  const taskCode = text(row.gstat_task_code);

  if (!appealId && !taskCode) {
    return null;
  }

  if (!isUuid(appealId) || !taskCode) {
    return { message: "Verify the GSTAT Task Code before saving the TaskLine row.", status: 400 };
  }

  const linked = await admin
    .from("gstat_appeals")
    .select("id,row_number,data")
    .eq("id", appealId)
    .eq("organisation_code", defaultOrganisationCode)
    .maybeSingle();

  if (linked.error) {
    return { message: linked.error.message, status: 500 };
  }

  const linkedTaskCode = text(linked.data?.data?.Sno ?? linked.data?.row_number);

  if (!linked.data || linkedTaskCode.toLocaleLowerCase() !== taskCode.toLocaleLowerCase()) {
    return { message: "The selected GSTAT Task Code no longer matches that appeal. Verify it again.", status: 400 };
  }

  const role = text(user.user_metadata?.role).toLowerCase();
  const teams = readUserTeams(user);
  const personHandling = text(linked.data.data?.["Person handling"]);

  if (role !== "partner" && teams.length && !teamIsAllowed(personHandling, teams)) {
    return { message: "The selected GSTAT appeal is outside your team access.", status: 403 };
  }

  return null;
}

function toTaskValues(row: TaskLineRow, registerKey: RegisterKey = "taskline") {
  return {
    custom_values: {
      taskline_data: { ...row, register_key: registerKey },
      workline_module: moduleForRegister(registerKey)
    },
    description: text(row.remarks || row.issue) || null,
    due_at: toDateTime(row.due_date),
    title: text(row.task || row.name || row.entity || row.entity_group) || "TaskLine row"
  };
}

function auditValue(record: TaskRecord) {
  return {
    data: {
      ...cleanRecord(record.custom_values?.taskline_data ?? {}),
      register_key: getStoredRegisterKey(record.custom_values?.taskline_data)
    },
    id: record.id
  };
}

function formatRecord(record: TaskRecord): TaskLineRow {
  return {
    __id: record.id,
    // When the row was first posted to the register (ISO timestamp). Read-only
    // metadata for the UI/exports; save paths keep only taskLineColumns keys.
    __posted_at: text(record.created_at),
    ...cleanRecord(record.custom_values?.taskline_data ?? {}),
    register_name: registerLabelForModule(record.custom_values?.workline_module)
  };
}

function cleanRecord(record: TaskLineRow) {
  return taskLineColumns.reduce<TaskLineRow>((result, key) => {
    result[key] = taskLineDateColumns.has(key) ? normalizeDisplayDate(record[key]) : text(record[key]);
    return result;
  }, {});
}

function hasValue(row: TaskLineRow) {
  return taskLineColumns.some((key) => text(row[key]));
}

function applyTeamAccess(row: TaskLineRow, access: AccessScope) {
  if (access.canViewAll || !access.teams.length || teamIsAllowed(row.team, access.teams)) {
    return row;
  }

  return {
    ...row,
    team: access.team
  };
}

/** Deleting register rows is reserved for Senior Managers and Partners (trusted role). */
function canDeleteRegisterRows(user: User) {
  const role = String(user.app_metadata?.workline_role ?? "").trim().toLowerCase();
  return role.includes("senior manager") || role.includes("partner");
}

function deleteRightsResponse() {
  return NextResponse.json(
    { error: "Only Senior Managers and Partners can delete register rows." },
    { status: 403 }
  );
}

function canAccessRecord(record: TaskRecord, access: AccessScope) {
  return canAccessTaskLineRow(record.custom_values?.taskline_data ?? {}, access);
}

function canAccessAuditValue(value: unknown, access: AccessScope) {
  if (access.canViewAll) {
    return true;
  }

  if (!access.teams.length) {
    return false;
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  const auditValue = value as { data?: TaskLineRow } & TaskLineRow;
  return canAccessTaskLineRow(auditValue.data ?? auditValue, access);
}

function canAccessTaskLineRow(row: TaskLineRow, access: AccessScope) {
  if (access.canViewAll) {
    return true;
  }

  if (!access.teams.length) {
    return false;
  }

  return teamIsAllowed(row.team, access.teams);
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isTaskLineRecord(record: TaskRecord | null): record is TaskRecord {
  return record?.custom_values?.workline_module === moduleKey;
}

function isRegisterRecord(record: TaskRecord | null, registerKey: RegisterKey): record is TaskRecord {
  if (!record) return false;
  if (registerKey === "all") {
    return record.custom_values?.workline_module === gstatModuleKey || combinedRegisterKeys.some((key) => isRegisterRecord(record, key));
  }
  return record.custom_values?.workline_module === moduleForRegister(registerKey) && getStoredRegisterKey(record.custom_values?.taskline_data) === registerKey;
}

function matchesRegisterKey(storedKey: RegisterKey, registerKey: RegisterKey) {
  return registerKey === "all" ? storedKey !== "all" : storedKey === registerKey;
}

// Allocation / tag / reminder mails go out for every task register
// (Litigation, Non-Litigation, CESTAT, High Court), not just the original
// TaskLine module.
function registerSendsMails(registerKey: RegisterKey) {
  return registerKey !== "all";
}

function moduleForRegister(registerKey: RegisterKey) {
  return registerKey === "taskline" ? moduleKey : registerKey;
}

function modulesForRegister(registerKey: RegisterKey) {
  return registerKey === "all" ? combinedRegisterKeys.map(moduleForRegister) : [moduleForRegister(registerKey)];
}

function registerLabelForModule(workline_module: string | undefined) {
  const key = workline_module === moduleKey ? "taskline" : String(workline_module ?? "");
  return registerLabels[key] ?? "";
}

function gstatText(row: GstatAppealRow, column: string) {
  return text(row.data?.[column]);
}

// A GSTAT row is a personal-hearing task when any of its entered values reads as
// "GSTAT-PH" / "GSTAT PH" (or "personal hearing"). Only these are surfaced in the
// TaskLine overview; plain GSTAT appeal rows are excluded.
function gstatRowIsPersonalHearing(row: GstatAppealRow) {
  const joined = Object.values(row.data ?? {})
    .map((value) => String(value ?? "").toLowerCase())
    .join(" | ");
  return joined.includes("gstat-ph") || joined.includes("gstat ph") || joined.includes("personal hearing");
}

function gstatAppealToTaskRecord(row: GstatAppealRow): TaskRecord {
  const tasklineData: TaskLineRow = {
    document_link: gstatText(row, "Document Link"),
    due_date: gstatText(row, "Due Date"),
    entity: gstatText(row, "Entity Name"),
    entity_group: gstatText(row, "Entity Group"),
    name: gstatText(row, "Name"),
    register_key: gstatModuleKey,
    remarks: gstatText(row, "Remark"),
    resource: "",
    stage: "",
    state_name: gstatText(row, "State Name"),
    status_open_close: "Open",
    task: "GSTAT-PH",
    task_code: gstatText(row, "Sno") || text(row.row_number),
    team: gstatText(row, "Person handling")
  };
  return {
    created_at: "",
    created_by: null,
    custom_values: { taskline_data: tasklineData, workline_module: gstatModuleKey },
    description: null,
    due_at: null,
    id: `gstat:${row.id}`,
    organisation_id: "",
    title: tasklineData.entity || "GSTAT-PH",
    updated_at: text(row.updated_at)
  };
}

async function loadGstatRecordsForOverview(admin: ReturnType<typeof createAdminClient>, access: AccessScope) {
  const { data, error } = await admin
    .from("gstat_appeals")
    .select("id,row_number,data,updated_at")
    .eq("organisation_code", gstatOrganisationCode)
    .order("row_number", { ascending: true });
  if (error) {
    return { data: null, error };
  }
  const rows = ((data ?? []) as GstatAppealRow[])
    .filter((row) => access.canViewAll || !access.teams.length || teamIsAllowed(gstatText(row, "Person handling"), access.teams))
    .filter(gstatRowIsPersonalHearing)
    .map(gstatAppealToTaskRecord);
  return { data: rows, error: null };
}

function getRegisterKey(searchParams: URLSearchParams): RegisterKey {
  const value = text(searchParams.get("register")) as RegisterKey;
  return registerKeys.has(value) ? value : "taskline";
}

function getStoredRegisterKey(row: TaskLineRow | undefined): RegisterKey {
  const value = text(row?.register_key) as RegisterKey;
  return registerKeys.has(value) ? value : "taskline";
}

function readId(value: unknown) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const maybeRecord = value as { id?: unknown };
  return text(maybeRecord.id) || null;
}

function toDateTime(value: unknown) {
  const raw = normalizeDisplayDate(value);

  if (!raw) {
    return null;
  }

  const parsed = parseDisplayDate(raw);
  return parsed ? parsed.toISOString() : null;
}

function normalizeDisplayDate(value: unknown) {
  const raw = text(value);

  if (!raw) {
    return "";
  }

  const dayMonthYear = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/);

  if (dayMonthYear) {
    const day = Number(dayMonthYear[1]);
    const month = Number(dayMonthYear[2]);
    const year = Number(dayMonthYear[3].length === 2 ? `20${dayMonthYear[3]}` : dayMonthYear[3]);
    return formatDisplayDate(year, month, day);
  }

  const yearMonthDay = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);

  if (yearMonthDay) {
    return formatDisplayDate(Number(yearMonthDay[1]), Number(yearMonthDay[2]), Number(yearMonthDay[3]));
  }

  const parsed = new Date(raw);

  if (Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() < 1900 || parsed.getUTCFullYear() > 2200) {
    return "";
  }

  return formatDisplayDate(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, parsed.getUTCDate());
}

function parseDisplayDate(value: string) {
  const match = value.match(/^(\d{2})-(\d{2})-(\d{4})$/);

  if (!match) {
    return null;
  }

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

function formatDisplayDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));

  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return "";
  }

  return `${pad2(day)}-${pad2(month)}-${year}`;
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

const pendencySelect = [
  "id",
  "workline_module:custom_values->>workline_module",
  "team:custom_values->taskline_data->>team",
  "name:custom_values->taskline_data->>name",
  "task:custom_values->taskline_data->>task",
  "stage:custom_values->taskline_data->>stage",
  "status_open_close:custom_values->taskline_data->>status_open_close",
  "due_date:custom_values->taskline_data->>due_date",
  "register_key:custom_values->taskline_data->>register_key"
].join(",");
type PendencyLeanRow = Record<string, string | null>;

/**
 * The personal team board is a single partner's own view of their team's whole
 * workload, so it is served only to that login. Swap the email to move it, or
 * add entries to give another partner the same board for their team.
 */
const teamFocusBoards: { email: string; team: string }[] = [{ email: "shuchi@dhaddaonline.com", team: "Team 03" }];

function teamFocusBoardFor(user: User) {
  const email = String(user.email ?? "").trim().toLowerCase();
  return teamFocusBoards.find((board) => board.email === email) ?? null;
}

function isPartnerUser(user: User) {
  return String(user.app_metadata?.workline_role ?? "").trim().toLowerCase().includes("partner");
}

/**
 * Firm-wide pendency of show cause notices and appeals in the Litigation
 * register, grouped by team. Partners only: this deliberately crosses the
 * per-team access boundary that the rest of the register enforces.
 */
async function loadPendencySummary(admin: ReturnType<typeof createAdminClient>, organisationId: string, user: User) {
  if (!isPartnerUser(user)) {
    return NextResponse.json({ error: "The pendency report is available to partners." }, { status: 403 });
  }

  const rows: PendencyLeanRow[] = [];
  const pageSize = 1000;

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await admin
      .from("tasks")
      .select(pendencySelect)
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const batch = (data ?? []) as unknown as PendencyLeanRow[];
    rows.push(...batch);

    if (batch.length < pageSize) {
      break;
    }
  }

  const today = todayKey();
  const soonCutoff = dueSoonCutoffKey(today);
  const monthEnd = monthEndKey(today);
  const byTeam = new Map<string, PendencyTeamRow>();
  const board = teamFocusBoardFor(user);
  const boardTeamKey = board ? teamMatchKey(board.team) : "";
  const focusByTask = new Map<string, TeamFocusRow>();
  const focusByName = new Map<string, TeamFocusRow>();

  // Spellings seen for each person key, so the board can show the wording the
  // firm uses most rather than whichever row happened to be read first.
  const nameSpellings = new Map<string, Map<string, number>>();

  /**
   * @param key   what rows are grouped by. For people this is the normalised
   *              person key, so "CA Shuchi Sethi" and "Shuchi Sethi" are one
   *              row and the TaskLine link behind it finds both.
   * @param label what that group is called on screen.
   */
  function addFocusRow(group: Map<string, TeamFocusRow>, key: string, label: string, dueDate: unknown) {
    const entry = group.get(key) ?? { dueSoon: 0, label, total: 0, urgency: emptyUrgencyCounts() };

    entry.total += 1;
    entry.urgency[pendencyUrgency(dueDate, today, monthEnd)] += 1;

    if (pendencyDueState(dueDate, today, soonCutoff) === "dueSoon") {
      entry.dueSoon += 1;
    }

    group.set(key, entry);
  }

  function addFocusName(rawName: string, dueDate: unknown) {
    const spelling = text(rawName);
    const key = normalizePersonName(spelling);

    if (!key) {
      addFocusRow(focusByName, teamFocusEmptyLabel, teamFocusEmptyLabel, dueDate);
      return;
    }

    const seen = nameSpellings.get(key) ?? new Map<string, number>();
    seen.set(spelling, (seen.get(spelling) ?? 0) + 1);
    nameSpellings.set(key, seen);

    addFocusRow(focusByName, key, spelling, dueDate);
  }

  /** The most-used spelling of a person's name, shortest wins a tie. */
  function preferredSpelling(key: string, fallback: string) {
    const seen = nameSpellings.get(key);

    if (!seen) {
      return fallback;
    }

    return Array.from(seen.entries()).sort(
      (first, second) => second[1] - first[1] || first[0].length - second[0].length || first[0].localeCompare(second[0])
    )[0][0];
  }

  for (const row of rows) {
    if (getStoredRegisterKey({ register_key: text(row.register_key) }) !== "taskline") {
      continue;
    }

    const isPending = isPendingMatter(row.stage, row.status_open_close);

    // The personal board covers every task type except personal hearings, which
    // are an attendance to keep rather than work waiting on the team.
    if (board && isPending && !isPersonalHearingTask(row.task) && teamMatchKey(pendencyTeamLabel(row.team)) === boardTeamKey) {
      const task = text(row.task) || teamFocusEmptyLabel;
      addFocusRow(focusByTask, task.toLowerCase(), task, row.due_date);
      addFocusName(text(row.name), row.due_date);
    }

    const kind = classifyPendencyKind(row.task);

    if (!kind || !isPending) {
      continue;
    }

    const label = pendencyTeamLabel(row.team);
    const key = teamMatchKey(label) || label.toLowerCase();
    const entry = byTeam.get(key) ?? {
      counts: emptyKindCounts(),
      dueSoon: emptyKindCounts(),
      team: label,
      urgency: emptyKindUrgency()
    };

    entry.counts[kind] += 1;
    entry.urgency[kind][pendencyUrgency(row.due_date, today, monthEnd)] += 1;

    if (pendencyDueState(row.due_date, today, soonCutoff) === "dueSoon") {
      entry.dueSoon[kind] += 1;
    }

    byTeam.set(key, entry);
  }

  const byTotalThenLabel = (first: TeamFocusRow, second: TeamFocusRow) =>
    second.total - first.total || first.label.localeCompare(second.label, undefined, { numeric: true });

  const summary: PendencySummary = {
    asOf: indiaTodayDisplayDate(),
    ...(board
      ? {
          teamFocus: {
            byName: Array.from(focusByName.entries())
              .map(([key, row]) => ({ ...row, label: preferredSpelling(key, row.label) }))
              .sort(byTotalThenLabel),
            byTask: Array.from(focusByTask.values()).sort(byTotalThenLabel),
            team: board.team
          }
        }
      : {}),
    teams: Array.from(byTeam.values()).sort((first, second) => {
      const firstTotal = Object.values(first.counts).reduce((sum, value) => sum + value, 0);
      const secondTotal = Object.values(second.counts).reduce((sum, value) => sum + value, 0);
      return secondTotal - firstTotal || first.team.localeCompare(second.team, undefined, { numeric: true });
    })
  };

  return NextResponse.json(summary);
}

function createAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("TaskLine service is not configured.");
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
}

// Cross-team visibility: members of the key team also see the mapped teams'
// tasks (Team 8 members see Team 5 tasks as well). Keys and values are
// matched on the team number, so any spelling (Team 8 / Team-08) works.
const teamVisibilityExtensions: Record<string, string[]> = {
  "team 8": ["Team 05"]
};

function teamVisibilityKey(value: unknown) {
  const digits = text(value).match(/\d+/)?.[0];
  return digits ? `team ${Number.parseInt(digits, 10)}` : text(value).toLowerCase();
}

function expandTeamVisibility(teams: string[]) {
  const expanded = [...teams];
  for (const team of teams) {
    for (const extra of teamVisibilityExtensions[teamVisibilityKey(team)] ?? []) {
      if (!expanded.some((existing) => teamVisibilityKey(existing) === teamVisibilityKey(extra))) {
        expanded.push(extra);
      }
    }
  }
  return expanded;
}

function getAccess(user: User): AccessScope {
  const role = text(user.user_metadata?.role).toLowerCase();
  const team = readPrimaryTeam(user);
  const teams = expandTeamVisibility(readUserTeams(user));
  // Partners/owners/admins and the "Others" designation see the whole TaskLine
  // (all teams); everyone else is scoped to their own team(s).
  const canViewAll =
    role === "partner" || role.includes("partner") || role === "owner" || role === "admin" || role.includes("other");

  return {
    canViewAll,
    role,
    team,
    teams
  };
}

async function getOrganisationId(admin: ReturnType<typeof createAdminClient>, user: User) {
  const cached = organisationIdCache.get(user.id);
  if (cached) {
    return { organisationId: cached };
  }

  const { data, error } = await admin
    .from("users")
    .select("organisation_id")
    .eq("id", user.id)
    .single();

  if (!error && data?.organisation_id) {
    organisationIdCache.set(user.id, data.organisation_id as string);
    return { organisationId: data.organisation_id as string };
  }

  const organisationCode = text(user.user_metadata?.organisation_id) || defaultOrganisationCode;
  const slug = organisationCode.toLowerCase();
  const existingOrganisation = await admin.from("organisations").select("id").eq("slug", slug).maybeSingle();

  if (existingOrganisation.error) {
    return { error: NextResponse.json({ error: existingOrganisation.error.message }, { status: 500 }) };
  }

  const organisationId = existingOrganisation.data?.id;

  if (!organisationId) {
    return { error: NextResponse.json({ error: "Could not prepare TaskLine workspace." }, { status: 500 }) };
  }

  await admin.from("users").upsert({
    email: user.email ?? "",
    full_name: text(user.user_metadata?.full_name) || null,
    id: user.id,
    organisation_id: organisationId,
    status: "active"
  });

  organisationIdCache.set(user.id, organisationId);
  return { organisationId };
}

async function requireUser() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet: CookieToSet[]) {
          cookiesToSet.forEach(({ name, options, value }) => {
            cookieStore.set(name, value, options);
          });
        }
      }
    }
  );
  const {
    data: { user },
    error
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { error: NextResponse.json({ error: "Not authenticated." }, { status: 401 }) };
  }

  return { user };
}

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalizeTaskCode(value: unknown) {
  return text(value).toLocaleLowerCase();
}

function taskLineTeamVariants(value: unknown) {
  const current = text(value);
  const digits = current.match(/\d+/)?.[0];

  if (!digits) {
    return current ? [current] : [];
  }

  const teamNumber = Number.parseInt(digits, 10);
  const padded = String(teamNumber).padStart(2, "0");

  return Array.from(new Set([
    current,
    `Team-${padded}`,
    `Team -${padded}`,
    `Team ${padded}`,
    `Team-${teamNumber}`,
    `Team -${teamNumber}`,
    `Team ${teamNumber}`
  ]));
}

function normalizeTeam(value: unknown) {
  return text(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unknown error";
}

// ---------------------------------------------------------------------------
// Resource allocation email
// ---------------------------------------------------------------------------

const allocationAppUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "https://www.worklineco.com").replace(/\/+$/, "");
const allocationEmailExcludedRecipients = new Set(["shuchi@dhaddaonline.com"]);

function resourceAllocationChanged(previous: string, next: string) {
  if (!next.trim()) {
    return false;
  }
  return allocationNameList(previous) !== allocationNameList(next);
}

function allocationNameList(value: string) {
  return allocationSplitNames(value).sort().join("|");
}

function allocationSplitNames(value: unknown) {
  return text(value)
    .split(/[,;/\n]+/)
    .map(allocationNormalizeName)
    .filter(Boolean);
}

function allocationNormalizeName(value: unknown) {
  const honorifics = new Set(["ca", "cs", "cma", "adv", "advocate", "mr", "mrs", "ms", "dr", "shri", "smt", "sh"]);
  const parts = text(value)
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  while (parts.length > 1 && honorifics.has(parts[0])) {
    parts.shift();
  }

  return parts.join(" ");
}

// "Pending for review" stage mail: Team 03 tasks only.
const pendingReviewRecipient = "shuchi@dhaddaonline.com";

// One-off recovery: resend the task-creation mails (resource allocation,
// name tag, senior-manager "new task added") for tasks created after the
// given ISO time - used to backfill mails missed during an SMTP outage.
// Guarded by CRON_SECRET; tasks whose allocation mails already went out
// (per the audit log) are skipped, so re-running never duplicates.
async function resendAllocationMails(request: Request, sinceRaw: string) {
  const secret = process.env.CRON_SECRET;
  const header = request.headers.get("authorization") ?? "";

  if (!secret || header !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const since = new Date(sinceRaw);

  if (Number.isNaN(since.getTime()) || Date.now() - since.getTime() > 7 * 86400000) {
    return NextResponse.json({ error: "Provide a valid ISO time within the last 7 days." }, { status: 400 });
  }

  const admin = createAdminClient();
  const result = await admin
    .from("tasks")
    .select("id,organisation_id,title,description,due_at,custom_values,created_by,created_at,updated_at")
    .in("custom_values->>workline_module", modulesForRegister("all"))
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: true })
    .limit(200);

  if (result.error) {
    return NextResponse.json({ error: result.error.message }, { status: 500 });
  }

  const records = (result.data ?? []) as TaskRecord[];
  const mailedIds = new Set<string>();

  if (records.length) {
    const sentLogs = await admin
      .from("audit_logs")
      .select("entity_id")
      .eq("action", "taskline.allocation_email_sent")
      .in("entity_id", records.map((record) => record.id))
      .limit(2000);

    for (const row of sentLogs.data ?? []) {
      mailedIds.add(text((row as { entity_id?: string | null }).entity_id));
    }
  }

  let sent = 0;
  let skipped = 0;
  const processed: string[] = [];

  for (const record of records) {
    if (mailedIds.has(record.id)) {
      skipped += 1;
      continue;
    }

    const row = record.custom_values?.taskline_data ?? {};

    if (text(row.resource)) {
      await sendResourceAllocationMail(admin, record.organisation_id, record);
    }

    if (text(row.name)) {
      await sendResourceAllocationMail(admin, record.organisation_id, record, "name");
    }

    await sendResourceAllocationMail(admin, record.organisation_id, record, "senior_manager");
    sent += 1;
    processed.push(text(row.task_code) || text(row.entity) || record.id);
  }

  return NextResponse.json({ processed, sent, since: since.toISOString(), skipped, total: records.length });
}

function isPendingReviewStage(value: unknown) {
  return text(value).trim().toLowerCase() === "pending for review";
}

async function sendPendingReviewMail(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  record: TaskRecord
) {
  try {
    const row = record.custom_values?.taskline_data ?? {};

    if (teamMatchKey(row.team) !== teamMatchKey("Team 03")) {
      return;
    }

    const smtp = allocationSmtpConfiguration();

    if ("error" in smtp) {
      console.warn("Pending-review email skipped:", smtp.error);
      return;
    }

    const transporter = createTransport({
      auth: {
        pass: smtp.password,
        user: smtp.user
      },
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465
    });

    const entity = text(row.entity) || "TaskLine task";
    const taskName = text(row.task) || "Task";
    const taskCode = text(row.task_code) || "-";
    const team = text(row.team) || "-";
    const manager = text(row.name) || "-";
    const resource = text(row.resource) || "-";
    const dueDate = text(row.due_date) || "Not set";
    const bodyText = [
      "TASK PENDING FOR REVIEW",
      "",
      entity,
      `Task: ${taskName}`,
      `Task Code: ${taskCode}`,
      `Team: ${team}`,
      `Manager: ${manager}`,
      `Resource: ${resource}`,
      `Due date: ${dueDate}`,
      "",
      `Open TaskLine: ${allocationAppUrl}/taskline`
    ].join("\n");
    const safeEntity = allocationEscapeHtml(entity);
    const bodyHtml = `<!doctype html>
<html>
  <body style="margin:0;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <div style="display:none;max-height:0;overflow:hidden;">${safeEntity} — pending for review.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fa;padding:28px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;">
            <tr>
              <td style="padding:24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td width="52" valign="top">
                      <div style="width:44px;height:44px;border-radius:14px;background:#fef3c7;color:#b45309;text-align:center;line-height:44px;font-size:21px;">&#128269;</div>
                    </td>
                    <td style="padding-left:14px;">
                      <div style="font-size:12px;line-height:18px;font-weight:700;letter-spacing:1.2px;color:#b45309;">TASK PENDING FOR REVIEW</div>
                      <div style="margin-top:6px;font-size:17px;line-height:24px;font-weight:700;color:#172033;">${safeEntity}</div>
                      <table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:12px;font-size:14px;line-height:22px;">
                        <tr>
                          <td style="width:88px;color:#94a3b8;font-weight:600;">Task</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(taskName)}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Task Code</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(taskCode)}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Team</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(team)}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Manager</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(manager)}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Resource</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(resource)}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Due date</td>
                          <td style="color:#475569;font-weight:600;">${allocationEscapeHtml(dueDate)}</td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
                <div style="margin-top:22px;text-align:center;">
                  <a href="${allocationEscapeHtml(`${allocationAppUrl}/taskline`)}" style="display:inline-block;border-radius:10px;background:#1e3168;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 22px;">Open TaskLine</a>
                </div>
              </td>
            </tr>
          </table>
          <div style="padding-top:12px;font-size:11px;line-height:18px;color:#94a3b8;">Automated notification from WorkLine Co</div>
        </td>
      </tr>
    </table>
  </body>
</html>`;

    await transporter.sendMail({
      from: smtp.from,
      html: bodyHtml,
      subject: `Pending for review: ${entity} — ${taskName}`,
      text: bodyText,
      to: pendingReviewRecipient
    });

    await admin.from("audit_logs").insert({
      action: "taskline.pending_review_email_sent",
      actor_user_id: null,
      entity_id: record.id,
      entity_type: "taskline_email_pending_review",
      new_value: {
        recipient: pendingReviewRecipient,
        task_code: taskCode,
        sent_at: new Date().toISOString()
      },
      old_value: null,
      organisation_id: organisationId
    });
  } catch (error) {
    console.error("Pending-review email failed:", error);
  }
}

function allocationIsEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function allocationSmtpConfiguration() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT ?? 465);
  const from = process.env.TASK_REMINDER_FROM_EMAIL ?? process.env.OTP_FROM_EMAIL ?? "";
  const userMatch = from.match(/<([^>]+)>/);
  const user = process.env.SMTP_USER ?? userMatch?.[1]?.trim() ?? (from.includes("@") ? from.trim() : undefined);
  const password = process.env.SMTP_APP_PASSWORD?.replace(/\s+/g, "");

  if (!host || !user || !password || !Number.isFinite(port)) {
    return { error: "Task allocation email is not configured." as const };
  }

  return {
    from: from || `WorkLine Co <${user}>`,
    host,
    password,
    port,
    user
  };
}

function allocationEscapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[character] ?? character);
}

async function sendResourceAllocationMail(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  record: TaskRecord,
  field: "name" | "resource" | "senior_manager" = "resource"
) {
  try {
    const row = record.custom_values?.taskline_data ?? {};
    const targetValue = field === "name" ? row.name : row.resource;
    const targetNames = allocationSplitNames(targetValue);

    if (field !== "senior_manager" && !targetNames.length) {
      return;
    }

    const smtp = allocationSmtpConfiguration();

    if ("error" in smtp) {
      console.error("TaskLine allocation email skipped:", smtp.error);
      return;
    }

    // Recipient emails come from the Team Members tab data: organisation
    // members joined with their auth profile (metadata name + login email).
    const members = await admin
      .from("users")
      .select("id,email,full_name,status")
      .eq("organisation_id", organisationId)
      .limit(2000);

    if (members.error) {
      console.error("TaskLine allocation email: could not load members:", members.error.message);
      return;
    }

    const authUsersById = new Map<string, User>();
    for (let page = 1; page <= 20; page += 1) {
      const listed = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (listed.error) {
        console.error("TaskLine allocation email: could not list auth users:", listed.error.message);
        break;
      }
      for (const user of listed.data.users) {
        authUsersById.set(user.id, user);
      }
      if (listed.data.users.length < 1000) {
        break;
      }
    }

    const recipients = new Set<string>();

    for (const member of members.data ?? []) {
      if (text(member.status).toLowerCase() === "inactive") {
        continue;
      }

      const user = authUsersById.get(member.id);

      // Senior Managers receive the new-task mail regardless of the Name and
      // Resource columns - but only for their own team's tasks; the other
      // modes match members by name.
      if (field === "senior_manager") {
        const role = `${text(user?.user_metadata?.role)} ${text(user?.app_metadata?.workline_role)}`.toLowerCase();
        if (role.includes("senior manager") && userHasTeam(user, row.team)) {
          const email = text(user?.email || member.email).toLowerCase();
          if (allocationIsEmail(email) && !allocationEmailExcludedRecipients.has(email)) {
            recipients.add(email);
          }
        }
        continue;
      }

      const name = allocationNormalizeName(
        user?.user_metadata?.full_name ?? user?.user_metadata?.name ?? member.full_name ?? user?.email
      );

      if (name && targetNames.includes(name)) {
        const email = text(user?.email || member.email).toLowerCase();

        if (allocationIsEmail(email) && !allocationEmailExcludedRecipients.has(email)) {
          recipients.add(email);
        }
      }
    }

    if (!recipients.size) {
      console.warn(`TaskLine allocation email: no member email found for ${field}:`, text(targetValue));
      return;
    }

    const transporter = createTransport({
      auth: {
        pass: smtp.password,
        user: smtp.user
      },
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465
    });

    const entity = text(row.entity) || "TaskLine task";
    const taskName = text(row.task) || "Task";
    const dueDate = text(row.due_date) || "Not set";
    const team = text(row.team) || "-";
    const stage = text(row.stage) || "-";
    const period = text(row.period) || "-";
    const allocatedBy = text(row.name) || "-";
    const heading = field === "senior_manager" ? "NEW TASK ADDED" : field === "name" ? "YOU HAVE BEEN TAGGED ON A TASK" : "NEW TASK ALLOCATED TO YOU";
    const subject = field === "senior_manager" ? `New task added: ${entity} — ${taskName}` : field === "name" ? `You have been tagged: ${entity} — ${taskName}` : `New task allocated: ${entity} — ${taskName}`;
    const bodyText = [
      heading,
      "",
      entity,
      `Task: ${taskName}`,
      `Team: ${team}`,
      `Stage: ${stage}`,
      `Period: ${period}`,
      `Manager: ${allocatedBy}`,
      `Due date: ${dueDate}`,
      "",
      `Open TaskLine: ${allocationAppUrl}/taskline`
    ].join("\n");
    const safeEntity = allocationEscapeHtml(entity);
    const safeTask = allocationEscapeHtml(taskName);
    const safeDueDate = allocationEscapeHtml(dueDate);
    const safeTeam = allocationEscapeHtml(team);
    const safeStage = allocationEscapeHtml(stage);
    const safePeriod = allocationEscapeHtml(period);
    const safeAllocatedBy = allocationEscapeHtml(allocatedBy);
    const bodyHtml = `<!doctype html>
<html>
  <body style="margin:0;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <div style="display:none;max-height:0;overflow:hidden;">${safeEntity}${field === "senior_manager" ? " — a new task has been added." : field === "name" ? " — you have been tagged on this task." : " has been allocated to you."}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fa;padding:28px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;">
            <tr>
              <td style="padding:24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td width="52" valign="top">
                      <div style="width:44px;height:44px;border-radius:14px;background:#dbeafe;color:#1d4ed8;text-align:center;line-height:44px;font-size:21px;">&#128203;</div>
                    </td>
                    <td style="padding-left:14px;">
                      <div style="font-size:12px;line-height:18px;font-weight:700;letter-spacing:1.2px;color:#1d4ed8;">${heading}</div>
                      <div style="margin-top:6px;font-size:17px;line-height:24px;font-weight:700;color:#172033;">${safeEntity}</div>
                      <table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:12px;font-size:14px;line-height:22px;">
                        <tr>
                          <td style="width:78px;color:#94a3b8;font-weight:600;">Task</td>
                          <td style="color:#475569;font-weight:600;">${safeTask}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Team</td>
                          <td style="color:#475569;font-weight:600;">${safeTeam}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Stage</td>
                          <td style="color:#475569;font-weight:600;">${safeStage}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Period</td>
                          <td style="color:#475569;font-weight:600;">${safePeriod}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Manager</td>
                          <td style="color:#475569;font-weight:600;">${safeAllocatedBy}</td>
                        </tr>
                        <tr>
                          <td style="color:#94a3b8;font-weight:600;">Due date</td>
                          <td style="color:#475569;font-weight:600;">${safeDueDate}</td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
                <div style="margin-top:22px;text-align:center;">
                  <a href="${allocationEscapeHtml(`${allocationAppUrl}/taskline`)}" style="display:inline-block;border-radius:10px;background:#1e3168;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 22px;">Open TaskLine</a>
                </div>
              </td>
            </tr>
          </table>
          <div style="padding-top:12px;font-size:11px;line-height:18px;color:#94a3b8;">Automated notification from WorkLine Co</div>
        </td>
      </tr>
    </table>
  </body>
</html>`;

    for (const recipient of recipients) {
      await transporter.sendMail({
        from: smtp.from,
        html: bodyHtml,
        subject,
        text: bodyText,
        to: recipient
      });

      const logged = await admin.from("audit_logs").insert({
        action: "taskline.allocation_email_sent",
        actor_user_id: null,
        entity_id: record.id,
        entity_type: "taskline_email_allocation",
        new_value: {
          field,
          recipient,
          name: text(row.name),
          resource: text(row.resource),
          sent_at: new Date().toISOString()
        },
        old_value: null,
        organisation_id: organisationId
      });

      if (logged.error) {
        console.error("Could not record TaskLine allocation email:", logged.error.message);
      }
    }
  } catch (error) {
    console.error("TaskLine allocation email failed:", error);
  }
}

// ---------------------------------------------------------------------------
// Instant due-today reminder
// ---------------------------------------------------------------------------

/**
 * Sends the "TASK DUE TODAY" reminder immediately when a task's due date is
 * set to today after the daily 09:00 IST mail has already gone out. Uses the same
 * recipient rules and audit-log dedupe keys as the cron, so neither path
 * ever double-sends.
 */
async function sendDueTodayReminderNow(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  record: TaskRecord
) {
  try {
    const row = record.custom_values?.taskline_data ?? {};
    const status = text(row.status_open_close).toLowerCase();

    if (status === "close" || status === "closed") {
      return;
    }

    const smtp = allocationSmtpConfiguration();

    if ("error" in smtp) {
      console.error("TaskLine due-today email skipped:", smtp.error);
      return;
    }

    const todayKey = indiaTodayKey();
    const recipients = new Set(parseEmailAddresses(row.reminder_email));

    for (const extra of extraDueRecipientsByTeam[teamMatchKey(row.team)] ?? []) {
      if (isEmail(extra.toLowerCase())) {
        recipients.add(extra.toLowerCase());
      }
    }

    const members = await admin
      .from("users")
      .select("id,email,full_name,status")
      .eq("organisation_id", organisationId)
      .limit(2000);

    if (members.error) {
      console.error("TaskLine due-today email: could not load members:", members.error.message);
    }

    const authUsersById = new Map<string, User>();
    for (let page = 1; page <= 20; page += 1) {
      const listed = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (listed.error) {
        console.error("TaskLine due-today email: could not list auth users:", listed.error.message);
        break;
      }
      for (const user of listed.data.users) {
        authUsersById.set(user.id, user);
      }
      if (listed.data.users.length < 1000) {
        break;
      }
    }

    const resourceNames = splitNames(row.resource);
    const rowTeamKey = teamMatchKey(row.team);

    for (const member of members.data ?? []) {
      if (text(member.status).toLowerCase() === "inactive") {
        continue;
      }

      const user = authUsersById.get(member.id);
      const memberName = allocationNormalizeName(
        user?.user_metadata?.full_name ?? user?.user_metadata?.name ?? member.full_name ?? user?.email
      );
      const roleText = `${text(user?.user_metadata?.role)} ${text(user?.user_metadata?.designation)}`;
      const isResource = Boolean(memberName) && resourceNames.includes(memberName);
      const isTeamManager =
        isManagerRoleText(roleText) && Boolean(rowTeamKey) && userHasTeam(user, row.team);

      if (!isResource && !isTeamManager) {
        continue;
      }

      const email = text(user?.email || member.email).toLowerCase();
      if (allocationIsEmail(email)) {
        recipients.add(email);
      }
    }

    if (!recipients.size) {
      return;
    }

    // Dedupe against anything already sent for this task today (same audit
    // key structure the daily cron writes and reads).
    const sentToday = await admin
      .from("audit_logs")
      .select("new_value")
      .eq("action", "taskline.due_email_sent")
      .eq("entity_type", "taskline_email_reminder")
      .eq("entity_id", record.id)
      .gte("created_at", new Date(Date.now() - 2 * 86400000).toISOString())
      .limit(200);
    const alreadySent = new Set(
      (sentToday.data ?? [])
        .map((log) => (log.new_value ?? {}) as { due_date?: string; recipient?: string })
        .filter((value) => text(value.due_date) === todayKey)
        .map((value) => text(value.recipient).toLowerCase())
    );

    const transporter = createTransport({
      auth: {
        pass: smtp.password,
        user: smtp.user
      },
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465
    });

    const entity = text(row.entity) || "TaskLine task";
    const taskCode = text(row.task_code);
    const taskName = text(row.task) || "Task";
    const subject = taskCode
      ? `Due today: ${taskCode} — ${entity} — ${taskName}`
      : `Due today: ${entity} — ${taskName}`;
    const bodyText = [
      "TASK DUE TODAY",
      "",
      entity,
      `Task Code: ${text(row.task_code) || "-"}`,
      `Task: ${taskName}`,
      `Team: ${text(row.team) || "-"}`,
      `Resource: ${text(row.resource) || "-"}`,
      `Stage: ${text(row.stage) || "-"}`,
      `Period: ${text(row.period) || "-"}`,
      `Due date: ${text(row.due_date) || "-"}`,
      "",
      `Open TaskLine: ${allocationAppUrl}/taskline`
    ].join("\n");

    for (const recipient of recipients) {
      if (alreadySent.has(recipient)) {
        continue;
      }

      await transporter.sendMail({
        from: smtp.from,
        subject,
        text: bodyText,
        to: recipient
      });

      const logged = await admin.from("audit_logs").insert({
        action: "taskline.due_email_sent",
        actor_user_id: null,
        entity_id: record.id,
        entity_type: "taskline_email_reminder",
        new_value: {
          due_date: todayKey,
          recipient,
          sent_at: new Date().toISOString()
        },
        old_value: null,
        organisation_id: organisationId
      });

      if (logged.error) {
        console.error("Could not record TaskLine due-today email:", logged.error.message);
      }
    }
  } catch (error) {
    console.error("TaskLine due-today email failed:", error);
  }
}

