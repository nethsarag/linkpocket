# LinkPocket (Supabase Edition — Offline-First Notepad + Hourly Auto-Sync, v0.3)

Save links and ideas in folders, work completely offline like a local notepad, and sync with Supabase hourly or on-demand via the Sync button.
No build step: Manifest V3, plain JavaScript modules, Supabase Auth (PKCE) + PostgREST APIs.

## Setup Guide (about 10 minutes)

### 1. Create a Supabase Project & Run Schema
1. Go to [supabase.com](https://supabase.com) and create a new project.
2. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql`, and click **Run**.
   - This creates `public.folders` and `public.notes`, enables Row Level Security (RLS), and installs Zero-Trust access policies.

### 2. Enable Google Sign-In in Supabase
1. In **Google Cloud Console → APIs & Services → Credentials**, create an **OAuth 2.0 Client ID** (Web application) and add this *Authorized redirect URI*:
   `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`
2. In **Supabase Dashboard → Authentication → Providers → Google**, turn on **Google** and paste your Google **Client ID** and **Client Secret**.

### 3. Configure `config.js`
1. In **Supabase Dashboard → Project Settings → API**, copy:
   - **Project URL** (`https://<YOUR_PROJECT_REF>.supabase.co`)
   - **anon / public** API key
2. Paste both into `config.js`:
   ```js
   export const CONFIG = {
     SUPABASE_URL: "https://<YOUR_PROJECT_REF>.supabase.co",
     SUPABASE_ANON_KEY: "<YOUR_SUPABASE_ANON_KEY>",
     AUTO_SYNC_MINUTES: 60,
   };
   ```

### 4. Load the Extension & Allow Extension Redirect URI
1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select this folder.
2. Copy the extension's **Redirect URL** (`https://<EXTENSION_ID>.chromiumapp.org/`).
3. In **Supabase Dashboard → Authentication → URL Configuration → Redirect URLs**, click **Add URL** and add:
   `https://<EXTENSION_ID>.chromiumapp.org/`
   (Tip: `manifest.json` already includes a fixed `"key"`, so the extension ID remains constant across machines.)

## How Offline-First + Hourly Sync Works

| Feature | Behavior |
|---|---|
| **Offline-First Notepad** | All reads and writes hit `chrome.storage.local` first (**0 server requests** while browsing folders, opening notes, or autosaving while typing). |
| **Outbox Compaction** | Multiple edits to the same note or folder while offline/unsynced automatically collapse into a single database upsert when sync runs. |
| **Manual Sync Button** | Located in the top-right header of both the Folders list and inside every Folder. Shows an orange badge dot whenever local changes are waiting to sync, and spins while syncing. |
| **Hourly Auto-Sync** | `background.js` runs a `chrome.alarms` job every **60 minutes** (`AUTO_SYNC_MINUTES`) to push queued local changes and pull shared updates—keeping requests minimal for Supabase free-tier limits. |
| **Shared Folder Alerts** | When hourly sync detects a new note added by a teammate in a shared folder, a system notification is shown via `notify.js`. |
