"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, Check, Mail, Pencil, RefreshCw, ShieldCheck, UsersRound, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getCached, setCached } from "@/lib/data-cache";
import { LoadingIndicator } from "@/components/shared/loading-indicator";

type TeamMember = {
  designation: string;
  email: string;
  id: string;
  is_admin?: boolean;
  joining_date: string;
  leaving_date: string;
  name: string;
  team: string;
  teams?: string[];
};
type AdminRoleArticle = {
  email: string;
  id: string;
  isAdmin: boolean;
  name: string;
  team: string;
};

const editorRoles = ["partner", "others"];
// Only Senior Managers and Partners can open the Admin Role tab.
const adminRoleGranters = ["senior manager", "partner"];

type SortKey = "serial" | "name" | "team" | "email" | "designation" | "joining_date" | "leaving_date";
type SortDirection = "asc" | "desc";
type EditDraft = { designation: string; joining_date: string; leaving_date: string; name: string; team: string };

const ARTICLE_ASSISTANT_TENURE_DAYS = 730;
const teamsCacheKey = "teams:members:v1";
const editableGridTemplate = "grid-cols-[0.4fr_1.1fr_0.7fr_1.3fr_1fr_0.9fr_0.9fr_0.8fr]";
const readOnlyGridTemplate = "grid-cols-[0.4fr_1.1fr_0.7fr_1.3fr_1fr_0.9fr_0.9fr]";
const roleOptions = ["Article Assistant", "Analyst", "Associate", "Senior Associate", "Manager", "Senior Manager", "Partner", "Accounts", "Others"];

