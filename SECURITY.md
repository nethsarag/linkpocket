# Security Policy

## Architecture & Zero-Trust Controls

- **Database Enforcement (RLS):** All tables (`public.folders`, `public.notes`) have PostgreSQL Row Level Security enabled with default deny. Anonymous access (`anon`) is completely revoked.
- **PKCE OAuth Flow:** Sign-in uses OAuth 2.0 Authorization Code with PKCE (`S256`) via `chrome.identity.launchWebAuthFlow`.
- **Strict Content Security Policy:** Extension pages only execute local scripts (`script-src 'self'`) and connect exclusively to `https://*.supabase.co`.
- **XSS Prevention:** UI rendering never uses `innerHTML`; all user-authored titles and notes are mounted via `textContent` and safe `http(s)` URL parsing.

## Reporting a Vulnerability

Please report security issues privately to the repository maintainer before public disclosure.
