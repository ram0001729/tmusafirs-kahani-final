// Production-ready Vercel deployer for Musafir's Kahani.
// Deploys the FULL project (vercel.json + api/ + lib/ + site/), not just site/.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const siteDir = join(root, 'site');
const apiEntry = join(root, 'api', 'index.mjs');
const vercelConfig = join(root, 'vercel.json');

const team = (process.env.VERCEL_TEAM || 'frr2').trim();
const project = (process.env.VERCEL_PROJECT || 'musafir-kahani').trim();
const vercelCliVersion = (process.env.VERCEL_CLI_VERSION || 'latest').trim();
const isWin = process.platform === 'win32';
const npxBin = isWin ? 'npx.cmd' : 'npx';

function run(...args) {
  const result = spawnSync(npxBin, ['--yes', `vercel@${vercelCliVersion}`, ...args], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    // Windows fallback when spawning .cmd requires cmd.exe
    if (isWin && result.error.code === 'EINVAL') {
      const retry = spawnSync('cmd.exe', ['/d', '/s', '/c', npxBin, '--yes', `vercel@${vercelCliVersion}`, ...args], {
        cwd: root,
        stdio: 'inherit',
        shell: false,
      });
      if (retry.error) throw retry.error;
      return retry.status === 0;
    }
    throw result.error;
  }
  return result.status === 0;
}

function stop(message) {
  console.error(`\n[ERROR] ${message}`);
  process.exit(1);
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  stop('Install Node.js 22 or newer from https://nodejs.org and retry.');
}
if (!existsSync(join(siteDir, 'index.html'))) {
  stop('Missing site/index.html. Extract the complete project archive first.');
}
if (!existsSync(apiEntry) || !existsSync(vercelConfig)) {
  stop('Missing api/index.mjs or vercel.json. Ensure the full project folder is intact.');
}

console.log(`Musafir's Kahani | Production deployment -> ${team}/${project}`);
console.log('Deploying static frontend (site/) + backend serverless API (api/, lib/) + security headers (vercel.json).');
console.log('Remember to configure SUPABASE_URL, SUPABASE_ANON_KEY (and optional SUPABASE_SERVICE_ROLE_KEY) in Vercel.\n');

const scopeArgs = team ? ['--scope', team] : [];

if (!run('whoami', '--non-interactive')) {
  console.log('Sign in with your Vercel account on this computer.');
  if (!run('login') || !run('whoami', '--non-interactive')) {
    stop('Vercel sign-in was not completed. No files were deployed.');
  }
}

const exists = run('project', 'inspect', project, ...scopeArgs, '--non-interactive');
if (exists) {
  if (!process.env.VERCEL_AUTO_CONFIRM) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(
      `Project "${project}" already exists. Type UPDATE to deploy this build to production, or press Enter to cancel: `
    );
    prompt.close();
    if (answer.trim() !== 'UPDATE') {
      stop('Cancelled before upload.');
    }
  }
} else {
  console.log(`Creating Vercel project "${project}"${team ? ` on scope "${team}"` : ''}…`);
  if (!run('project', 'create', project, ...scopeArgs, '--non-interactive')) {
    stop('Vercel could not create the project. Review the error above (set VERCEL_TEAM to your own team/username if needed).');
  }
}

if (!run('deploy', '--project', project, ...scopeArgs, '--prod', '--yes')) {
  stop('Deployment failed. Review the Vercel error above.');
}

console.log('\nDeployment succeeded! Verify /api/health on your production URL.');
