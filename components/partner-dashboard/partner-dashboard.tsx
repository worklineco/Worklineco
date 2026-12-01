"use client";

import { getCurrentUser } from "@/lib/supabase/session";
import { CalendarDays, MessagesSquare, NotebookPen, Pencil, Plus, RefreshCw, Send, Target, Trash2, X } from "lucide-react";
import { MonthCalendar, type CalendarEvent } from "@/components/home/month-calendar";
import { TaskNotificationBell } from "@/components/home/task-notification-bell";
import { clearPersistentDataCache, getCached, setCached } from "@/lib/data-cache";
import { PendencyReport } from "@/components/partner-dashboard/pendency-report";
import { TaskAgingReport } from "@/components/partner-dashboard/task-aging-report";
import { useEffect, useRef, useState } from "react";

type NoteTask = { color: string; discuss?: boolean; done: boolean; id: string; targetDate: string; text: string };
type NoteFile = { date?: string; id: string; tasks: NoteTask[]; title: string; updatedAt: string };
type DashboardState = { calendarNotes: Record<string, string[]>; notes: NoteFile[] };
type Thread = { count: number; entity: string; last_at: string; last_body: string; messages: ChatMessage[]; task: string; task_code: string; team: string };
type TeamScratchpad = { designation: string; email: string; name: string; notes: NoteFile[]; updatedAt: string; userId: string };
type ChatMessage = { author_name?: string; body: string; created_at: string; id: string };

const storageKey = "workline-partner-dashboard";
const chatReadsKey = "wl_dashboard_chat_reads";
const chatHiddenKey = "wl_dashboard_chat_hidden";
const noteLineColorFills: Record<string, string> = {
  "": "transparent",
  red: "#fee2e2",
  amber: "#fef3c7",
  green: "#dcfce7",
  blue: "#dbeafe",
  purple: "#ede9fe"
};
const noteLineColorSwatches: { key: string; label: string; ring: string }[] = [
  { key: "red", label: "Red", ring: "#ef4444" },
  { key: "amber", label: "Amber", ring: "#f59e0b" },
  { key: "green", label: "Green", ring: "#22c55e" },
  { key: "blue", label: "Blue", ring: "#3b82f6" },
  { key: "purple", label: "Purple", ring: "#8b5cf6" }
];
const defaultState: DashboardState = {
  calendarNotes: {},
  notes: [
    {
      id: "note-1",
      tasks: [{ color: "", done: false, id: "task-1", targetDate: "", text: "" }],
      title: "Daily Scratchpad",
      updatedAt: new Date().toISOString()
    }
  ]
};

/** Shape of notes saved before the scratchpad became a task list. */
type LegacyNoteFields = { content?: unknown; lineColors?: unknown; lineStruck?: unknown; targetDate?: unknown };

/**
 * Read a note's tasks, converting notes saved in the old free-text format:
 * each line becomes a task, carrying over the colour and strike it had.
 */
function restoreNoteTasks(note: Partial<NoteFile> & LegacyNoteFields, noteIndex: number): NoteTask[] {
  if (Array.isArray(note.tasks)) {
    const tasks = note.tasks.flatMap((task, index) => {
      if (!task || typeof task !== "object") {
        return [];
      }
      const item = task as Partial<NoteTask>;
      return [{
        color: typeof item.color === "string" && item.color in noteLineColorFills ? item.color : "",
        discuss: item.discuss === true,
        done: item.done === true,
        id: typeof item.id === "string" && item.id ? item.id : `task-${noteIndex + 1}-${index + 1}`,
        targetDate: typeof item.targetDate === "string" ? item.targetDate : "",
        text: typeof item.text === "string" ? item.text : ""
      }];
    });
    return tasks.length ? tasks : [blankNoteTask()];
  }

  if (typeof note.content !== "string") {
    return [blankNoteTask()];
  }

  const colors = Array.isArray(note.lineColors) ? note.lineColors : [];
  const struck = Array.isArray(note.lineStruck) ? note.lineStruck : [];
  const tasks = note.content
    .split("\n")
    .map((line, index) => ({
      color: typeof colors[index] === "string" && (colors[index] as string) in noteLineColorFills ? (colors[index] as string) : "",
      done: struck[index] === true,
      id: `task-${noteIndex + 1}-${index + 1}`,
      // Drop the old "1. " numbering; rows are numbered by position now.
      targetDate: typeof note.targetDate === "string" ? note.targetDate : "",
      text: line.replace(/^\s*\d+\.\s?/, "").trim()
    }))
    .filter((task) => task.text);

  return tasks.length ? tasks : [blankNoteTask()];
}

function blankNoteTask(): NoteTask {
  return { color: "", done: false, id: makeTaskId(), targetDate: "", text: "" };
}

function makeTaskId() {
  return typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `task-${Math.random().toString(36).slice(2)}`;
}

