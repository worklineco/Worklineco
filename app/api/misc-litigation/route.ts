import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { createClient, type User } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isViewOnlyRegisterUser, viewOnlyRegisterResponse } from "@/lib/register-access";

type CookieToSet = { name: string; options: CookieOptions; value: string };
type MiscRow = Record<string, string>;
type MiscRecord = {
  created_at?: string;
  custom_values: { misc_litigation_data?: MiscRow; workline_module?: string } | null;
  id: string;
};

const defaultOrganisationCode = "DCO1433";
const moduleKey = "misc_litigation";
const fetchBatchSize = 1000;
// The register's columns; anything else sent by a client is dropped.
const columns = [
  "name",
  "task_nature",
  "status",
  "due_date",
  "fees",
  "billing",
  "engaged_counsel",
  "engaged_counsel_fees",
  "forum"
] as const;

export async function GET() {
  const auth = await requireUser();
  if ("error" in auth) {
    return auth.error;
  }

  const admin = createAdminClient();
  const organisation = await getOrganisationId(admin, auth.user);
  if ("error" in organisation) {
    return organisation.error;
  }

  return loadResponse(admin, organisation.organisationId);
}

export async function POST(request: Request) {
  const auth = await requireUser();
  if ("error" in auth) {
    return auth.error;
  }

  if (isViewOnlyRegisterUser(auth.user)) {
    return viewOnlyRegisterResponse("Misc Litigation");
  }

  const payload = (await request.json().catch(() => ({}))) as {
    action?: string;
    id?: string;
    row?: MiscRow;
  };
  const action = text(payload.action) || "add";

  const admin = createAdminClient();
  const organisation = await getOrganisationId(admin, auth.user);
  if ("error" in organisation) {
    return organisation.error;
  }

  if (action === "add") {
    const row = cleanRow(payload.row ?? {});
    const inserted = await admin
      .from("tasks")
      .insert({
        created_by: auth.user.id,
        organisation_id: organisation.organisationId,
        ...toTaskValues(row)
      })
      .select("id,custom_values,created_at")
      .single();

    if (inserted.error) {
      return NextResponse.json({ error: inserted.error.message }, { status: 500 });
    }

    await writeAuditLog(admin, organisation.organisationId, auth.user.id, "misc_litigation.add", null, row);
    return NextResponse.json({ row: formatRecord(inserted.data as MiscRecord) });
  }

  if (action === "update") {
    const id = text(payload.id);
    if (!id) {
      return NextResponse.json({ error: "Row id is required." }, { status: 400 });
    }

    const existing = await admin
      .from("tasks")
      .select("id,custom_values,created_at")
      .eq("id", id)
      .eq("organisation_id", organisation.organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .single();

    if (existing.error) {
      return NextResponse.json({ error: existing.error.message }, { status: 500 });
    }

    const current = (existing.data as MiscRecord).custom_values?.misc_litigation_data ?? {};
    const row = cleanRow({ ...current, ...(payload.row ?? {}) });
    const updated = await admin
      .from("tasks")
      .update({ ...toTaskValues(row), updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("organisation_id", organisation.organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .select("id,custom_values,created_at")
      .single();

    if (updated.error) {
      return NextResponse.json({ error: updated.error.message }, { status: 500 });
    }

    await writeAuditLog(admin, organisation.organisationId, auth.user.id, "misc_litigation.update", current, row);
    return NextResponse.json({ row: formatRecord(updated.data as MiscRecord) });
  }

  return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
}

export async function DELETE(request: Request) {
  const auth = await requireUser();
  if ("error" in auth) {
    return auth.error;
  }

  if (isViewOnlyRegisterUser(auth.user)) {
    return viewOnlyRegisterResponse("Misc Litigation");
  }

  // Register deletion stays with Senior Managers and Partners.
  const role = String(auth.user.app_metadata?.workline_role ?? "").trim().toLowerCase();
  if (!role.includes("senior manager") && !role.includes("partner")) {
    return NextResponse.json({ error: "Only Senior Managers and Partners can delete register rows." }, { status: 403 });
  }

  const id = new URL(request.url).searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Row id is required." }, { status: 400 });
  }

  const admin = createAdminClient();
  const organisation = await getOrganisationId(admin, auth.user);
  if ("error" in organisation) {
    return organisation.error;
  }

  const existing = await admin
    .from("tasks")
    .select("id,custom_values,created_at")
    .eq("id", id)
    .eq("organisation_id", organisation.organisationId)
    .eq("custom_values->>workline_module", moduleKey)
    .single();

  if (existing.error) {
    return NextResponse.json({ error: "Misc Litigation row not found." }, { status: 404 });
  }

  const deleted = await admin
    .from("tasks")
    .delete()
    .eq("id", id)
    .eq("organisation_id", organisation.organisationId);

  if (deleted.error) {
    return NextResponse.json({ error: deleted.error.message }, { status: 500 });
  }

  await writeAuditLog(
    admin,
    organisation.organisationId,
    auth.user.id,
    "misc_litigation.delete",
    (existing.data as MiscRecord).custom_values?.misc_litigation_data ?? null,
    null
  );
  return NextResponse.json({ ok: true });
}

async function loadResponse(admin: ReturnType<typeof createAdminClient>, organisationId: string) {
  const rows: MiscRecord[] = [];

  for (let from = 0; ; from += fetchBatchSize) {
    const { data, error } = await admin
      .from("tasks")
      .select("id,custom_values,created_at")
      .eq("organisation_id", organisationId)
      .eq("custom_values->>workline_module", moduleKey)
      .order("created_at", { ascending: false })
      .range(from, from + fetchBatchSize - 1);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    rows.push(...((data ?? []) as MiscRecord[]));

    if ((data ?? []).length < fetchBatchSize) {
      break;
    }
  }

  return NextResponse.json({ rows: rows.map(formatRecord) });
}

function cleanRow(row: MiscRow): MiscRow {
  return columns.reduce<MiscRow>((clean, column) => {
    clean[column] = text(row[column]);
    return clean;
  }, {});
}

function toTaskValues(row: MiscRow) {
  return {
    custom_values: {
      misc_litigation_data: row,
      workline_module: moduleKey
    },
    due_at: toDateTime(row.due_date),
    title: text(row.name) || "Misc Litigation row"
  };
}

function formatRecord(record: MiscRecord) {
  return {
    id: record.id,
    ...cleanRow(record.custom_values?.misc_litigation_data ?? {})
  };
}

/** dd-mm-yyyy (register format) to an ISO timestamp, or null. */
function toDateTime(value: unknown) {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(text(value));
  if (!match) {
    return null;
  }
  const iso = `${match[3]}-${match[2]}-${match[1]}T00:00:00.000Z`;
  return Number.isNaN(new Date(iso).getTime()) ? null : iso;
}

async function writeAuditLog(
  admin: ReturnType<typeof createAdminClient>,
  organisationId: string,
  actorUserId: string,
  action: string,
  oldValue: unknown,
  newValue: unknown
) {
  await admin.from("audit_logs").insert({
    action,
    actor_user_id: actorUserId,
    entity_id: organisationId,
    entity_type: "misc_litigation_record",
    new_value: newValue,
    old_value: oldValue,
    organisation_id: organisationId
  });
}

function createAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Misc Litigation service is not configured.");
  }
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

async function getOrganisationId(admin: ReturnType<typeof createAdminClient>, user: User) {
  const { data, error } = await admin.from("users").select("organisation_id").eq("id", user.id).single();

  if (!error && data?.organisation_id) {
    return { organisationId: data.organisation_id as string };
  }

  const organisationCode = text(user.user_metadata?.organisation_id) || defaultOrganisationCode;
  const existingOrganisation = await admin
    .from("organisations")
    .select("id")
    .eq("slug", organisationCode.toLowerCase())
    .maybeSingle();

  if (existingOrganisation.error) {
    return { error: NextResponse.json({ error: existingOrganisation.error.message }, { status: 500 }) };
  }

  const organisationId = existingOrganisation.data?.id;
  if (!organisationId) {
    return { error: NextResponse.json({ error: "Could not resolve organisation." }, { status: 500 }) };
  }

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
