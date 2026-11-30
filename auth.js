import { CONFIG } from "./config.js";

export class AuthError extends Error {}

const SESSION_KEY = "lp_session";
const SIGNED_OUT_KEY = "lp_signed_out";

function assertConfigured() {
  if (
    !CONFIG.SUPABASE_URL ||
    CONFIG.SUPABASE_URL.includes("YOUR_PROJECT_REF") ||
    !CONFIG.SUPABASE_ANON_KEY ||
    CONFIG.SUPABASE_ANON_KEY.includes("YOUR_SUPABASE_ANON_KEY")
  ) {
    throw new AuthError("Configure SUPABASE_URL and SUPABASE_ANON_KEY in config.js first.");
  }
}

const authUrl = (path) => `${CONFIG.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1${path}`;

// The session lives in chrome.storage.local, so it survives closing the browser and works offline.
// The refresh token quietly gets a new access token when needed, so the user stays signed in.
async function getSession() {
  const o = await chrome.storage.local.get(SESSION_KEY);
  return o[SESSION_KEY] || null;
}
async function setSession(s) {
  await chrome.storage.local.set({ [SESSION_KEY]: s });
}
const publicUser = (s) => ({ uid: s.uid, email: s.email, name: s.name });

function base64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkce() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

function buildSession(d, fallbackUser = null) {
  const user = d.user || fallbackUser;
  if (!d.access_token || !user?.id || !user?.email) {
    throw new AuthError("Supabase did not return a valid user session.");
  }
  return {
    accessToken: d.access_token,
    refreshToken: d.refresh_token || "",
    expiresAt: Date.now() + (Number(d.expires_in || 3600) - 60) * 1000,
    uid: user.id,
    email: String(user.email || "").toLowerCase(),
    name: user.user_metadata?.full_name || user.user_metadata?.name || "",
  };
}

async function exchangePkceCode(code, codeVerifier) {
  const r = await fetch(authUrl("/token?grant_type=pkce"), {
    method: "POST",
    headers: {
      apikey: CONFIG.SUPABASE_ANON_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ auth_code: code, code_verifier: codeVerifier }),
  });
  if (!r.ok) {
    throw new AuthError("Google sign-in worked, but Supabase could not verify the session. Try again.");
  }
  return buildSession(await r.json());
}

async function fetchUserWithToken(accessToken, refreshToken, expiresIn) {
  const r = await fetch(authUrl("/user"), {
    headers: {
      apikey: CONFIG.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!r.ok) throw new AuthError("Could not load your Supabase user profile.");
  const user = await r.json();
  return buildSession({ access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, user });
}

// Runs in the service worker so it survives the popup closing while the Google window is open.
export async function signInFlow(interactive) {
  assertConfigured();
  const redirectTo = chrome.identity.getRedirectURL();
  const { verifier, challenge } = await createPkce();
  const params = new URLSearchParams({
    provider: "google",
    redirect_to: redirectTo,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (interactive) params.set("prompt", "select_account");

  let resp;
  try {
    resp = await chrome.identity.launchWebAuthFlow({
      url: `${authUrl("/authorize")}?${params}`,
      interactive,
    });
  } catch {
    throw new AuthError(interactive ? "Sign-in was cancelled." : "");
  }

  const parsed = new URL(resp);
  const query = new URLSearchParams(parsed.search);
  const hash = new URLSearchParams(parsed.hash.slice(1));
  const errMsg = query.get("error_description") || hash.get("error_description") || query.get("error") || hash.get("error");
  if (errMsg) throw new AuthError(interactive ? errMsg : "");

  let session;
  const code = query.get("code");
  if (code) {
    session = await exchangePkceCode(code, verifier);
  } else {
    const accessToken = hash.get("access_token");
    if (!accessToken) throw new AuthError(interactive ? "Google did not return a sign-in token." : "");
    session = await fetchUserWithToken(accessToken, hash.get("refresh_token") || "", hash.get("expires_in") || 3600);
  }

  await setSession(session);
  await chrome.storage.local.remove(SIGNED_OUT_KEY);
  return publicUser(session);
}

// Explicit sign-out removes all local LinkPocket data (cached notes, pending offline queue, drafts)
// so nothing leaks to the next user on a shared computer.
export async function signOut() {
  const s = await getSession();
  if (s?.accessToken) {
    fetch(authUrl("/logout"), {
      method: "POST",
      headers: {
        apikey: CONFIG.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${s.accessToken}`,
      },
    }).catch(() => {});
  }
  const all = await chrome.storage.local.get(null);
  const mine = Object.keys(all).filter((k) => k.startsWith("lp_") && k !== SIGNED_OUT_KEY);
  await chrome.storage.local.remove(mine);
  await chrome.storage.local.set({ [SIGNED_OUT_KEY]: true });
}

export async function wasSignedOut() {
  const o = await chrome.storage.local.get(SIGNED_OUT_KEY);
  return !!o[SIGNED_OUT_KEY];
}

export async function currentUser() {
  const s = await getSession();
  return s ? publicUser(s) : null;
}

// Deduplicate concurrent token refresh calls.
let refreshing = null;

async function refreshSession(s) {
  assertConfigured();
  if (!s.refreshToken) {
    await dropSession();
    throw new AuthError("Your session expired. Please sign in again.");
  }
  let r;
  try {
    r = await fetch(authUrl("/token?grant_type=refresh_token"), {
      method: "POST",
      headers: {
        apikey: CONFIG.SUPABASE_ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ refresh_token: s.refreshToken }),
    });
  } catch {
    // Offline is not "logged out": keep the saved session so the offline notepad keeps working.
    throw new Error("You're offline. Check your connection.");
  }
  if (r.status === 400 || r.status === 401) {
    await dropSession();
    throw new AuthError("Your session expired. Please sign in again.");
  }
  if (!r.ok) throw new Error("Couldn't refresh your sign-in. Try again.");
  const d = await r.json();
  const next = {
    ...s,
    accessToken: d.access_token,
    refreshToken: d.refresh_token || s.refreshToken,
    expiresAt: Date.now() + (Number(d.expires_in || 3600) - 60) * 1000,
  };
  await setSession(next);
  return next.accessToken;
}

// Every network request carries a valid Supabase JWT.
export async function getToken(force = false) {
  const s = await getSession();
  if (!s) throw new AuthError("Please sign in.");
  if (!force && Date.now() < s.expiresAt) return s.accessToken;
  refreshing ??= refreshSession(s).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export async function dropSession() {
  await chrome.storage.local.remove(SESSION_KEY);
}