function restoreDashboardState(saved: string): DashboardState | null {
  try {
    const parsed = JSON.parse(saved) as Partial<DashboardState> | null;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    const calendarNotes =
      parsed.calendarNotes && typeof parsed.calendarNotes === "object" && !Array.isArray(parsed.calendarNotes)
        ? Object.fromEntries(
            Object.entries(parsed.calendarNotes)
              .filter(([, notes]) => Array.isArray(notes))
              .map(([dateKey, notes]) => [dateKey, notes.filter((note): note is string => typeof note === "string")])
          )
        : {};

    const notes = Array.isArray(parsed.notes)
      ? parsed.notes.flatMap((note, index) => {
          if (!note || typeof note !== "object") {
            return [];
          }
          const item = note as Partial<NoteFile> & LegacyNoteFields;
          return [{
            ...(typeof item.date === "string" ? { date: item.date } : {}),
            id: typeof item.id === "string" && item.id ? item.id : `saved-note-${index + 1}`,
            tasks: restoreNoteTasks(item, index),
            title: typeof item.title === "string" && item.title.trim() ? item.title : `Note ${index + 1}`,
            updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString()
          }];
        })
      : [];

    return {
      calendarNotes,
      notes: notes.length ? notes : defaultState.notes
    };
  } catch {
    return null;
  }
}

