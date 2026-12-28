Musafir’s Kahani | Production Deployment (Frontend + Backend Auth)

See DEPLOYMENT.md for full Supabase + Vercel setup instructions.

Quick start:
1. Extract the full folder on a computer with Node.js 22 or newer.
2. Verify everything locally:
     npm run check
     npm test
3. Copy .env.example to .env and fill in SUPABASE_URL and SUPABASE_ANON_KEY
   (plus optional SUPABASE_SERVICE_ROLE_KEY for account deletion & shared storage).
4. Run supabase/migrations/001_production_schema.sql in your Supabase SQL Editor.
5. Start locally with: npm run dev   (http://localhost:3000)
6. Deploy to Vercel with: npm run deploy  (or Deploy-Windows.cmd / Deploy.command)
   (Set VERCEL_TEAM and VERCEL_PROJECT if deploying to your own account.)

Note: If Supabase env vars are not set yet, the app fails closed safely on
cloud endpoints (503) while keeping offline local journal mode working.
