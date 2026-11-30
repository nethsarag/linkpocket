import * as api from "./api.js";
import { notifyNewNote } from "./notify.js";

const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const banner = document.getElementById("banner");
const TILES = ["#007aff", "#34c759", "#ff9500", "#af52de", "#ff2d55", "#32ade6", "#ff3b30", "#5856d6"];
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const S = {
  me: null,
  folders: [],
  folder: null,
  notes: [],
  anim: "",
  error: "",
  syncing: false,
  pending: 0,
  lastSyncedAt: 0,
};

/* ---------- tiny DOM helpers (no innerHTML anywhere: note content can never become markup) ---------- */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const NS = "http://www.w3.org/2000/svg";
const PATHS = {
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  back: "M15 18l-6-6 6-6",
  next: "M9 18l6-6-6-6",
  copy: "M8 8h11v12H8zM5 16V4h11",
  share: "M10 12a4 4 0 100-8 4 4 0 000 8zM2 21c0-3.9 3.6-7 8-7 1.2 0 2.3.2 3.3.6M19 14v6M16 17h6",
  folder: "M3 7a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z",
  link: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  pencil: "M4 20l4-1 11-11-3-3L5 16zM14 6l3 3",
  tab: "M3 5h18v14H3zM3 9h18",
  sync: "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16M16 16h5v5",
};
function icon(name, size = 20) {
  const s = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({
    viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor",
    "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
  })) s.setAttribute(k, v);
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", PATHS[name]);
  s.append(p);
  return s;
}

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
}

function formatLastSync(ts) {
  if (!ts) return "Not synced yet";
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return "Synced just now";
  if (mins < 60) return `Synced ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Synced ${hrs}h ago`;
  return `Synced ${Math.floor(hrs / 24)}d ago`;
}

// Updates sync status state, header indicator, and bottom offline/pending banner.
async function updateSync() {
  if (!S.me) return banner.classList.remove("show");
  try {
    const { offline, pending, lastSyncedAt } = await api.syncInfo();
    const prevPending = S.pending;
    const prevSync = S.lastSyncedAt;
    S.pending = pending;
    S.lastSyncedAt = lastSyncedAt;

    const off = offline || !navigator.onLine;
    let msg = "";
    if (S.syncing) {
      msg = "Syncing with database…";
    } else if (off) {
      msg = pending
        ? `Offline notepad · ${plural(pending, "change")} waiting to sync`
        : "Offline notepad · Saved on this device";
    } else if (pending > 0) {
      msg = `${plural(pending, "unsynced change")} · Auto-syncs hourly or tap Sync`;
    }

    banner.textContent = msg;
    banner.classList.toggle("show", !!msg);

    // Update top-left sync status label & sync button dot in-place if mounted
    const statusLabel = document.getElementById("nav-sync-status");
    if (statusLabel) {
      statusLabel.textContent = S.syncing
        ? "Syncing…"
        : off
        ? "Offline"
        : pending > 0
        ? `${pending} unsynced`
        : formatLastSync(lastSyncedAt);
    }
    if (prevPending !== pending || prevSync !== lastSyncedAt) {
      document.querySelectorAll(".sync-dot").forEach((dot) => {
        dot.style.display = pending > 0 && !S.syncing ? "block" : "none";
      });
    }
  } catch {}
}

async function act(fn) {
  try {
    const r = await fn();
    await updateSync();
    return r;
  } catch (e) {
    if (e instanceof api.AuthError) {
      S.me = null;
      S.error = e.message;
      render();
      return;
    }
    toast(e.message || "Something went wrong.");
    await updateSync();
  }
}

/* ---------- manual & initial sync ---------- */
async function syncNow(interactive = true) {
  if (!S.me || S.syncing) return;
  if (!navigator.onLine) {
    if (interactive) toast("You're offline. Changes stay saved locally and sync automatically when online.");
    await updateSync();
    return;
  }

  S.syncing = true;
  render();
  await updateSync();

  try {
    const res = await api.syncAll({ notify: false });
    await loadFolders();
    if (S.folder) await loadNotes();

    const dropped = await api.takeDropped();
    if (interactive) {
      if (res?.offline) {
        toast("Offline · Changes saved locally until connected.");
      } else if (dropped > 0) {
        toast(`Synced (${plural(dropped, "offline edit")} skipped due to access change).`);
      } else {
        toast("Synced with database");
      }
    }
  } catch (e) {
    if (e instanceof api.AuthError) {
      S.me = null;
      S.error = e.message;
    } else if (interactive) {
      toast(e.message || "Sync failed. Your local notes are safe.");
    }
  } finally {
    S.syncing = false;
    render();
    await updateSync();
  }
}