export function TeamsPanel() {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [message, setMessage] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>("serial");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditDraft>({ designation: "", joining_date: "", leaving_date: "", name: "", team: "" });
  const [isCustomTeam, setIsCustomTeam] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [myRole, setMyRole] = useState("");
  const [isAdminRoleOpen, setIsAdminRoleOpen] = useState(false);

  async function loadMembers(options: { silent?: boolean } = {}) {
    if (!options.silent) {
      setIsLoading(true);
      setMessage("");
    }

    try {
      const response = await fetch("/api/teams", { cache: "no-store" });
      const result = (await response.json()) as { error?: string; me?: { role?: string }; members?: TeamMember[] };

      if (!response.ok) {
        if (!options.silent) {
          setMessage(result.error ?? "Could not load team members.");
          setMembers([]);
        }
        return;
      }

      setMyRole(String(result.me?.role ?? "").trim());
      setMembers(result.members ?? []);
      setCached(teamsCacheKey, result);
    } catch (error) {
      console.error("Team members load error:", error);
      if (!options.silent) {
        setMessage("Could not load team members.");
        setMembers([]);
      }
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    // Paint instantly from the cached list, then refresh quietly behind it -
    // the live fetch pages through every account and can take a while.
    const cached = getCached<{ me?: { role?: string }; members?: TeamMember[] }>(teamsCacheKey);

    if (cached) {
      setMyRole(String(cached.me?.role ?? "").trim());
      setMembers(cached.members ?? []);
      setIsLoading(false);
      void loadMembers({ silent: true });
      return;
    }

    void loadMembers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sortedMembers = useMemo(() => {
    const indexedMembers = members.map((member, index) => ({ member, originalIndex: index }));

    return indexedMembers.sort((left, right) => {
      const leftValue = getSortValue(left.member, left.originalIndex, sortKey);
      const rightValue = getSortValue(right.member, right.originalIndex, sortKey);
      const comparison = compareSortValues(leftValue, rightValue);

      return sortDirection === "asc" ? comparison : -comparison;
    });
  }, [members, sortDirection, sortKey]);

  const teamOptions = useMemo(() => {
    const unique = new Map<string, string>();

    for (const member of members) {
      for (const team of [member.team, ...(member.teams ?? [])]) {
        const display = String(team ?? "").trim();

        if (display) {
          unique.set(display.toLowerCase(), unique.get(display.toLowerCase()) ?? display);
        }
      }
    }

    return Array.from(unique.values()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [members]);

  function changeSort(nextKey: SortKey) {
    if (nextKey === sortKey) {
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }

    setSortKey(nextKey);
    setSortDirection("asc");
  }

  function startEdit(member: TeamMember) {
    setEditingId(member.id);
    setIsCustomTeam(false);
    setDraft({
      designation: member.designation === "-" ? "" : member.designation,
      joining_date: toDateInputValue(member.joining_date),
      leaving_date: toDateInputValue(member.leaving_date || getLeavingDate(member)),
      name: member.name,
      team: member.team
    });
    setMessage("");
  }

  function cancelEdit() {
    setEditingId(null);
    setIsSaving(false);
  }

  async function saveEdit(id: string) {
    // Apply the edit locally right away so the row updates instantly; the
    // server save runs behind it and the list is rolled back if it fails.
    const previousMembers = members;
    const trimmedTeam = draft.team.trim();

    setMembers((current) =>
      current.map((member) =>
        member.id === id
          ? {
              ...member,
              designation: draft.designation.trim() || member.designation,
              joining_date: draft.joining_date,
              leaving_date: draft.leaving_date,
              name: draft.name.trim() || member.name,
              team: trimmedTeam,
              teams: Array.from(new Set([trimmedTeam, ...(member.teams ?? [])].filter(Boolean)))
            }
          : member
      )
    );
    setEditingId(null);
    setMessage("");

    try {
      const response = await fetch("/api/teams", {
        body: JSON.stringify({
          designation: draft.designation,
          id,
          joining_date: draft.joining_date,
          leaving_date: draft.leaving_date,
          name: draft.name,
          team: draft.team
        }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string };

      if (!response.ok) {
        setMembers(previousMembers);
        setMessage(result.error ?? "Could not save this member.");
        return;
      }

      void loadMembers({ silent: true });
    } catch (error) {
      console.error("Team member save error:", error);
      setMembers(previousMembers);
      setMessage("Could not save this member.");
    } finally {
      setIsSaving(false);
    }
  }

  const canEdit = editorRoles.includes(myRole.toLowerCase());
  const canManageAdminRole = adminRoleGranters.includes(myRole.toLowerCase());
  const gridTemplate = canEdit ? editableGridTemplate : readOnlyGridTemplate;
  const tableMinWidth = canEdit ? "min-w-[1280px]" : "min-w-[1120px]";

  return (
    <section className="workline-frame mt-5 rounded-[26px] p-5 md:p-6" id="teams">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="inline-flex items-center gap-2 rounded-full bg-violet-100 px-3 py-1.5 text-xs font-black uppercase text-violet-800">
            <UsersRound className="size-3.5" />
            Teams
          </div>
          <h2 className="mt-3 text-2xl font-black text-slate-950">Team Members</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManageAdminRole ? (
            <button
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-navy-200 bg-white px-4 text-xs font-black uppercase text-navy-700 transition hover:bg-navy-50 disabled:opacity-50"
              disabled={isLoading}
              onClick={() => setIsAdminRoleOpen(true)}
              type="button"
            >
              <ShieldCheck className="size-4" />
              Admin Role
            </button>
          ) : null}
          <button
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white transition hover:bg-navy-800 disabled:bg-slate-500"
            disabled={isLoading}
            onClick={() => void loadMembers()}
            type="button"
          >
            <RefreshCw className={`size-4 ${isLoading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {message ? <p className="mt-3 text-sm font-bold text-red-600">{message}</p> : null}

      <div className="mt-5 overflow-hidden rounded-2xl border border-slate-950/10 bg-white shadow-sm ring-1 ring-white/70">
        <div className="overflow-x-auto">
          <div className={`grid ${tableMinWidth} ${gridTemplate} gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3 text-xs font-black uppercase text-slate-500`}>
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="S.No" onSort={changeSort} sortKey="serial" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Name" onSort={changeSort} sortKey="name" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Team No" onSort={changeSort} sortKey="team" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Email ID" onSort={changeSort} sortKey="email" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Designation" onSort={changeSort} sortKey="designation" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Joining Date" onSort={changeSort} sortKey="joining_date" />
            <SortableHeader activeKey={sortKey} direction={sortDirection} label="Leaving Date" onSort={changeSort} sortKey="leaving_date" />
            {canEdit ? <span>Actions</span> : null}
          </div>

          {isLoading ? <p className="px-4 py-5 text-sm font-bold text-slate-500"><LoadingIndicator label="Loading team members..." /></p> : null}
          {!isLoading && members.length === 0 && !message ? <p className="px-4 py-5 text-sm font-bold text-slate-500">No team members found.</p> : null}

          {!isLoading && sortedMembers.map(({ member, originalIndex }) => {
            const isEditing = editingId === member.id;

            return (
              <div
                className={`grid ${tableMinWidth} ${gridTemplate} items-center gap-3 border-b border-slate-100 px-4 py-3 text-sm last:border-b-0 ${isEditing ? "bg-navy-50/40" : ""}`}
                key={member.id}
              >
                <p className="font-bold text-slate-600">{originalIndex + 1}</p>

                <div className="min-w-0">
                  {isEditing ? (
                    <input className={editInputClass} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} value={draft.name} />
                  ) : (
                    <p className="truncate font-black text-slate-950">{member.name}</p>
                  )}
                </div>

                <div className="min-w-0">
                  {isEditing ? (
                    <div className="space-y-1">
                      <select
                        className={editInputClass}
                        onChange={(event) => {
                          if (event.target.value === "__custom__") {
                            setIsCustomTeam(true);
                            setDraft((current) => ({ ...current, team: "" }));
                          } else {
                            setIsCustomTeam(false);
                            setDraft((current) => ({ ...current, team: event.target.value }));
                          }
                        }}
                        value={isCustomTeam ? "__custom__" : draft.team}
                      >
                        <option value="">Select team</option>
                        {teamOptions.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                        {draft.team && !isCustomTeam && !teamOptions.includes(draft.team) ? (
                          <option value={draft.team}>{draft.team}</option>
                        ) : null}
                        <option value="__custom__">New team...</option>
                      </select>
                      {isCustomTeam ? (
                        <input className={editInputClass} onChange={(event) => setDraft((current) => ({ ...current, team: event.target.value }))} placeholder="New team name" value={draft.team} />
                      ) : null}
                    </div>
                  ) : (
                    <p className="font-bold text-slate-600">{formatMemberTeams(member)}</p>
                  )}
                </div>

                <div className="flex min-w-0 items-center gap-2 font-semibold text-slate-700">
                  <Mail className="size-4 shrink-0 text-slate-400" />
                  <span className="truncate">{member.email}</span>
                </div>

                <div className="min-w-0">
                  {isEditing ? (
                    <select className={editInputClass} onChange={(event) => setDraft((current) => ({ ...current, designation: event.target.value }))} value={draft.designation}>
                      <option value="">Select role</option>
                      {roleOptions.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                      {draft.designation && !roleOptions.includes(draft.designation) ? (
                        <option value={draft.designation}>{draft.designation}</option>
                      ) : null}
                    </select>
                  ) : (
                    <p className="flex min-w-0 items-center gap-1.5 font-bold text-slate-700">
                      <span className="truncate">{member.designation}</span>
                      {member.is_admin ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-navy-100 px-2 py-0.5 text-[10px] font-black uppercase text-navy-800">
                          <ShieldCheck className="size-3" />
                          Admin
                        </span>
                      ) : null}
                    </p>
                  )}
                </div>

                <div className="min-w-0">
                  {isEditing ? (
                    <input className={editInputClass} onChange={(event) => setDraft((current) => ({ ...current, joining_date: event.target.value }))} type="date" value={draft.joining_date} />
                  ) : (
                    <p className="truncate font-bold text-slate-600">{formatDate(member.joining_date)}</p>
                  )}
                </div>

                {isEditing ? (
                  <input className={editInputClass} onChange={(event) => setDraft((current) => ({ ...current, leaving_date: event.target.value }))} type="date" value={draft.leaving_date} />
                ) : (
                  <p className="truncate font-bold text-slate-600">{formatDate(member.leaving_date || getLeavingDate(member))}</p>
                )}

                {canEdit ? (
                  <div className="flex items-center gap-1.5">
                    {isEditing ? (
                      <>
                        <button
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
                          disabled={isSaving}
                          onClick={() => void saveEdit(member.id)}
                          title="Save"
                          type="button"
                        >
                          <Check className="size-4" />
                        </button>
                        <button
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
                          disabled={isSaving}
                          onClick={cancelEdit}
                          title="Cancel"
                          type="button"
                        >
                          <X className="size-4" />
                        </button>
                      </>
                    ) : (
                      <button
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-black uppercase text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                        disabled={Boolean(editingId)}
                        onClick={() => startEdit(member)}
                        type="button"
                      >
                        <Pencil className="size-3.5" />
                        Edit
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {isAdminRoleOpen ? (
        <AdminRolePanel
          onClose={() => setIsAdminRoleOpen(false)}
          onSaved={() => {
            setIsAdminRoleOpen(false);
            void loadMembers();
          }}
        />
      ) : null}
    </section>
  );
}

function AdminRolePanel({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [articles, setArticles] = useState<AdminRoleArticle[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [message, setMessage] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const response = await fetch("/api/teams/admin-role", { cache: "no-store" });
        const result = (await response.json().catch(() => ({}))) as { articles?: AdminRoleArticle[]; error?: string };

        if (cancelled) {
          return;
        }
        if (!response.ok) {
          setMessage(result.error ?? "Could not load Article Assistants.");
          return;
        }

        const list = result.articles ?? [];
        setArticles(list);
        setSelectedIds(new Set(list.filter((article) => article.isAdmin).map((article) => article.id)));
      } catch {
        if (!cancelled) {
          setMessage("Could not load Article Assistants.");
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  function toggle(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  async function save() {
    setIsSaving(true);
    setMessage("");

    try {
      const response = await fetch("/api/teams/admin-role", {
        body: JSON.stringify({ adminIds: Array.from(selectedIds) }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; granted?: number; revoked?: number };

      if (!response.ok) {
        setMessage(result.error ?? "Could not save Admin roles.");
        return;
      }

      onSaved();
    } catch {
      setMessage("Could not save Admin roles.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-navy-700/50 px-4 py-6">
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <p className="inline-flex items-center gap-2 text-xs font-black uppercase tracking-wide text-navy-700">
              <ShieldCheck className="size-4" />
              Admin Role
            </p>
            <h3 className="mt-1 text-xl font-black text-slate-950">Grant editing rights</h3>
            <p className="mt-1 text-xs font-bold leading-relaxed text-slate-500">
              Ticked Article Assistants get the same editing rights as a Manager on TaskLine, GSTAT, and Client Records. Billing stays restricted. Unticking removes the Admin role.
            </p>
          </div>
          <button
            aria-label="Close Admin Role"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition hover:bg-slate-50"
            onClick={onClose}
            type="button"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {message ? <p className="mb-3 text-sm font-bold text-red-600">{message}</p> : null}
          {isLoading ? <p className="py-6 text-center text-sm font-bold text-slate-500">Loading Article Assistants...</p> : null}
          {!isLoading && !articles.length && !message ? (
            <p className="py-6 text-center text-sm font-bold text-slate-500">No Article Assistants found in your organisation.</p>
          ) : null}
          <div className="space-y-2">
            {articles.map((article) => (
              <label
                className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 px-3 py-2.5 transition hover:bg-slate-50"
                key={article.id}
              >
                <input
                  checked={selectedIds.has(article.id)}
                  className="size-4 accent-navy-700"
                  onChange={() => toggle(article.id)}
                  type="checkbox"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-black text-slate-950">{article.name}</span>
                  <span className="block truncate text-xs font-bold text-slate-500">
                    {[article.team || null, article.email || null].filter(Boolean).join(" · ")}
                  </span>
                </span>
                {article.isAdmin ? (
                  <span className="shrink-0 rounded-full bg-navy-100 px-2 py-0.5 text-[10px] font-black uppercase text-navy-800">Admin</span>
                ) : null}
              </label>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button
            className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-4 text-xs font-black uppercase text-slate-700 transition hover:bg-slate-50"
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-navy-700 px-4 text-xs font-black uppercase text-white transition hover:bg-navy-800 disabled:opacity-50"
            disabled={isLoading || isSaving}
            onClick={() => void save()}
            type="button"
          >
            <Check className="size-4" />
            {isSaving ? "Saving..." : "Save Admin Roles"}
          </button>
        </div>
      </div>
    </div>
  );
}

const editInputClass =
  "h-9 w-full min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm font-bold text-slate-800 outline-none transition focus:border-navy-400";

function SortableHeader({ activeKey, direction, label, onSort, sortKey }: { activeKey: SortKey; direction: SortDirection; label: string; onSort: (key: SortKey) => void; sortKey: SortKey }) {
  const Icon = activeKey !== sortKey ? ArrowUpDown : direction === "asc" ? ArrowUp : ArrowDown;

  return (
    <button
      aria-label={`Sort by ${label}`}
      aria-pressed={activeKey === sortKey}
      className="flex items-center gap-1 text-left transition hover:text-slate-900"
      onClick={() => onSort(sortKey)}
      type="button"
    >
      <span>{label}</span>
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function getLeavingDate(member: { designation: string; joining_date: string }) {
  if (member.designation.trim().toLowerCase() !== "article assistant" || !member.joining_date) return "";
  const joiningDate = new Date(member.joining_date);
  if (Number.isNaN(joiningDate.getTime())) return "";
  const leavingDate = new Date(joiningDate);
  leavingDate.setUTCDate(leavingDate.getUTCDate() + ARTICLE_ASSISTANT_TENURE_DAYS);
  return leavingDate.toISOString();
}

function getSortValue(member: TeamMember, originalIndex: number, key: SortKey) {
  if (key === "serial") return originalIndex;
  if (key === "joining_date") return toTimestamp(member.joining_date);
  if (key === "leaving_date") return toTimestamp(getLeavingDate(member));
  if (key === "team") return formatMemberTeams(member).trim().toLocaleLowerCase();
  return member[key].trim().toLocaleLowerCase();
}

function formatMemberTeams(member: Pick<TeamMember, "team" | "teams">) {
  const teams = Array.from(new Set([...(member.teams ?? []), member.team].map((team) => team.trim()).filter(Boolean)));
  return teams.join(", ") || "-";
}

function compareSortValues(left: number | string, right: number | string) {
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: "base" });
}

function toTimestamp(value: string) {
  if (!value) return Number.POSITIVE_INFINITY;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? Number.POSITIVE_INFINITY : timestamp;
}

function toDateInputValue(value: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function formatDate(value: string) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
