import { CONFIG } from "./config.js";
import { AuthError, getToken, dropSession, currentUser } from "./auth.js";

export { AuthError, signOut, currentUser, wasSignedOut } from "./auth.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const restUrl = (path) => `${CONFIG.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1${path}`;

const MESSAGES = {
  400: "Invalid data or permission denied.",
  403: "You don't have permission to do that.",
  404: "That item no longer exists.",
  409: "Someone just changed this. Try again.",
  429: "Too many requests. Wait a moment and try again.",
};

// Random IDs made on the device so folders and notes can be created offline
// and keep the exact same primary key once synced to Supabase.
const ID_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => ID_CHARS[b % 62]).join("");
}

// ---- Row mappers (JS camelCase <-> Postgres snake_case) ----
const fromDbFolder = (r) => ({
  id: r.id,
  name: r.name,
  ownerUid: r.owner_uid,
  ownerEmail: r.owner_email,
  memberEmails: Array.isArray(r.member_emails) ? r.member_emails : [],
  editorEmails: Array.isArray(r.editor_emails) ? r.editor_emails : [],
  createdAt: r.created_at || "",
});

const toDbFolder = (f) => ({
  id: f.id,
  name: f.name,
  owner_uid: f.ownerUid,
  owner_email: f.ownerEmail,
  member_emails: f.memberEmails,
  editor_emails: f.editorEmails,
  created_at: f.createdAt,
});

const fromDbNote = (r) => ({
  id: r.id,
  folderId: r.folder_id,
  title: r.title || "",
  text: r.text || "",
  updatedBy: r.updated_by || "",
  updatedAt: r.updated_at || "",
  createdAt: r.created_at || "",
});

const toDbNote = (folderId, n) => ({
  id: n.id,
  folder_id: folderId,
  title: n.title || "",
  text: n.text || "",
  updated_by: n.updatedBy,
  created_at: n.createdAt,
  updated_at: n.updatedAt,
});

