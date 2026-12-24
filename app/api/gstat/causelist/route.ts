import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { identityKeys, matchReason, normalizeBench, type GstatMatterFields } from "@/lib/gstat/identity-keys";

type CookieToSet = { name: string; options: CookieOptions; value: string };
type RowData = Record<string, string | number>;
type AppealRow = { data: RowData; id: string; row_number: number };
// One line of a GSTAT cause list, as the collector reads it off the page.
type CauseListEntry = {
  bench?: string;
  caseNumber?: string;
  court?: string;
  filingNumber?: string;
  hearingDate?: string;
  partyName?: string;
  purpose?: string;
  status?: string;
};

const organisationCode = "DCO1433";
const causeListSource = "GSTAT cause list";

export async function POST(request: Request) {
  const auth = await requireUser();
  if ("error" in auth) {
    return auth.error;
  }

  const payload = (await request.json().catch(() => ({}))) as {
    checkedOn?: string;
    entries?: CauseListEntry[];
    hearingDate?: string;
  };
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  if (!entries.length) {
    return NextResponse.json({ error: "No cause-list rows were sent." }, { status: 400 });
  }

  const checkedOn = text(payload.checkedOn) || formatToday();
  const admin = createAdminClient();
  const existing = await admin
    .from("gstat_appeals")
    .select("id,row_number,data")
    .eq("organisation_code", organisationCode)
    .order("row_number", { ascending: true });

  if (existing.error) {
    return NextResponse.json({ error: existing.error.message }, { status: 500 });
  }

  const rows = (existing.data ?? []) as AppealRow[];
  // One pass over the register builds the key index the whole run matches
  // against, so a 65-court cause list is still a single scan.
  const index = new Map<string, AppealRow>();
  for (const row of rows) {
    for (const key of identityKeys(fieldsOf(row.data))) {
      if (!index.has(key)) {
        index.set(key, row);
      }
    }
  }

  const listed: Array<{ caseNumber: string; client: string; matchedBy: string; taskCode: string }> = [];
  const unmatched: CauseListEntry[] = [];
  const auditEntries: Array<Record<string, unknown>> = [];
  let updated = 0;

  for (const entry of entries) {
    const incoming: GstatMatterFields = {
      bench: entry.bench,
      caseNumbers: entry.caseNumber,
      filingNumber: entry.filingNumber
    };
    let match: AppealRow | undefined;
    for (const key of identityKeys(incoming)) {
      const found = index.get(key);
      if (found) {
        match = found;
        break;
      }
    }

    if (!match) {
      unmatched.push(entry);
      continue;
    }

    const before = { ...match.data };
    const next = { ...match.data };

    // Authoritative: the portal is the source of truth for where a matter
    // stands and when it was last seen there.
    const hearingDate = text(entry.hearingDate) || text(payload.hearingDate);
    if (hearingDate) {
      next["Next Hearing Date"] = hearingDate;
    }
    if (text(entry.status)) {
      next["Proceedings Status"] = text(entry.status);
    }
    next["Last Seen on Portal"] = checkedOn;

    // Gap-filling only: nothing a person entered is overwritten by a listing.
    fillGap(next, "GSTAT Filing No.", entry.filingNumber);
    fillGap(next, "Bench", entry.bench);
    addCaseNumberAlias(next, entry.caseNumber);
    next.Source = mergeSource(next.Source, causeListSource);

    // A genuine disagreement is recorded, never resolved by picking a winner.
    const benchConflict =
      text(entry.bench) &&
      text(before.Bench) &&
      normalizeBench(entry.bench) &&
      normalizeBench(String(before.Bench)) &&
      normalizeBench(entry.bench) !== normalizeBench(String(before.Bench));
    if (benchConflict) {
      next.Remark = appendNote(
        next.Remark,
        `Cause list ${checkedOn}: listed at ${text(entry.bench)}, register says ${text(before.Bench)}`
      );
    }

    const changes = changedFields(before, next);
    if (changes.length) {
      const saved = await admin
        .from("gstat_appeals")
        .update({ data: next, updated_at: new Date().toISOString(), updated_by: auth.user.id })
        .eq("id", match.id)
        .eq("organisation_code", organisationCode);
      if (!saved.error) {
        updated += 1;
        for (const change of changes) {
          auditEntries.push({
            action: "update",
            actor_user_id: auth.user.id,
            appeal_id: match.id,
            field_name: change.field,
            new_value: change.newValue,
            old_value: change.oldValue,
            organisation_code: organisationCode
          });
        }
      }
    }

    listed.push({
      caseNumber: text(entry.caseNumber),
      client: text(match.data["Entity Name"]) || text(match.data.Name),
      matchedBy: matchReason(incoming, fieldsOf(match.data)),
      taskCode: text(match.data.Sno) || String(match.row_number)
    });
  }

  if (auditEntries.length) {
    await admin.from("gstat_audit_logs").insert(auditEntries);
  }

  await admin.from("gstat_audit_logs").insert({
    action: "cause_list",
    actor_user_id: auth.user.id,
    field_name: "cause_list",
    new_value: { checkedOn, entries: entries.length, listed: listed.length, updated },
    organisation_code: organisationCode
  });

  // Nothing is created here. A listing that matches no matter of ours is
  // reported for a person to look at, because the register must never gain a
  // row with an invented client name.
  return NextResponse.json({
    checkedOn,
    listed,
    ok: true,
    unmatched: unmatched.map((entry) => ({
      bench: text(entry.bench),
      caseNumber: text(entry.caseNumber),
      court: text(entry.court),
      partyName: text(entry.partyName)
    })),
    updated
  });
}

function fieldsOf(data: RowData): GstatMatterFields {
  return {
    bench: text(data.Bench),
    caseNumbers: text(data["GSTAT Case No."]),
    filingNumber: text(data["GSTAT Filing No."]) || text(data["Acknowledgment No."]),
    taskCode: text(data.Sno)
  };
}

function fillGap(data: RowData, field: string, value: unknown) {
  if (!text(data[field]) && text(value)) {
    data[field] = text(value);
  }
}

/** Keeps every bench-coded form seen, and never stores a bare number. */
function addCaseNumberAlias(data: RowData, value: unknown) {
  const incoming = text(value).replace(/\s+/g, "").toUpperCase();
  if (!incoming || incoming.split("/").length < 4) {
    return;
  }
  const held = text(data["GSTAT Case No."])
    .split(";")
    .map((part) => part.replace(/\s+/g, "").toUpperCase())
    .filter(Boolean);
  if (held.includes(incoming)) {
    return;
  }
  data["GSTAT Case No."] = [...held, incoming].join("; ");
}

function mergeSource(current: unknown, addition: string) {
  const parts = text(current)
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => part.toLowerCase() === addition.toLowerCase())) {
    return text(current);
  }
  return [...parts, addition].join(" + ");
}

function appendNote(current: unknown, note: string) {
  const existing = text(current);
  return existing ? `${existing} | ${note}` : note;
}

function changedFields(before: RowData, after: RowData) {
  const changes: Array<{ field: string; newValue: string; oldValue: string }> = [];
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const oldValue = text(before[field]);
    const newValue = text(after[field]);
    if (oldValue !== newValue) {
      changes.push({ field, newValue, oldValue });
    }
  }
  return changes;
}

function formatToday() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()}`;
}

function text(value: unknown) {
  return String(value ?? "").trim();
}

function createAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing Supabase server environment variables.");
  }
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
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