export function PartnerDashboard() {
  const [profileName, setProfileName] = useState("Partner");
  const [profileEmail, setProfileEmail] = useState("");
  const [isPartner, setIsPartner] = useState(false);
  const [state, setState] = useState<DashboardState>(defaultState);
  const [activeNoteId, setActiveNoteId] = useState(defaultState.notes[0]?.id ?? "");
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [chats, setChats] = useState<Thread[]>([]);
  const [chatReads, setChatReads] = useState<Record<string, number>>({});
  const [chatHidden, setChatHidden] = useState<Record<string, number>>({});
  const [openChat, setOpenChat] = useState<{ code: string; count: number; entity: string; label: string; loading: boolean; messages: ChatMessage[]; task: string; team: string } | null>(null);
  const [chatDraft, setChatDraft] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [teamEmails, setTeamEmails] = useState<{ email: string; name: string }[]>([]);
  const [noteStorageWarning, setNoteStorageWarning] = useState("");
  const skipInitialDashboardSaveRef = useRef(true);
  const [focusTaskId, setFocusTaskId] = useState("");
  // Scratchpads sync to the server, so partners see the team's pads as
  // read-only tabs here and a user's own pad follows them across devices.
  const [teamPads, setTeamPads] = useState<TeamScratchpad[]>([]);
  const [activePadUserId, setActivePadUserId] = useState("");
  const [isRefreshingPads, setIsRefreshingPads] = useState(false);
  const scratchpadSyncTimerRef = useRef<number | null>(null);
  const scratchpadReadyRef = useRef(false);
  const stateRef = useRef(state);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const saved = window.localStorage.getItem(storageKey);
    if (saved) {
      const restored = restoreDashboardState(saved);
      if (restored) {
        setState(restored);
        setActiveNoteId(restored.notes[0]?.id ?? defaultState.notes[0]?.id ?? "");
      } else {
        setNoteStorageWarning("Saved Quick Notes could not be read. You can continue with a new note.");
      }
    }

    try {
      const savedReads = window.localStorage.getItem(chatReadsKey);
      if (savedReads) setChatReads(JSON.parse(savedReads) as Record<string, number>);
      const savedHidden = window.localStorage.getItem(chatHiddenKey);
      if (savedHidden) setChatHidden(JSON.parse(savedHidden) as Record<string, number>);
    } catch {
      // ignore corrupted local state
    }

    const cachedEvents = getCached<CalendarEvent[]>("dashboard_calendar");
    if (cachedEvents) {
      setEvents(cachedEvents);
    }
    fetch("/api/taskline?view=calendar", { credentials: "include" })
      .then((response) => (response.ok ? response.json() : { events: [] }))
      .then((data) => {
        const next = Array.isArray(data?.events) ? (data.events as CalendarEvent[]) : [];
        setEvents(next);
        setCached("dashboard_calendar", next);
      })
      .catch(() => undefined);

    getCurrentUser().then((user) => {
      const metadata = user?.user_metadata ?? {};
      setProfileName(String(metadata.full_name ?? metadata.name ?? user?.email ?? "Partner").trim() || "Partner");
      setProfileEmail(user?.email ?? "");
    });

    // Designation comes from trusted role metadata, so the pendency report is
    // only rendered for partners. The API enforces the same check server-side.
    void fetch("/api/me", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((profile: { role?: string } | null) => {
        setIsPartner(String(profile?.role ?? "").toLowerCase().includes("partner"));
      })
      .catch(() => undefined);

    void loadChats();

    // Pull the server copy of the scratchpad; the newer side wins, so the
    // same notes follow the user across browsers and devices.
    void fetch("/api/scratchpad", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((server: { notes?: unknown[]; updatedAt?: string } | null) => {
        if (server && Array.isArray(server.notes) && server.notes.length) {
          setState((current) => {
            const localNewest = current.notes.reduce(
              (max, note) => (String(note.updatedAt ?? "") > max ? String(note.updatedAt ?? "") : max),
              ""
            );
            if (String(server.updatedAt ?? "") > localNewest) {
              const restored = restoreDashboardState(
                JSON.stringify({ calendarNotes: current.calendarNotes, notes: server.notes })
              );
              if (restored) {
                setActiveNoteId(restored.notes[0]?.id ?? "");
                return restored;
              }
            }
            return current;
          });
        }
        scratchpadReadyRef.current = true;

        // First visit after the sync feature: nothing on the server yet, so
        // upload the locally saved pad as-is - opening the dashboard is
        // enough for a member's pad to appear in the partners' team tabs.
        if (!server || !Array.isArray(server.notes) || !server.notes.length) {
          window.setTimeout(() => {
            void fetch("/api/scratchpad", {
              body: JSON.stringify({ notes: stateRef.current.notes }),
              headers: { "Content-Type": "application/json" },
              method: "POST"
            }).catch(() => undefined);
          }, 800);
        }
      })
      .catch(() => {
        scratchpadReadyRef.current = true;
      });

    // Team scratchpad tabs (the server only answers this for allowed users).
    void loadTeamPads();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (skipInitialDashboardSaveRef.current) {
      skipInitialDashboardSaveRef.current = false;
      return;
    }

    const serialized = JSON.stringify(state);
    try {
      window.localStorage.setItem(storageKey, serialized);
      setNoteStorageWarning("");
    } catch {
      clearPersistentDataCache();
      try {
        window.localStorage.setItem(storageKey, serialized);
        setNoteStorageWarning("");
      } catch {
        setNoteStorageWarning("Quick Notes could not be saved because browser storage is unavailable or full.");
      }
    }

    // Mirror the scratchpad to the server (debounced) so the team tabs and
    // the user's other devices stay current.
    if (scratchpadSyncTimerRef.current) {
      window.clearTimeout(scratchpadSyncTimerRef.current);
    }
    scratchpadSyncTimerRef.current = window.setTimeout(() => {
      if (!scratchpadReadyRef.current) {
        return;
      }
      void fetch("/api/scratchpad", {
        body: JSON.stringify({ notes: state.notes }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      }).catch(() => undefined);
    }, 1500);
  }, [state]);

  useEffect(() => {
    window.localStorage.setItem(chatReadsKey, JSON.stringify(chatReads));
  }, [chatReads]);

  useEffect(() => {
    window.localStorage.setItem(chatHiddenKey, JSON.stringify(chatHidden));
  }, [chatHidden]);

  const activeNote = state.notes.find((note) => note.id === activeNoteId) ?? state.notes[0];
  // Tabs show manager and associate scratchpads; the viewer's own pad stays
  // the first tab and the only editable one.
  const visiblePads = teamPads.filter(
    (pad) =>
      /manager|associate|analyst/i.test(pad.designation) &&
      pad.email.trim().toLowerCase() !== profileEmail.trim().toLowerCase()
  );
  const activePad = visiblePads.find((pad) => pad.userId === activePadUserId) ?? null;

  // Re-pulls the team scratchpad tabs without reloading the page.
  async function loadTeamPads() {
    setIsRefreshingPads(true);
    try {
      const response = await fetch("/api/scratchpad?team=1", { cache: "no-store" });
      const data = (await response.json().catch(() => null)) as { members?: TeamScratchpad[] } | null;
      if (response.ok && Array.isArray(data?.members)) {
        setTeamPads(data.members);
      }
    } catch {
      // keep the current tabs when a refresh fails
    } finally {
      setIsRefreshingPads(false);
    }
  }

  function addCalendarNote(dateKey: string, textValue: string) {
    setState((current) => ({
      ...current,
      calendarNotes: { ...current.calendarNotes, [dateKey]: [...(current.calendarNotes[dateKey] ?? []), textValue] }
    }));
  }

  function deleteCalendarNote(dateKey: string, index: number) {
    setState((current) => {
      const remaining = (current.calendarNotes[dateKey] ?? []).filter((_, i) => i !== index);
      const nextNotes = { ...current.calendarNotes };
      if (remaining.length) {
        nextNotes[dateKey] = remaining;
      } else {
        delete nextNotes[dateKey];
      }
      return { ...current, calendarNotes: nextNotes };
    });
  }

  function editCalendarNote(dateKey: string, index: number, textValue: string) {
    setState((current) => ({
      ...current,
      calendarNotes: {
        ...current.calendarNotes,
        [dateKey]: (current.calendarNotes[dateKey] ?? []).map((note, i) => (i === index ? textValue : note))
      }
    }));
  }

  function createNote() {
    const note: NoteFile = { id: makeTaskId(), tasks: [blankNoteTask()], title: `Note ${state.notes.length + 1}`, updatedAt: new Date().toISOString() };
    setState((current) => ({ ...current, notes: [note, ...current.notes] }));
    setActiveNoteId(note.id);
  }

  function renameNote(note: NoteFile) {
    const title = window.prompt("Rename note", note.title)?.trim();
    if (!title) {
      return;
    }
    setState((current) => ({
      ...current,
      notes: current.notes.map((item) => (item.id === note.id ? { ...item, title, updatedAt: new Date().toISOString() } : item))
    }));
  }

  function deleteNote(id: string) {
    setState((current) => {
      const notes = current.notes.filter((note) => note.id !== id);
      return {
        ...current,
        notes: notes.length
          ? notes
          : [{ id: makeTaskId(), tasks: [blankNoteTask()], title: "Note 1", updatedAt: new Date().toISOString() }]
      };
    });
    setActiveNoteId((current) => {
      const remaining = state.notes.filter((note) => note.id !== id);
      return current === id ? remaining[0]?.id ?? "" : current;
    });
  }

  function updateActiveNoteTasks(mutate: (tasks: NoteTask[]) => NoteTask[]) {
    if (!activeNote) {
      return;
    }
    setState((current) => ({
      ...current,
      notes: current.notes.map((note) =>
        note.id === activeNote.id ? { ...note, tasks: mutate(note.tasks), updatedAt: new Date().toISOString() } : note
      )
    }));
  }

  function updateActiveNoteDate(date: string) {
    if (!activeNote) {
      return;
    }
    setState((current) => ({
      ...current,
      notes: current.notes.map((note) => (note.id === activeNote.id ? { ...note, date, updatedAt: new Date().toISOString() } : note))
    }));
  }

  /** Add a task, optionally right below an existing one. */
  function addNoteTask(afterId?: string) {
    const task = blankNoteTask();
    updateActiveNoteTasks((tasks) => {
      const at = afterId ? tasks.findIndex((item) => item.id === afterId) : -1;
      if (at < 0) {
        return [...tasks, task];
      }
      return [...tasks.slice(0, at + 1), task, ...tasks.slice(at + 1)];
    });
    setFocusTaskId(task.id);
  }

  function updateNoteTask(id: string, patch: Partial<NoteTask>) {
    updateActiveNoteTasks((tasks) => tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)));
  }

  function deleteNoteTask(id: string) {
    updateActiveNoteTasks((tasks) => {
      const remaining = tasks.filter((task) => task.id !== id);
      return remaining.length ? remaining : [blankNoteTask()];
    });
  }

  function clearDoneNoteTasks() {
    updateActiveNoteTasks((tasks) => {
      const remaining = tasks.filter((task) => !task.done);
      return remaining.length ? remaining : [blankNoteTask()];
    });
  }

  async function loadTeamEmails() {
    if (teamEmails.length) {
      return;
    }
    try {
      const response = await fetch("/api/teams", { cache: "no-store" });
      const result = await response.json();
      const members = Array.isArray(result?.members) ? (result.members as { email?: string; name?: string }[]) : [];
      setTeamEmails(
        members
          .map((member) => ({ email: String(member.email ?? "").trim(), name: String(member.name ?? "").trim() }))
          .filter((member) => member.email && member.email !== "-")
      );
    } catch {
      // ignore
    }
  }

  function pickChatEmail(email: string) {
    setChatDraft((current) => current.replace(/@([\w.+-]*)$/, `@${email} `));
  }

  async function loadChats() {
    try {
      const response = await fetch("/api/task-messages?view=threads", { cache: "no-store" });
      const result = await response.json();
      setChats(Array.isArray(result?.threads) ? (result.threads as Thread[]) : []);
    } catch {
      // ignore
    }
  }

  function chatLabel(thread: Thread) {
    return [thread.task_code, thread.entity, thread.task].filter(Boolean).join(" · ") || thread.task_code;
  }

  function unreadCount(thread: Thread) {
    return Math.max(0, thread.count - (chatReads[thread.task_code] ?? 0));
  }

  function openChatThread(thread: Thread) {
    void loadTeamEmails();
    setOpenChat({
      code: thread.task_code,
      count: thread.count,
      entity: thread.entity,
      label: chatLabel(thread),
      loading: false,
      messages: Array.isArray(thread.messages) ? thread.messages : [],
      task: thread.task,
      team: thread.team
    });
    setChatDraft("");
    setChatReads((current) => ({ ...current, [thread.task_code]: thread.count }));
  }

  async function sendChatMessage() {
    if (!openChat || !chatDraft.trim()) {
      return;
    }
    const bodyText = chatDraft.trim();
    const target = openChat;
    const optimistic = { author_name: "You", body: bodyText, created_at: new Date().toISOString(), id: `temp-${Date.now()}` };
    setOpenChat((current) => (current ? { ...current, count: current.count + 1, messages: [...current.messages, optimistic] } : current));
    setChatDraft("");
    setChatSending(true);
    setChatReads((current) => ({ ...current, [target.code]: (current[target.code] ?? 0) + 1 }));
    try {
      await fetch("/api/task-messages", {
        body: JSON.stringify({ body: bodyText, code: target.code, entity: target.entity, task: target.task, team: target.team }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      void loadChats();
    } catch {
      // optimistic message stays
    } finally {
      setChatSending(false);
    }
  }

  function hideChat(thread: Thread) {
    setChatHidden((current) => ({ ...current, [thread.task_code]: thread.count }));
  }

  const mentionMatch = chatDraft.match(/@([\w.+-]*)$/);
  const mentionQuery = mentionMatch ? mentionMatch[1].toLowerCase() : null;
  const emailSuggestions = mentionQuery !== null
    ? teamEmails.filter((member) => member.email.toLowerCase().includes(mentionQuery) || member.name.toLowerCase().includes(mentionQuery)).slice(0, 6)
    : [];

  const visibleChats = chats.filter((thread) => {
    const hiddenAt = chatHidden[thread.task_code];
    return hiddenAt === undefined || thread.count > hiddenAt;
  });
  const totalUnread = visibleChats.reduce((sum, thread) => sum + unreadCount(thread), 0);

  return (
    <div className="mt-4 grid gap-4">
      <section className="flex items-start justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="min-w-0">
          <h2 className="text-2xl font-black text-slate-950">{profileName}&rsquo;s Dashboard</h2>
          <p className="mt-1 truncate text-sm font-semibold text-slate-500">{profileEmail}</p>
        </div>
        <TaskNotificationBell />
      </section>

      {isPartner ? <PendencyReport /> : null}

      {isPartner ? <TaskAgingReport /> : null}

      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center gap-2">
          <MessagesSquare className="size-5 text-navy-700" />
          <h3 className="text-base font-black text-slate-950">Task chats</h3>
          {totalUnread > 0 ? <span className="rounded-full bg-emerald-500 px-2 py-0.5 text-[10px] font-black text-white">{totalUnread}</span> : null}
        </div>
        <div className="mt-3 divide-y divide-slate-100">
          {visibleChats.length ? (
            visibleChats.map((thread) => {
              const unread = unreadCount(thread);
              return (
                <div className="flex items-center gap-3 py-2.5" key={thread.task_code}>
                  <button className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => openChatThread(thread)} type="button">
                    <span className={`flex size-10 shrink-0 items-center justify-center rounded-full ${unread > 0 ? "bg-emerald-100 text-emerald-700" : "bg-navy-100 text-navy-700"}`}>
                      <MessagesSquare className="size-5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-sm ${unread > 0 ? "font-black text-slate-950" : "font-bold text-slate-800"}`}>{chatLabel(thread)}</span>
                      <span className="block truncate text-xs font-semibold text-slate-500">{thread.last_body}</span>
                    </span>
                  </button>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span className="text-[10px] font-bold text-slate-400">{formatChatTime(thread.last_at)}</span>
                    {unread > 0 ? (
                      <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-emerald-500 px-1.5 text-[11px] font-black text-white">{unread}</span>
                    ) : null}
                  </div>
                  <button className="shrink-0 rounded-md p-1.5 text-slate-400 transition hover:bg-slate-50 hover:text-rose-600" onClick={() => hideChat(thread)} title="Delete chat (hides it from your list until a new message arrives)" type="button">
                    <Trash2 className="size-4" />
                  </button>
                </div>
              );
            })
          ) : (
            <p className="py-4 text-sm font-semibold text-slate-400">No task chats yet. Start one from Task Hub or by @mentioning a teammate.</p>
          )}
        </div>
      </section>

      {openChat ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/50 px-4 py-6" onClick={() => setOpenChat(null)}>
          <div className="wl-pop-in flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div className="min-w-0">
                <p className="text-xs font-black uppercase tracking-[0.14em] text-navy-700">Task chat</p>
                <h3 className="mt-0.5 truncate text-base font-black text-slate-950">{openChat.label}</h3>
              </div>
              <button className="inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50" onClick={() => setOpenChat(null)} type="button">
                <X className="size-4" />
              </button>
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto px-5 py-4">
              {openChat.loading ? (
                <p className="text-sm font-bold text-slate-500">Loading…</p>
              ) : openChat.messages.length ? (
                openChat.messages.map((message) => (
                  <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2" key={message.id}>
                    <p className="text-xs font-black text-navy-700">{message.author_name || "User"}</p>
                    <p className="mt-1 text-sm font-semibold leading-5 text-slate-700">{message.body}</p>
                  </div>
                ))
              ) : (
                <p className="text-sm font-semibold text-slate-400">No messages in this task yet.</p>
              )}
            </div>
            <div className="relative border-t border-slate-200 px-4 py-3">
              {emailSuggestions.length ? (
                <div className="absolute bottom-full left-4 right-4 mb-1 max-h-48 overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-xl">
                  {emailSuggestions.map((member) => (
                    <button
                      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition hover:bg-slate-50"
                      key={member.email}
                      onClick={() => pickChatEmail(member.email)}
                      type="button"
                    >
                      <span className="truncate text-sm font-black text-slate-800">{member.name || member.email}</span>
                      <span className="shrink-0 text-xs font-semibold text-slate-500">{member.email}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="flex gap-2">
                <input
                  className="h-10 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-3 text-sm font-semibold outline-none focus:border-navy-400"
                  onChange={(event) => setChatDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      if (emailSuggestions.length) {
                        event.preventDefault();
                        pickChatEmail(emailSuggestions[0].email);
                        return;
                      }
                      void sendChatMessage();
                    }
                  }}
                  placeholder="Write a message… (type @ to tag a teammate)"
                  value={chatDraft}
                />
                <button
                  className="inline-flex size-10 items-center justify-center rounded-md bg-navy-700 text-white transition hover:bg-navy-800 disabled:opacity-50"
                  disabled={chatSending || !chatDraft.trim()}
                  onClick={() => void sendChatMessage()}
                  type="button"
                >
                  <Send className="size-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center gap-2">
          <NotebookPen className="size-5 text-navy-700" />
          <h3 className="text-base font-black text-slate-950">Quick notes / scratchpad</h3>
          <button
            aria-label="Refresh scratchpads"
            className="ml-auto flex size-8 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition hover:bg-slate-50 hover:text-navy-700 disabled:opacity-50"
            disabled={isRefreshingPads}
            onClick={() => void loadTeamPads()}
            title="Refresh the scratchpad tabs"
            type="button"
          >
            <RefreshCw className={`size-4 ${isRefreshingPads ? "animate-spin" : ""}`} />
          </button>
        </div>
        {visiblePads.length ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              className={`rounded-xl px-3 py-1.5 text-xs font-black transition ${
                activePad ? "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50" : "bg-navy-700 text-white"
              }`}
              onClick={() => setActivePadUserId("")}
              type="button"
            >
              My scratchpad
            </button>
            {visiblePads.map((pad) => (
              <button
                className={`rounded-xl px-3 py-1.5 text-xs font-black transition ${
                  activePad?.userId === pad.userId
                    ? "bg-navy-700 text-white"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
                key={pad.userId}
                onClick={() => setActivePadUserId(pad.userId)}
                title={pad.designation || "Team member"}
                type="button"
              >
                {pad.name}
              </button>
            ))}
          </div>
        ) : null}
        {activePad ? (
          <div className="mt-4 space-y-3">
            <p className="text-xs font-bold text-slate-400">
              {activePad.name}&apos;s scratchpad{activePad.designation ? ` · ${activePad.designation}` : ""} — read-only
            </p>
            {activePad.notes.length ? (
              activePad.notes.map((note, noteIndex) => (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3" key={note.id ?? `pad-note-${noteIndex}`}>
                  <p className="text-sm font-black text-slate-800">
                    {note.title || `Note ${noteIndex + 1}`}
                    {note.date ? <span className="ml-2 text-[10px] font-bold text-slate-400">{formatNoteDate(note.date)}</span> : null}
                    {restoreNoteTasks(note, noteIndex).some((task) => task.discuss) ? (
                      <span className="ml-2 rounded-md bg-amber-100 px-2 py-0.5 text-xs font-black uppercase tracking-wide text-amber-700">
                        To be discussed
                      </span>
                    ) : null}
                  </p>
                  <ul className="mt-2 space-y-1">
                    {restoreNoteTasks(note, noteIndex)
                      .filter((task) => task.text.trim())
                      .map((task, taskIndex) => (
                        <li
                          className={`rounded-md px-2 py-1 text-sm font-semibold ${task.done ? "text-slate-400 line-through" : "text-slate-700"}`}
                          key={task.id ?? `pad-task-${noteIndex}-${taskIndex}`}
                          style={{ backgroundColor: noteLineColorFills[task.color] ?? "transparent" }}
                        >
                          {taskIndex + 1}. {task.text}
                          {task.discuss ? (
                            <span className="ml-2 rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wide text-amber-700">
                              To be discussed
                            </span>
                          ) : null}
                          {task.targetDate ? (
                            <span className={`ml-2 text-[10px] font-black ${task.done ? "text-slate-300" : "text-emerald-700"}`}>
                              ⏱ {formatNoteDate(task.targetDate)}
                            </span>
                          ) : null}
                        </li>
                      ))}
                  </ul>
                </div>
              ))
            ) : (
              <p className="text-sm font-semibold text-slate-500">No notes on this scratchpad yet.</p>
            )}
          </div>
        ) : null}
        {noteStorageWarning ? (
          <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800">
            {noteStorageWarning}
          </p>
        ) : null}
        {activePad ? null : (
        <div className="mt-4 grid gap-3 lg:grid-cols-[168px_minmax(0,1fr)]">
          <div>
            <button className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-navy-700 px-3 text-sm font-black text-white" onClick={createNote} type="button">
              <Plus className="size-4" />
              New note
            </button>
            <div className="mt-3 space-y-2">
              {state.notes.map((note) => (
                <div className={`flex items-center gap-1 rounded-xl px-2 py-1.5 ${activeNote?.id === note.id ? "bg-navy-100 text-navy-800" : "bg-slate-50 text-slate-700"}`} key={note.id}>
                  <button className="min-w-0 flex-1 truncate px-1 text-left text-sm font-black" onClick={() => setActiveNoteId(note.id)} onDoubleClick={() => renameNote(note)} title="Double click to rename" type="button">
                    {note.title}
                    {note.date ? <span className="ml-1 text-[10px] font-bold text-slate-400">{formatNoteDate(note.date)}</span> : null}
                    {note.tasks.some((task) => task.discuss) ? (
                      <span className="ml-1 text-[10px] font-black uppercase text-amber-600">Discuss</span>
                    ) : null}
                    {noteSummary(note).open ? (
                      <span className="ml-1 text-[10px] font-bold text-slate-500">{noteSummary(note).open} open</span>
                    ) : null}
                    {noteSummary(note).nextTarget ? (
                      <span
                        className={`ml-1 text-[10px] font-black ${noteSummary(note).overdue ? "text-rose-600" : "text-emerald-700"}`}
                        title={`Next target ${formatNoteDate(noteSummary(note).nextTarget)}`}
                      >
                        ⏱ {formatNoteDate(noteSummary(note).nextTarget)}
                      </span>
                    ) : null}
                  </button>
                  <button className="flex size-7 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-white hover:text-navy-700" onClick={() => renameNote(note)} title="Rename note" type="button">
                    <Pencil className="size-3.5" />
                  </button>
                  <button className="flex size-7 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-white hover:text-rose-600" onClick={() => deleteNote(note.id)} title="Delete note" type="button">
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <button
                className="inline-flex items-center gap-1.5 rounded-xl bg-navy-700 px-3 py-2 text-sm font-black text-white transition hover:bg-navy-800"
                onClick={() => addNoteTask()}
                type="button"
              >
                <Plus className="size-4" />
                Add task
              </button>
              <label className="inline-flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-2 text-sm font-black text-slate-700">
                Date
                <DateField
                  ariaLabel="Note date"
                  className="rounded-md border border-slate-200 bg-white px-2 py-1 focus-within:border-navy-400"
                  inputClassName="w-[6.5rem] text-sm font-semibold"
                  onChange={updateActiveNoteDate}
                  value={activeNote?.date ?? ""}
                />
              </label>
              {activeNote?.tasks.some((task) => task.done) ? (
                <button
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-50 px-3 py-2 text-sm font-bold text-slate-600 transition hover:bg-slate-100"
                  onClick={clearDoneNoteTasks}
                  title="Remove every struck-out task from this note"
                  type="button"
                >
                  <Trash2 className="size-4" />
                  Clear done
                </button>
              ) : null}
              <span className="ml-auto text-xs font-bold text-slate-400">
                {activeNote ? `${activeNote.tasks.filter((task) => !task.done && task.text.trim()).length} open` : ""}
              </span>
            </div>

            <ul className="space-y-1.5">
              {(activeNote?.tasks ?? []).map((task, index) => {
                const overdue = isTaskOverdue(task);
                return (
                  <li
                    className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 px-2 py-1.5"
                    key={task.id}
                    style={{ backgroundColor: noteLineColorFills[task.color] ?? "transparent" }}
                  >
                    <span className="w-5 shrink-0 text-right text-[11px] font-black text-slate-400">{index + 1}.</span>

                    <input
                      aria-label="Mark task done"
                      checked={task.done}
                      className="size-4 shrink-0 accent-navy-700"
                      onChange={(event) => updateNoteTask(task.id, { done: event.target.checked })}
                      title="Tick to strike this task out"
                      type="checkbox"
                    />

                    <input
                      autoFocus={task.id === focusTaskId}
                      className={`min-w-[8rem] flex-1 border-0 bg-transparent px-1 text-sm font-semibold outline-none placeholder:font-medium placeholder:text-slate-400 ${
                        task.done ? "text-slate-400 line-through" : "text-slate-900"
                      }`}
                      onChange={(event) => updateNoteTask(task.id, { text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          addNoteTask(task.id);
                        }
                      }}
                      placeholder="Write a task"
                      value={task.text}
                    />

                    <label
                      className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-bold ${
                        overdue ? "border-rose-300 bg-rose-50 text-rose-700" : "border-slate-200 bg-white/70 text-slate-600"
                      }`}
                      title={overdue ? "Target date has passed" : "Target date for this task"}
                    >
                      <Target className="size-3" />
                      <DateField
                        ariaLabel="Target date"
                        inputClassName="w-[5.5rem] text-[11px] font-bold placeholder:font-medium placeholder:text-slate-400"
                        onChange={(targetDate) => updateNoteTask(task.id, { targetDate })}
                        value={task.targetDate}
                      />
                    </label>

                    <label
                      className={`flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-black ${
                        task.discuss ? "border-amber-300 bg-amber-100 text-amber-800" : "border-slate-200 bg-white/70 text-slate-500"
                      }`}
                      title="Tick to flag this task to be discussed"
                    >
                      <input
                        checked={task.discuss ?? false}
                        className="size-3.5 accent-amber-600"
                        onChange={(event) => updateNoteTask(task.id, { discuss: event.target.checked })}
                        type="checkbox"
                      />
                      Discuss
                    </label>

                    <select
                      aria-label="Task colour"
                      className="h-7 shrink-0 rounded-md border border-slate-200 bg-white/70 px-1 text-[11px] font-bold text-slate-600 outline-none"
                      onChange={(event) => updateNoteTask(task.id, { color: event.target.value })}
                      title="Colour this task"
                      value={task.color}
                    >
                      <option value="">No colour</option>
                      {noteLineColorSwatches.map((swatch) => (
                        <option key={swatch.key} value={swatch.key}>
                          {swatch.label}
                        </option>
                      ))}
                    </select>

                    <button
                      aria-label="Delete task"
                      className="flex size-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-white hover:text-rose-600"
                      onClick={() => deleteNoteTask(task.id)}
                      title="Delete this task"
                      type="button"
                    >
                      <X className="size-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>

            <button
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-bold text-navy-700 transition hover:bg-navy-50"
              onClick={() => addNoteTask()}
              type="button"
            >
              <Plus className="size-3.5" />
              Add another task
            </button>
          </div>
        </div>
        )}
      </section>

      <MonthCalendar
        events={events}
        notes={state.calendarNotes}
        onAddNote={addCalendarNote}
        onDeleteNote={deleteCalendarNote}
        onEditNote={editCalendarNote}
      />
    </div>
  );
}

/** A task still open whose target date has already passed. */
function isTaskOverdue(task: NoteTask) {
  if (task.done || !task.targetDate) {
    return false;
  }

  return task.targetDate < new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

/** Open count and nearest target date, for the note list on the left. */
function noteSummary(note: NoteFile) {
  const open = note.tasks.filter((task) => !task.done && task.text.trim());
  const targets = open.map((task) => task.targetDate).filter(Boolean).sort();

  return {
    nextTarget: targets[0] ?? "",
    open: open.length,
    overdue: open.some(isTaskOverdue)
  };
}

/**
 * Turn a typed date into the yyyy-mm-dd the note stores. Accepts the way people
 * actually type dates here: 12-09-2026, 12/9/26, 12.09.2026, or 12092026, and
 * also a plain yyyy-mm-dd. Returns null when it cannot be read as a real date,
 * so the caller can put the previous value back rather than wipe it.
 */
function parseTypedDate(raw: string): string | null {
  const text = raw.trim();

  if (!text) {
    return "";
  }

  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const parts = iso
    ? [Number(iso[3]), Number(iso[2]), Number(iso[1])]
    : (() => {
        const split = text.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2}|\d{4})$/);
        if (split) {
          return [Number(split[1]), Number(split[2]), Number(split[3])];
        }
        const packed = text.match(/^(\d{2})(\d{2})(\d{4})$/);
        return packed ? [Number(packed[1]), Number(packed[2]), Number(packed[3])] : null;
      })();

  if (!parts) {
    return null;
  }

  const [day, month, rawYear] = parts;
  const year = rawYear < 100 ? 2000 + rawYear : rawYear;
  const date = new Date(Date.UTC(year, month - 1, day));

  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }

  const pad = (value: number) => String(value).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * A date you can either type as dd-mm-yyyy or pick from the calendar. The text
 * box is the primary control; the calendar button opens the native picker and
 * writes straight back into it.
 */
function DateField({
  ariaLabel,
  className = "",
  inputClassName = "",
  onChange,
  placeholder = "dd-mm-yyyy",
  value
}: {
  ariaLabel: string;
  className?: string;
  inputClassName?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  const [draft, setDraft] = useState(() => formatNoteDate(value));
  const [isBad, setIsBad] = useState(false);
  const pickerRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(formatNoteDate(value));
    setIsBad(false);
  }, [value]);

  function commit() {
    const parsed = parseTypedDate(draft);

    if (parsed === null) {
      setIsBad(true);
      return;
    }

    setIsBad(false);
    onChange(parsed);
  }

  function openPicker() {
    const picker = pickerRef.current;

    if (!picker) {
      return;
    }

    if (typeof picker.showPicker === "function") {
      picker.showPicker();
    } else {
      picker.focus();
    }
  }

  return (
    <span className={`relative inline-flex items-center gap-1 ${className}`}>
      <input
        aria-label={ariaLabel}
        className={`bg-transparent outline-none ${isBad ? "text-rose-600" : ""} ${inputClassName}`}
        inputMode="numeric"
        onBlur={commit}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
          if (event.key === "Escape") {
            setDraft(formatNoteDate(value));
            setIsBad(false);
          }
        }}
        placeholder={placeholder}
        title={isBad ? "Could not read that date. Try 12-09-2026." : "Type a date or use the calendar"}
        value={draft}
      />
      <button
        aria-label={`Pick ${ariaLabel} from a calendar`}
        className="flex size-5 shrink-0 items-center justify-center rounded text-slate-400 transition hover:bg-white hover:text-navy-700"
        onClick={openPicker}
        title="Open the calendar"
        type="button"
      >
        <CalendarDays className="size-3.5" />
      </button>
      <input
        className="pointer-events-none absolute bottom-0 right-0 size-0 opacity-0"
        onChange={(event) => onChange(event.target.value)}
        ref={pickerRef}
        tabIndex={-1}
        type="date"
        value={value}
      />
    </span>
  );
}

function formatNoteDate(value: string) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    return `${match[3]}-${match[2]}-${match[1]}`;
  }
  return value;
}

function formatChatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString("en-IN", { dateStyle: "short", timeStyle: "short" });
}