// ---- Authenticated PostgREST request ----
async function sb(path, { method = "GET", body, query = "", headers = {} } = {}, retried = false) {
  let token;
  try {
    token = await getToken(retried);
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new ApiError(0, "You're offline. Check your connection.");
  }

  let r;
  try {
    r = await fetch(`${restUrl(path)}${query ? "?" + query : ""}`, {
      method,
      headers: {
        apikey: CONFIG.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "You're offline. Check your connection.");
  }

  if (r.status === 401) {
    if (!retried) return sb(path, { method, body, query, headers }, true);
    await dropSession();
    throw new AuthError("Your session expired. Please sign in again.");
  }

  if (!r.ok) {
    let detail = "";
    try {
      const errBody = await r.json();
      detail = errBody?.message || "";
    } catch {}
    // Postgres RLS / check constraint violations often return 400 or 403
    const status = r.status === 400 && /row-level security|policy|permission/i.test(detail) ? 403 : r.status;
    throw new ApiError(status, MESSAGES[status] || "Something went wrong. Try again.");
  }

  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// ---- Sign in (runs in the service worker) ----
export async function signIn(interactive) {
  const res = await chrome.runtime.sendMessage({ type: "lp:signin", interactive });
  if (!res?.ok) throw new AuthError(res?.error || "Sign-in failed.");
  return res.user;
}

/* =====================================================================================
   Offline-First Local Notepad + Hourly / Manual Sync Engine

   - All reads (listFolders, listNotes) read immediately from local device snapshots
     overlaid with pending local changes (0 network requests during normal browsing).
   - All writes (create/edit/delete folders & notes, sharing updates) save immediately
     to the durable local outbox queue ("lp_ops") with operation compaction so rapid
     autosaves while typing collapse into a single database upsert.
   - Network traffic happens ONLY when:
       1. The user clicks the Sync button in the extension,
       2. The hourly background alarm runs (every 60 minutes), or
       3. First-time sign-in on a device with no local cache yet.
   ===================================================================================== */

const OPS_KEY = "lp_ops";
const DROPPED_KEY = "lp_sync_dropped";
const LAST_SYNC_KEY = "lp_last_sync";
const SEEN_KEY = "lp_seen_notes";
const FOLDERS_CACHE = "lp_cache_folders";
const notesCache = (fid) => `lp_cache_notes_${fid}`;

let offline = false;
export const isOffline = () => offline;

const store = {
  get: async (k) => (await chrome.storage.local.get(k))[k],
  set: (k, v) => chrome.storage.local.set({ [k]: v }),
  remove: (k) => chrome.storage.local.remove(k),
};

const isTransient = (e) =>
  !(e instanceof AuthError) && (!(e instanceof ApiError) || e.status === 0 || e.status === 429 || e.status >= 500);

const withLock = (name, fn) => navigator.locks.request(name, fn);
const readOps = async () => (await store.get(OPS_KEY)) || [];

// Compact redundant operations for the same user so typing 20 autosaves or deleting an unsynced
// draft does not waste Supabase API requests.
function compactUserOps(myOps, op) {
  const list = myOps.map((o) => ({ ...o }));

  if (op.type === "createFolder") {
    list.push({ ...op, localOnly: true });
    return list;
  }

  if (op.type === "updateFolder") {
    const created = list.find((o) => o.type === "createFolder" && o.folder.id === op.id);
    if (created) {
      created.folder = { ...created.folder, ...op.fields };
      created.at = op.at;
      return list;
    }
    const prevUpd = list.find((o) => o.type === "updateFolder" && o.id === op.id);
    if (prevUpd) {
      prevUpd.fields = { ...prevUpd.fields, ...op.fields };
      prevUpd.at = op.at;
      return list;
    }
    list.push(op);
    return list;
  }

  if (op.type === "deleteFolder") {
    const createdLocal = list.some((o) => o.type === "createFolder" && o.folder.id === op.id && o.localOnly);
    const filtered = list.filter(
      (o) => o.id !== op.id && o.folder?.id !== op.id && o.folderId !== op.id
    );
    if (!createdLocal) filtered.push(op);
    return filtered;
  }

  if (op.type === "saveNote") {
    const existing = list.find((o) => o.type === "saveNote" && o.folderId === op.folderId && o.note.id === op.note.id);
    if (existing) {
      existing.note = op.note;
      existing.at = op.at;
      return list;
    }
    const filtered = list.filter(
      (o) => !(o.type === "deleteNote" && o.folderId === op.folderId && o.noteId === op.note.id)
    );
    filtered.push({ ...op, localOnly: !!op.isNew });
    return filtered;
  }

  if (op.type === "deleteNote") {
    const createdLocal = list.some(
      (o) => o.type === "saveNote" && o.folderId === op.folderId && o.note.id === op.noteId && o.localOnly
    );
    const filtered = list.filter(
      (o) => !(o.type === "saveNote" && o.folderId === op.folderId && o.note.id === op.noteId)
    );
    if (!createdLocal) filtered.push(op);
    return filtered;
  }

  list.push(op);
  return list;
}

const mutateOps = (fn) =>
  withLock("lp-ops", async () => {
    const next = await fn(await readOps());
    await store.set(OPS_KEY, next);
    return next;
  });

async function enqueue(op) {
  const me = await currentUser();
  if (!me) throw new AuthError("Please sign in.");
  const full = { id: crypto.randomUUID(), uid: me.uid, at: Date.now(), ...op };
  await mutateOps((allOps) => {
    const others = allOps.filter((o) => o.uid !== me.uid);
    const mine = allOps.filter((o) => o.uid === me.uid);
    return [...others, ...compactUserOps(mine, full)];
  });
  return full;
}

async function noteDropped(n) {
  await withLock("lp-ops", async () => store.set(DROPPED_KEY, ((await store.get(DROPPED_KEY)) || 0) + n));
}

export async function takeDropped() {
  return withLock("lp-ops", async () => {
    const n = (await store.get(DROPPED_KEY)) || 0;
    if (n) await store.remove(DROPPED_KEY);
    return n;
  });
}

export async function hasLocalSnapshot() {
  const me = await currentUser();
  if (!me) return false;
  const snap = await readSnapshot(FOLDERS_CACHE, me.uid);
  const last = await store.get(LAST_SYNC_KEY);
  return !!(snap || (last && last.uid === me.uid));
}

export async function syncInfo() {
  const me = await currentUser();
  const pending = me ? (await readOps()).filter((o) => o.uid === me.uid).length : 0;
  const last = await store.get(LAST_SYNC_KEY);
  const lastSyncedAt = me && last?.uid === me.uid ? last.at : 0;
  return { offline, pending, lastSyncedAt };
}

// ---- Execute one queued operation against Supabase PostgREST ----
async function runOp(op) {
  switch (op.type) {
    case "createFolder":
      return void (await sb("/folders", {
        method: "POST",
        query: "on_conflict=id",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: toDbFolder(op.folder),
      }));

    case "updateFolder": {
      const patch = { updated_at: new Date().toISOString() };
      if ("name" in op.fields) patch.name = op.fields.name;
      if ("memberEmails" in op.fields) patch.member_emails = op.fields.memberEmails;
      if ("editorEmails" in op.fields) patch.editor_emails = op.fields.editorEmails;
      const updated = await sb("/folders", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(op.id)}`,
        headers: { Prefer: "return=representation" },
        body: patch,
      });
      if (Array.isArray(updated) && updated.length === 0) {
        throw new ApiError(403, "Folder was deleted or your access changed.");
      }
      return;
    }

    case "deleteFolder":
      // Foreign key ON DELETE CASCADE automatically deletes all notes in this folder in 1 request.
      return void (await sb("/folders", {
        method: "DELETE",
        query: `id=eq.${encodeURIComponent(op.id)}`,
        headers: { Prefer: "return=minimal" },
      }));

    case "saveNote":
      return void (await sb("/notes", {
        method: "POST",
        query: "on_conflict=id",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: toDbNote(op.folderId, op.note),
      }));

    case "deleteNote":
      return void (await sb("/notes", {
        method: "DELETE",
        query: `id=eq.${encodeURIComponent(op.noteId)}&folder_id=eq.${encodeURIComponent(op.folderId)}`,
        headers: { Prefer: "return=minimal" },
      }));
  }
}

// ---- Flush outbox queue to Supabase (oldest first) ----
export function flush() {
  return withLock("lp-flush", async () => {
    const result = { pending: 0, dropped: [] };
    const me = await currentUser();
    if (!me) return result;
    for (;;) {
      const mine = (await readOps()).filter((o) => o.uid === me.uid);
      const op = mine[0];
      if (!op) return result;
      try {
        await runOp(op);
        offline = false;
        await mutateOps((ops) => ops.filter((o) => o.id !== op.id));
      } catch (e) {
        if (e instanceof AuthError) throw e;
        if (isTransient(e)) {
          offline = true;
          result.pending = mine.length;
          return result;
        }
        result.dropped.push({ id: op.id, status: e.status, message: e.message });
        await mutateOps((ops) => ops.filter((o) => o.id !== op.id));
        await noteDropped(1);
      }
    }
  });
}

// ---- Remote fetchers (2 requests total for full sync across all folders & notes) ----
async function fetchFolders(email) {
  const filter = encodeURIComponent(`{"${email}"}`);
  const rows = await sb("/folders", {
    query: `select=id,name,owner_uid,owner_email,member_emails,editor_emails,created_at&member_emails=cs.${filter}&order=name.asc`,
  });
  return (rows || []).map(fromDbFolder);
}

async function fetchAllNotes() {
  const out = [];
  const pageSize = 1000;
  let offset = 0;
  for (;;) {
    const rows = await sb("/notes", {
      query: `select=id,folder_id,title,text,updated_by,created_at,updated_at&order=created_at.asc,id.asc`,
      headers: {
        Range: `${offset}-${offset + pageSize - 1}`,
        "Range-Unit": "items",
      },
    });
    const batch = (rows || []).map(fromDbNote);
    out.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return out;
}

// ---- Full bidirectional sync: push local outbox, then pull latest folders & notes ----
export function syncAll({ notify = false } = {}) {
  return withLock("lp-sync", async () => {
    const me = await currentUser();
    if (!me) return { ok: false, offline: false, pending: 0, newNotes: [] };

    const { pending, dropped } = await flush();
    if (pending > 0) {
      return { ok: false, offline: true, pending, dropped, newNotes: [] };
    }

    try {
      const [folders, allNotes] = await Promise.all([fetchFolders(me.email), fetchAllNotes()]);
      offline = false;

      // Clean up cached note lists for folders the user no longer has access to
      const prevFolders = await readSnapshot(FOLDERS_CACHE, me.uid);
      const keepIds = new Set(folders.map((f) => f.id));
      const staleKeys = (prevFolders?.folders || [])
        .filter((f) => !keepIds.has(f.id))
        .map((f) => notesCache(f.id));
      if (staleKeys.length) await chrome.storage.local.remove(staleKeys);

      // Group notes by folderId
      const byFolder = new Map();
      for (const f of folders) byFolder.set(f.id, []);
      for (const n of allNotes) {
        if (byFolder.has(n.folderId)) byFolder.get(n.folderId).push(n);
      }

      // Detect newly added notes from teammates in shared folders
      const storedSeen = await store.get(SEEN_KEY);
      const seen = storedSeen || {};
      const nextSeen = {};
      const newNotes = [];

      for (const f of folders) {
        const fNotes = (byFolder.get(f.id) || []).sort(byAge);
        nextSeen[f.id] = fNotes.map((n) => n.id);
        if (notify && storedSeen && f.id in seen) {
          for (const n of fNotes) {
            if (!seen[f.id].includes(n.id) && n.updatedBy !== me.email) {
              newNotes.push({ folderName: f.name, note: n, byEmail: n.updatedBy });
            }
          }
        }
        await store.set(notesCache(f.id), { uid: me.uid, notes: fNotes });
      }

      await store.set(FOLDERS_CACHE, { uid: me.uid, folders });
      await store.set(SEEN_KEY, nextSeen);
      await store.set(LAST_SYNC_KEY, { uid: me.uid, at: Date.now() });

      const remainingOps = (await readOps()).filter((o) => o.uid === me.uid).length;
      return { ok: true, offline: false, pending: remainingOps, dropped, newNotes };
    } catch (e) {
      if (e instanceof AuthError) throw e;
      if (isTransient(e)) {
        offline = true;
        const remainingOps = (await readOps()).filter((o) => o.uid === me.uid).length;
        return { ok: false, offline: true, pending: remainingOps, dropped, newNotes: [] };
      }
      throw e;
    }
  });
}

// ---- Overlay queued local changes on top of local snapshots ----
const byAge = (a, b) =>
  (a.createdAt || a.updatedAt || "").localeCompare(b.createdAt || b.updatedAt || "") || a.id.localeCompare(b.id);

function overlayFolders(list, ops) {
  let out = [...list];
  for (const o of ops) {
    if (o.type === "createFolder") {
      if (!out.some((f) => f.id === o.folder.id)) out.push({ ...o.folder });
    } else if (o.type === "updateFolder") {
      out = out.map((f) => (f.id === o.id ? { ...f, ...o.fields } : f));
    } else if (o.type === "deleteFolder") {
      out = out.filter((f) => f.id !== o.id);
    }
  }
  return out;
}

function overlayNotes(fid, list, ops) {
  let out = [...list];
  for (const o of ops) {
    if (o.type === "saveNote" && o.folderId === fid) {
      const i = out.findIndex((n) => n.id === o.note.id);
      if (i >= 0) out[i] = { ...o.note };
      else out.push({ ...o.note });
    } else if (o.type === "deleteNote" && o.folderId === fid) {
      out = out.filter((n) => n.id !== o.noteId);
    }
  }
  return out.sort(byAge);
}

async function myOps() {
  const me = await currentUser();
  if (!me) throw new AuthError("Please sign in.");
  return { me, ops: (await readOps()).filter((o) => o.uid === me.uid) };
}

async function readSnapshot(key, uid) {
  const v = await store.get(key);
  return v && v.uid === uid ? v : null;
}

// ---- Local-First Folders API (0 network calls) ----
export async function listFolders() {
  const { me, ops } = await myOps();
  const snap = await readSnapshot(FOLDERS_CACHE, me.uid);
  return overlayFolders(snap?.folders || [], ops);
}

export async function createFolder(name, me) {
  const folder = {
    id: newId(),
    name,
    ownerUid: me.uid,
    ownerEmail: me.email,
    memberEmails: [me.email],
    editorEmails: [],
    createdAt: new Date().toISOString(),
  };
  await enqueue({ type: "createFolder", folder });
  return folder;
}

export async function updateFolder(id, fields) {
  await enqueue({ type: "updateFolder", id, fields });
}

export async function deleteFolder(id) {
  await enqueue({ type: "deleteFolder", id });
}

// ---- Local-First Notes API (0 network calls) ----
export async function listNotes(folderId) {
  const { me, ops } = await myOps();
  const snap = await readSnapshot(notesCache(folderId), me.uid);
  return overlayNotes(folderId, snap?.notes || [], ops);
}

export async function saveNote(folderId, { id, title, text, createdAt, isNew = false }, me) {
  const note = {
    id,
    folderId,
    title,
    text,
    createdAt,
    updatedBy: me.email,
    updatedAt: new Date().toISOString(),
  };
  await enqueue({ type: "saveNote", folderId, note, isNew });
  return note;
}

export async function deleteNote(folderId, noteId) {
  await enqueue({ type: "deleteNote", folderId, noteId });
}
