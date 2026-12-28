// Fast syntax & static integrity verification for all backend & patched frontend JS files.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const jsFiles = [
  'api/index.mjs',
  'lib/config.mjs',
  'lib/crypto.mjs',
  'lib/email.mjs',
  'lib/local-db.mjs',
  'lib/http.mjs',
  'lib/rate-limit.mjs',
  'lib/validation.mjs',
  'lib/supabase.mjs',
  'lib/auth.mjs',
  'lib/sharing.mjs',
  'lib/memory-page.mjs',
  'lib/handlers/auth.mjs',
  'lib/handlers/memories.mjs',
  'lib/handlers/media.mjs',
  'lib/handlers/local-media.mjs',
  'lib/handlers/grants.mjs',
  'lib/handlers/invites.mjs',
  'lib/handlers/circles.mjs',
  'lib/handlers/drive.mjs',
  'server.mjs',
  'deploy.mjs',
  'site/auth-bridge.js',
  'site/ux-enhancements.js',
  'site/sw.js',
  'site/assets/index-ChglFvxC.js',
  'site/assets/terrain-Ci9zdMPm.js',
  'tests/backend.test.mjs',
  'tests/drive.test.mjs',
  'tests/local-db.test.mjs',
  'tests/browser.cjs',
];

let failed = 0;

for (const rel of jsFiles) {
  const full = join(root, rel);
  if (!existsSync(full)) {
    console.error(`MISSING: ${rel}`);
    failed++;
    continue;
  }
  const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`SYNTAX ERROR: ${rel}\n${r.stderr}`);
    failed++;
  } else {
    console.log(`CHECK OK: ${rel}`);
  }
}

// Validate vercel.json is valid JSON
try {
  const vj = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8'));
  if (!vj.rewrites?.length || !vj.headers?.length) throw new Error('Missing rewrites or headers');
  console.log('CHECK OK: vercel.json');
} catch (err) {
  console.error(`INVALID vercel.json: ${err.message}`);
  failed++;
}

if (failed > 0) {
  process.exit(1);
}
console.log(`\nAll ${jsFiles.length + 1} checks passed.`);
