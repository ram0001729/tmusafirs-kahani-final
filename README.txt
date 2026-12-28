Musafir’s Kahani | Production Deployment (Frontend + Backend Auth)

See DEPLOYMENT.md for full Supabase + Vercel setup instructions.

Quick start:
1. Extract the full folder on a computer with Node.js 22.13 or newer.
2. Verify everything locally:
     npm run check
     npm test
3. Copy .env.example to .env and fill in SUPABASE_URL and SUPABASE_ANON_KEY
   (plus optional SUPABASE_SERVICE_ROLE_KEY for account deletion, invites & shared storage).
4. In Supabase SQL Editor, run supabase/migrations/001_production_schema.sql
   and 003_invites.sql. For Google Drive, also run 002_google_drive_storage.sql.
5. Start locally with: npm run dev   (http://localhost:3000)
6. Deploy to Vercel with: npm run deploy  (or Deploy-Windows.cmd / Deploy.command)
   (Set VERCEL_TEAM and VERCEL_PROJECT if deploying to your own account.)

Local development without Supabase uses SQLite under ./data. Set
ENABLE_LOCAL_DB=false to disable this fallback. Production and Vercel
require Supabase for account endpoints. The signed-out journal uses IndexedDB.

To run the Chromium smoke test, use npm ci, npx playwright install chromium
and npm run test:browser. See DEPLOYMENT.md for upgrade notes.