function syncButton() {
  const label = S.syncing
    ? "Syncing with database"
    : S.pending > 0
    ? `Sync now (${plural(S.pending, "unsynced change")})`
    : "Sync with database";
  return h(
    "button",
    {
      class: "icon-btn sync-btn" + (S.syncing ? " spinning" : ""),
      "aria-label": label,
      title: label,
      disabled: S.syncing,
      onclick: () => syncNow(true),
    },
    icon("sync", 20),
    h("span", {
      class: "sync-dot",
      style: S.pending > 0 && !S.syncing ? "display:block" : "display:none",
    })
  );
}

/* ---------- link detection ---------- */
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
function findLinks(text) {
  return [...text.matchAll(URL_RE)].map((m) => ({ raw: m[0].replace(/[.,;:!?)\]}]+$/, ""), index: m.index }));
}
function safeHref(raw) {
  try {
    const u = new URL(/^www\./i.test(raw) ? "https://" + raw : raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
function linkify(text) {
  const out = [];
  let last = 0;
  for (const { raw, index } of findLinks(text)) {
    if (index < last) continue;
    if (index > last) out.push(text.slice(last, index));
    const href = safeHref(raw);
    out.push(href ? h("a", { href, target: "_blank", rel: "noopener noreferrer", text: raw }) : raw);
    last = index + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/* ---------- permissions ---------- */
const isOwner = (f) => f.ownerUid === S.me.uid;
const canEdit = (f) => f.ownerEmail === S.me.email || f.editorEmails.includes(S.me.email);
const roleLabel = (f) => (isOwner(f) ? "Owner" : canEdit(f) ? "Can edit" : "View only");
const preview = (t) => (t || "").replace(/\s+/g, " ").trim().slice(0, 90);
const tileColor = (id) => TILES[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % TILES.length];

function copyText(text) {
  navigator.clipboard.writeText(text).then(
    () => toast("Copied"),
    () => toast("Couldn't copy. Allow clipboard access and try again.")
  );
}

/* ---------- local-first data loading (0 network calls) ---------- */
async function loadFolders() {
  await act(async () => {
    S.folders = (await api.listFolders()).sort((a, b) => a.name.localeCompare(b.name));
    if (S.folder) S.folder = S.folders.find((f) => f.id === S.folder.id) || null;
  });
}
async function loadNotes() {
  await act(async () => {
    S.notes = await api.listNotes(S.folder.id);
  });
}

/* ---------- sheets ---------- */
function openSheet(build, onClose) {
  const overlay = h("div", { class: "overlay" });
  const sheet = h("div", { class: "sheet", role: "dialog", "aria-modal": "true" });
  overlay.append(sheet);
  const onKey = (e) => e.key === "Escape" && close();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    sheet.classList.add("out");
    setTimeout(() => overlay.remove(), 180);
    onClose?.();
  }
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  build(sheet, close);
  document.body.append(overlay);
  return close;
}
const sbar = (left, title, right) =>
  h("div", { class: "sbar" }, left || h("span"), h("strong", { text: title }), h("span", { class: "r" }, right));
const textBtn = (label, onclick, bold) => h("button", { class: "text-btn" + (bold ? " bold" : ""), onclick, text: label });

function confirmSheet({ title, message, label, onConfirm }) {
  openSheet((sheet, close) => {
    sheet.replaceChildren(
      sbar(textBtn("Cancel", close), title),
      h("div", { class: "sheet-body" },
        h("p", { class: "sect-f", text: message }),
        h("div", { class: "sect" }, h("div", { class: "group" },
          h("button", { class: "row danger", onclick: async () => { close(); await act(onConfirm); }, text: label })
        ))
      )
    );
  });
}

function promptSheet({ title, placeholder, value = "", label, onSubmit }) {
  openSheet((sheet, close) => {
    const input = h("input", { class: "field", placeholder, value, maxlength: "60", "aria-label": title });
    const submit = async () => {
      const v = input.value.trim();
      if (!v) return toast("Enter a name first.");
      close();
      await act(() => onSubmit(v));
    };
    input.addEventListener("keydown", (e) => e.key === "Enter" && submit());
    sheet.replaceChildren(
      sbar(textBtn("Cancel", close), title, textBtn(label, submit, true)),
      h("div", { class: "sheet-body" }, h("div", { class: "sect" }, h("div", { class: "group" }, input)))
    );
    setTimeout(() => input.focus(), 50);
  });
}

/* ---------- segmented control ---------- */
function seg(options, value, onChange) {
  return h("div", { class: "seg", role: "group" },
    options.map(([v, label]) => h("button", { "aria-pressed": String(v === value), onclick: () => onChange(v), text: label }))
  );
}

/* ---------- screens ---------- */
function mount(screen) {
  if (S.anim) screen.classList.add(S.anim);
  S.anim = "";
  app.replaceChildren(screen);
}
const group = (title, rows, footer) =>
  h("section", { class: "sect" },
    title && h("h2", { class: "sect-h", text: title }),
    h("div", { class: "group" }, rows),
    footer && h("p", { class: "sect-f", text: footer })
  );

function renderLogin() {
  const btn = h("button", { class: "btn primary big", text: "Continue with Google" });
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    S.error = "";
    try {
      S.me = await api.signIn(true);
      await loadFolders();
      render();
      await syncNow(false);
      return;
    } catch (e) {
      S.error = e.message;
    }
    render();
  });
  mount(h("main", { class: "screen login" },
    h("img", { class: "logo", src: "icons/icon128.png", alt: "LinkPocket", width: 84, height: 84 }),
    h("h1", { text: "LinkPocket" }),
    h("p", { class: "tag", text: "Offline-first notepad for links and ideas worth sharing." }),
    btn,
    S.error && h("p", { class: "err", text: S.error }),
    h("p", { class: "fine", text: "Works offline anytime. Auto-syncs hourly with Supabase or whenever you tap Sync." })
  ));
}

function folderRow(f) {
  const mine = isOwner(f);
  const people = f.memberEmails.length;
  return h("button", { class: "row tile-row", onclick: () => openFolder(f) },
    h("span", { class: "tile" }, icon("folder", 18)),
    h("span", { class: "row-main" },
      h("span", { class: "t", text: f.name }),
      h("span", { class: "s", text: mine ? (people > 1 ? `Shared with ${people - 1}` : "Only you") : `From ${f.ownerEmail}` })
    ),
    !mine && h("span", { class: "trail", text: roleLabel(f) }),
    h("span", { class: "chev" }, icon("next", 18))
  );
}

function renderFolders() {
  const mine = S.folders.filter((f) => isOwner(f));
  const shared = S.folders.filter((f) => !isOwner(f));
  const statusText = S.syncing
    ? "Syncing…"
    : !navigator.onLine
    ? "Offline"
    : S.pending > 0
    ? `${S.pending} unsynced`
    : formatLastSync(S.lastSyncedAt);

  const screen = h("main", { class: "screen" },
    h("header", { class: "nav" },
      h("span", { id: "nav-sync-status", class: "nav-l", text: statusText }),
      h("span"),
      h("span", { class: "nav-r" },
        syncButton(),
        h("button", { class: "icon-btn", "aria-label": "New folder", title: "New folder", onclick: newFolder }, icon("plus", 24))
      )
    ),
    h("h1", { class: "large", text: "Folders" }),
    !S.folders.length && h("div", { class: "empty" },
      h("h2", { text: "No folders yet" }),
      h("p", { text: "Create a folder to start saving links and ideas offline." }),
      h("button", { class: "btn primary", onclick: newFolder, text: "New folder" })),
    mine.length ? group("My folders", mine.map(folderRow)) : null,
    shared.length ? group("Shared with me", shared.map(folderRow)) : null,
    h("div", { class: "acct" },
      h("div", { text: S.me.email }),
      h("div", { class: "acct-sub", text: "Offline notepad · Auto-syncs every hour" }),
      h("button", { onclick: requestSignOut, text: "Sign out" })
    )
  );
  mount(screen);
  screen.querySelectorAll(".tile").forEach((t, i) => {
    const f = [...mine, ...shared][i];
    if (f) t.style.setProperty("background", tileColor(f.id));
  });
}

async function doSignOut() {
  await api.signOut();
  S.me = null; S.folders = []; S.folder = null; S.error = ""; S.pending = 0; S.lastSyncedAt = 0;
  banner.classList.remove("show");
  render();
}
async function requestSignOut() {
  const { pending } = await api.syncInfo();
  if (!pending) return doSignOut();
  confirmSheet({
    title: "Sign out",
    message: `${plural(pending, "change")} made locally haven't synced yet and will be lost if you sign out. Tap Sync first to keep them.`,
    label: "Sign out anyway",
    onConfirm: doSignOut,
  });
}

function noteRow(n) {
  return h("div", { class: "row note" },
    h("button", { class: "row-main", onclick: () => noteSheet(n) },
      h("span", { class: "t", text: n.title || "Untitled" }),
      h("span", { class: "s", text: preview(n.text) || "No text" })),
    h("button", { class: "icon-btn", "aria-label": `Copy text of ${n.title || "note"}`, onclick: () => copyText(n.text || "") }, icon("copy", 20))
  );
}

function renderFolder() {
  const f = S.folder;
  const editable = canEdit(f);
  const rows = S.notes.map(noteRow);
  if (editable) {
    rows.push(h("button", { class: "row action", onclick: () => noteSheet(null) },
      h("span", { class: "lead" }, icon("plus", 20)), "New note"));
  }
  const settings = [];
  if (isOwner(f)) {
    settings.push(
      h("button", { class: "row action", onclick: () => promptSheet({ title: "Rename folder", placeholder: "Folder name", value: f.name, label: "Save", onSubmit: renameFolder }) },
        h("span", { class: "lead" }, icon("pencil", 18)), "Rename folder"),
      h("button", { class: "row danger", onclick: () => confirmSheet({ title: "Delete folder", message: "This deletes the folder and all its notes for everyone it's shared with. This can't be undone.", label: "Delete folder", onConfirm: removeFolder }) },
        h("span", { class: "lead" }, icon("trash", 18)), "Delete folder")
    );
  }
  const screen = h("main", { class: "screen" },
    h("header", { class: "nav" },
      h("button", { class: "text-btn", onclick: goBack }, icon("back", 20), "Folders"),
      h("span", { class: "nav-title", text: f.name }),
      h("span", { class: "nav-r" },
        syncButton(),
        h("button", { class: "icon-btn", "aria-label": "Share folder", title: "Share folder", onclick: shareSheet }, icon("share", 22))
      )
    ),
    h("div", { class: "body-pad" },
      h("p", { class: "sect-f", style: null }, h("span", { class: "badge", text: roleLabel(f) })),
      group(
        "Notes",
        rows.length ? rows : [h("div", { class: "row" }, h("span", { class: "s", text: editable ? "No notes yet." : "This folder has no notes yet." }))],
        plural(S.notes.length, "note")
      ),
      settings.length ? group(null, settings) : null,
      !isOwner(f) ? group(null, [h("button", { class: "row danger", onclick: () => confirmSheet({ title: "Leave folder", message: "You'll lose access until the owner adds you again.", label: "Leave folder", onConfirm: leaveFolder }) }, "Leave folder")]) : null
    )
  );
  mount(screen);
}

function render() {
  if (!S.me) return renderLogin();
  if (S.folder) return renderFolder();
  renderFolders();
}

/* ---------- actions ---------- */
async function openFolder(f) {
  S.folder = f;
  S.notes = [];
  S.anim = "push";
  render();
  await loadNotes();
  if (S.folder) render();
}
async function goBack() {
  S.folder = null;
  S.anim = "pop";
  render();
  await loadFolders();
  if (!S.folder) render();
}
function newFolder() {
  promptSheet({
    title: "New folder", placeholder: "Folder name", label: "Create",
    onSubmit: async (name) => {
      const f = await api.createFolder(name, S.me);
      S.folders.push(f);
      S.folders.sort((a, b) => a.name.localeCompare(b.name));
      render();
    },
  });
}
async function renameFolder(name) {
  await api.updateFolder(S.folder.id, { name });
  S.folder.name = name;
  render();
}
async function removeFolder() {
  await api.deleteFolder(S.folder.id);
  S.folders = S.folders.filter((f) => f.id !== S.folder.id);
  S.folder = null;
  S.anim = "pop";
  render();
  toast("Folder deleted");
}
async function leaveFolder() {
  const me = S.me.email;
  await api.updateFolder(S.folder.id, {
    memberEmails: S.folder.memberEmails.filter((e) => e !== me),
    editorEmails: S.folder.editorEmails.filter((e) => e !== me),
  });
  S.folders = S.folders.filter((f) => f.id !== S.folder.id);
  S.folder = null;
  S.anim = "pop";
  render();
}

/* ---------- note sheet (local autosave) ---------- */
const AUTOSAVE_MS = 600;
const DRAFT_KEY = "lp_draft";
const DRAFT_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

const saveDraft = (d) =>
  chrome.storage.local.set({ [DRAFT_KEY]: { ...d, uid: S.me.uid, ts: Date.now() } }).catch(() => {});
const clearDraft = () => chrome.storage.local.remove(DRAFT_KEY).catch(() => {});
async function readDraft() {
  try {
    const d = (await chrome.storage.local.get(DRAFT_KEY))[DRAFT_KEY];
    if (!d || d.uid !== S.me?.uid) return null;
    if (Date.now() - d.ts > DRAFT_MAX_AGE) return void (await clearDraft());
    return d;
  } catch {
    return null;
  }
}

function noteSheet(initialNote, draft = null) {
  const folder = S.folder;
  const editable = canEdit(folder);
  let note = initialNote;
  let slot = note ? note.id : draft?.slot || null;
  let latest = draft ? { title: draft.title, text: draft.text } : { title: note?.title || "", text: note?.text || "" };
  let mode = !note || draft ? "edit" : "view";
  let timer = null;
  let chain = Promise.resolve();
  let statusEl = null;
  let touched = false;
  let failMsg = "";
  let closeSheet = () => {};

  const setStatus = (msg, err = false) => {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.classList.toggle("err", err);
  };

  async function doSave() {
    if (!S.me) return;
    const title = latest.title.trim();
    const text = latest.text;
    if (!title && !text.trim()) return setStatus("");
    if (note && title === (note.title || "") && text === (note.text || "")) return void (await clearDraft());
    const isNew = !note;
    if (!slot) slot = api.newId();
    setStatus("Saving locally…");
    await saveDraft({ folderId: folder.id, slot, title: latest.title, text });
    try {
      const createdAt = note?.createdAt || note?.updatedAt || new Date().toISOString();
      const saved = await api.saveNote(folder.id, { id: slot, title, text, createdAt, isNew }, S.me);
      note = saved;
      if (isNew) notifyNewNote(folder.name, note, S.me.email, true);
      touched = true;
      failMsg = "";
      const i = S.notes.findIndex((n) => n.id === slot);
      if (i >= 0) S.notes[i] = note;
      else S.notes = [...S.notes, note].sort((a, b) => a.id.localeCompare(b.id));
      if (latest.title.trim() === title && latest.text === text) {
        await clearDraft();
        setStatus(
          navigator.onLine
            ? "Saved locally · Auto-syncs hourly or tap Sync"
            : "Saved offline · Will sync when you're back online"
        );
      }
      await updateSync();
    } catch (e) {
      if (e instanceof api.AuthError) {
        S.me = null;
        S.error = e.message;
        closeSheet();
        return render();
      }
      failMsg = "Couldn't save locally. Your draft is backed up on this device.";
      setStatus(`${e.message} Your draft is backed up on this device.`, true);
    }
  }
  const persist = () => (chain = chain.catch(() => {}).then(doSave));
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(persist, AUTOSAVE_MS);
  };

  openSheet(
    (sheet, close) => {
      closeSheet = close;
      function drawView() {
        statusEl = null;
        sheet.replaceChildren(
          sbar(textBtn("Close", close), "Note", editable ? textBtn("Edit", () => { mode = "edit"; draw(); }, true) : null),
          h("div", { class: "sheet-body" },
            h("h2", { class: "note-title", text: note.title || "Untitled" }),
            h("div", { class: "note-text" }, linkify(note.text || "")),
            note.updatedBy && h("p", { class: "meta", text: `Last edited by ${note.updatedBy}` }),
            h("div", { class: "sect" }, h("div", { class: "group" },
              h("button", { class: "row action", onclick: () => copyText(note.text || "") }, h("span", { class: "lead" }, icon("copy", 18)), "Copy text"),
              editable && h("button", { class: "row danger", onclick: () => { close(); confirmSheet({ title: "Delete note", message: "This note will be deleted for everyone with access.", label: "Delete note", onConfirm: async () => { await api.deleteNote(folder.id, note.id); await loadNotes(); render(); } }); } },
                h("span", { class: "lead" }, icon("trash", 18)), "Delete note")
            ))
          )
        );
      }
      function drawEdit() {
        const title = h("input", { class: "field", placeholder: "Title", value: latest.title, maxlength: "120", "aria-label": "Title" });
        const text = h("textarea", { class: "field", placeholder: "Paste a link or jot down an idea", maxlength: "5000", "aria-label": "Text" });
        text.value = latest.text;
        const count = h("p", { class: "sect-f" });
        const status = h("p", { class: "sect-f save-status", role: "status" });
        statusEl = status;
        setStatus(draft ? "Recovered your unsaved draft. Saving…" : "Saves locally automatically.");
        const updateCount = () => {
          const n = findLinks(text.value).filter((l) => safeHref(l.raw)).length;
          count.textContent = n ? `${n} link${n > 1 ? "s" : ""} detected` : "Links you add become tappable.";
        };
        const onEdit = () => {
          latest = { title: title.value, text: text.value };
          if (latest.title.trim() || latest.text.trim()) saveDraft({ folderId: folder.id, slot, ...latest });
          else clearDraft();
          setStatus("Unsaved changes…");
          schedule();
        };
        title.addEventListener("input", onEdit);
        text.addEventListener("input", () => { updateCount(); onEdit(); });
        updateCount();
        const useTab = async () => {
          try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!tab?.url || !safeHref(tab.url)) return toast("This page can't be saved.");
            if (!title.value.trim()) title.value = (tab.title || "").slice(0, 120);
            text.value = text.value ? text.value + "\n" + tab.url : tab.url;
            updateCount();
            onEdit();
          } catch {
            toast("Couldn't read the current tab.");
          }
        };
        sheet.replaceChildren(
          sbar(null, note ? "Edit note" : "New note", textBtn("Done", close, true)),
          h("div", { class: "sheet-body" },
            h("div", { class: "sect" }, h("div", { class: "group" }, title, text), count, status),
            h("div", { class: "sect" }, h("div", { class: "group" },
              h("button", { class: "row action", onclick: useTab }, h("span", { class: "lead" }, icon("tab", 18)), "Add current tab")))
          )
        );
        setTimeout(() => (note || draft ? text : title).focus(), 50);
        if (draft) schedule();
      }
      const draw = () => (mode === "edit" ? drawEdit() : drawView());
      draw();
    },
    async () => {
      clearTimeout(timer);
      await persist();
      if (touched && S.me && S.folder?.id === folder.id) {
        await loadNotes();
        render();
      }
      if (failMsg && S.me) toast(failMsg);
    }
  );
}

