# Musafir's Kahani — Production Backend & Deployment Guide

This project has been upgraded from a static local-only bundle into a production-grade full-stack Vercel deployment with server-side authentication, HttpOnly cookie sessions, PostgreSQL Row Level Security (RLS), private object storage signed URLs, RBAC travel circles, and security hardening.

## Architecture

- **Frontend (`site/`)**: Prebuilt Vite static assets enhanced with [`site/auth-bridge.js`](site/auth-bridge.js) and [`site/auth-styles.css`](site/auth-styles.css) for Email/Password Sign In, Sign Up, Password Reset, Google OAuth, verified account badge, cloud backup export, and account deletion.
- **API (`api/index.mjs` + `lib/`)**: Single unified Vercel Serverless Function (1 function total — fits comfortably inside Vercel Hobby's 12-function limit).
- **Auth & Sessions**: Supabase Auth proxied server-side. Tokens are stored strictly in `HttpOnly; SameSite=Lax; Secure` cookies (`musafir_at`, `musafir_rt`) with automatic silent refresh. Zero JWTs are stored in `localStorage`.
- **Database & Storage (`supabase/migrations/001_production_schema.sql`)**: Hardened PostgreSQL schema with `FORCE ROW LEVEL SECURITY`, verified-email helper functions (immune to `user_metadata` spoofing), optimistic concurrency (`revision`), and a private `musafir-media` Storage bucket.

## 1. Set Up Supabase

1. Create a project at <https://supabase.com>.
2. Open **SQL Editor** and run the full contents of [`supabase/migrations/001_production_schema.sql`](supabase/migrations/001_production_schema.sql).
3. In **Authentication → URL Configuration**:
   - **Site URL**: `https://YOUR_VERCEL_DOMAIN`
   - **Redirect URLs**:
     - `https://YOUR_VERCEL_DOMAIN/api/auth/callback*`
     - `https://YOUR_VERCEL_DOMAIN/**`
     - `http://localhost:3000/api/auth/callback*` (for local dev)
4. (Optional) Enable **Google** under **Authentication → Providers → Google** if you want Google sign-in alongside Email/Password.
5. Keep **Confirm email** enabled in **Authentication → Providers → Email**.

## 2. Optional: Enable Google Drive File Storage

Users can store photos, videos, and voice notes directly in their own Google Drive inside a dedicated `Musafir's Kahani` folder (`drive.file` scope only — the app cannot read other Drive files).

1. Run [`supabase/migrations/002_google_drive_storage.sql`](supabase/migrations/002_google_drive_storage.sql) in Supabase SQL Editor.
   - `public.drive_connections` stores OAuth tokens **encrypted with AES-256-GCM** bound to each user ID (`AAD`) with `REVOKE ALL` from `anon`/`authenticated` (server-only via `SUPABASE_SERVICE_ROLE_KEY`).
   - `public.drive_files` indexes ownership & metadata.
2. In **Google Cloud Console**:
   - Create/select a project and enable the **Google Drive API**.
   - Configure the OAuth consent screen with scope `https://www.googleapis.com/auth/drive.file` (plus `openid`, `email`).
   - Create an **OAuth 2.0 Client ID (Web application)** and add authorized redirect URIs:
     - `https://YOUR_VERCEL_DOMAIN/api/drive/callback`
     - `http://localhost:3000/api/drive/callback` (for local dev)
3. Generate a 32-byte encryption key:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
4. Add these server-only environment variables in Vercel (or `.env`):
   - `GOOGLE_DRIVE_CLIENT_ID`
   - `GOOGLE_DRIVE_CLIENT_SECRET`
   - `TOKEN_ENCRYPTION_KEY` (the 64-char hex key generated above)
   - `SUPABASE_SERVICE_ROLE_KEY` (required for encrypted token storage & friend streaming)
   - Optional: `GOOGLE_DRIVE_FOLDER_NAME` (default: `Musafir's Kahani`)

Once enabled, signed-in users open **Account** → **Google Drive storage** → **Connect Google Drive**. New uploads stream directly to Google Drive via resumable uploads (bypassing Vercel's 4.5 MB body limit), and friends/circle members stream shared `gdrive:<fileId>` media through `/api/drive/files/:fileId` with HTTP `Range` support — without needing Drive access or public links.

## 3. Configure Environment Variables

Copy `.env.example` to `.env` for local development, or add these in **Vercel → Project Settings → Environment Variables**:

| Variable | Required | Exposure | Description |
| --- | --- | --- | --- |
| `SUPABASE_URL` | Yes | Server only | Your Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | Server only | Your Supabase anon/public key |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional (recommended) | **Server secret** | Enables `DELETE /api/account` and recipient-side signed URLs for private Storage |
| `APP_ORIGIN` | Recommended | Server only | Canonical URL (e.g. `https://musafir-kahani.vercel.app`) |
| `ALLOWED_ORIGINS` | Optional | Server only | Comma-separated extra trusted origins for CSRF checks |
| `ALLOW_SIGNUPS` | Optional | Server only | `true` (default) or `false` |
| `REQUIRE_EMAIL_VERIFICATION` | Optional | Server only | `true` (default) |
| `OAUTH_PROVIDERS` | Optional | Server only | Comma-separated list, e.g. `google` |
| `TRUST_PROXY` | Optional | Server only | `true` on Vercel |
| `RATE_LIMIT_AUTH_MAX` | Optional | Server only | Default `15` per window per IP |
| `RATE_LIMIT_API_MAX` | Optional | Server only | Default `120` per window per IP |

## 3. Run Locally & Verify

```bash
npm run check   # Syntax & config validation across all backend/frontend files
npm test        # 11 integration & security tests (mock Supabase server)
npm run dev     # Starts local server at http://localhost:3000
```

## 4. Deploy to Vercel

1. Ensure Node.js 22+ is installed.
2. Run `npm run deploy` (or `Deploy-Windows.cmd` on Windows / `Deploy.command` on macOS).
   - Override team/project with `VERCEL_TEAM` and `VERCEL_PROJECT` environment variables if deploying to your own Vercel account.
   - This deploys the **entire project root** (`vercel.json`, `api/`, `lib/`, and `site/`).
3. Visit `https://YOUR_VERCEL_DOMAIN/api/health` and confirm `"ok": true, "upstream": "healthy"`.

## Production Scale Notes

- **Rate limiting**: `lib/rate-limit.mjs` uses a bounded sliding-window in-memory store. For multi-region/high-traffic deployments, supplement it with Vercel WAF rate limits or Upstash Redis.
- **Large media**: Use `POST /api/media/upload-url` + `GET /api/media/signed-url` (Supabase Storage) for videos and large photos to stay well below Vercel's 4.5 MB serverless body limit.
- **Database backups**: Enable Point-in-Time Recovery (PITR) or daily automated backups in Supabase.