/* ---------- restore an unsaved note after the popup was closed mid-edit ---------- */
async function restoreDraft() {
  const d = await readDraft();
  if (!d || !S.me || !S.folders.length) return;
  const f = S.folders.find((x) => x.id === d.folderId);
  if (!f || !canEdit(f)) return void (await clearDraft());
  S.folder = f;
  S.notes = [];
  await loadNotes();
  if (!S.folder || !S.me) return;
  render();
  noteSheet(S.notes.find((n) => n.id === d.slot) || null, d);
}

/* ---------- share sheet ---------- */
function shareSheet() {
  openSheet((sheet, close) => {
    let newRole = "view";
    const owner = () => isOwner(S.folder);

    async function save(fields) {
      await act(async () => {
        await api.updateFolder(S.folder.id, fields);
        Object.assign(S.folder, fields);
        draw();
      });
    }
    const setRole = (email, role) =>
      save({ editorEmails: role === "edit" ? [...new Set([...S.folder.editorEmails, email])] : S.folder.editorEmails.filter((e) => e !== email) });
    const remove = (email) =>
      save({ memberEmails: S.folder.memberEmails.filter((e) => e !== email), editorEmails: S.folder.editorEmails.filter((e) => e !== email) });

    function draw() {
      const f = S.folder;
      const emailInput = h("input", { class: "field", type: "email", placeholder: "Email of a LinkPocket user", "aria-label": "Email address", autocomplete: "off" });
      const add = async () => {
        const email = emailInput.value.trim().toLowerCase();
        if (!EMAIL_RE.test(email)) return toast("Enter a valid email address.");
        if (f.memberEmails.includes(email)) return toast("That person already has access.");
        await save({
          memberEmails: [...f.memberEmails, email],
          editorEmails: newRole === "edit" ? [...f.editorEmails, email] : f.editorEmails,
        });
      };
      emailInput.addEventListener("keydown", (e) => e.key === "Enter" && add());

      const people = f.memberEmails.map((email) => {
        const isOwnerRow = email === f.ownerEmail;
        const role = isOwnerRow ? "owner" : f.editorEmails.includes(email) ? "edit" : "view";
        return h("div", { class: "row" },
          h("span", { class: "row-main" },
            h("span", { class: "t", text: email }),
            email === S.me.email && h("span", { class: "s", text: "You" })),
          isOwnerRow || !owner()
            ? h("span", { class: "trail", text: role === "owner" ? "Owner" : role === "edit" ? "Can edit" : "View only" })
            : [
                seg([["view", "View"], ["edit", "Edit"]], role, (r) => setRole(email, r)),
                h("button", { class: "mini", "aria-label": `Remove ${email}`, onclick: () => remove(email) }, icon("minus", 16)),
              ]
        );
      });

      sheet.replaceChildren(
        sbar(null, "Share folder", textBtn("Done", close, true)),
        h("div", { class: "sheet-body" },
          group("People with access", people, plural(f.memberEmails.length, "person").replace("persons", "people")),
          owner() && h("section", { class: "sect" },
            h("h2", { class: "sect-h", text: "Add a person" }),
            h("div", { class: "group" },
              h("div", { class: "add-row" }, emailInput, h("button", { class: "text-btn bold", onclick: add, text: "Add" })),
              h("div", { class: "row" }, h("span", { class: "row-main" }, h("span", { class: "t", text: "Permission" })),
                seg([["view", "View only"], ["edit", "Can edit"]], newRole, (r) => { newRole = r; draw(); }))),
            h("p", { class: "sect-f", text: "Changes save locally and sync on the next hourly sync or when you tap Sync." })
          )
        )
      );
    }
    draw();
  });
}

/* ---------- boot (offline-first: 0 network calls if local snapshot exists) ---------- */
async function boot() {
  S.me = await api.currentUser();
  if (!S.me && !(await api.wasSignedOut())) {
    try {
      S.me = await api.signIn(false);
    } catch {
      S.me = null;
    }
  }
  if (S.me) {
    await loadFolders();
    const info = await api.syncInfo();
    S.pending = info.pending;
    S.lastSyncedAt = info.lastSyncedAt;
    render();
    await updateSync();

    // Only fetch from Supabase automatically on first-ever boot when no local cache exists yet.
    if (!(await api.hasLocalSnapshot()) && navigator.onLine) {
      await syncNow(false);
    }

    const dropped = await api.takeDropped();
    if (dropped) toast(`${plural(dropped, "offline change")} couldn't be saved (access changed).`);
    await restoreDraft();
    return;
  }
  render();
}
boot();

window.addEventListener("online", updateSync);
window.addEventListener("offline", updateSync);
