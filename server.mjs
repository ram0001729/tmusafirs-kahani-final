// Zero-dependency local development & preview server for Musafir's Kahani.
// Mirrors Vercel routing: serves site/ statically, SPA fallback to index.html,
// and forwards /api/* directly to api/index.mjs with matching security headers.

import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApiRequest } from './api/index.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const siteRoot = resolve(root, 'site');

// Enable automatic local SQLite database for local dev when Supabase env vars are not set.
if (!process.env.SUPABASE_URL && !process.env.SUPABASE_ANON_KEY && process.env.LOCAL_DB_AUTO === undefined) {
  process.env.LOCAL_DB_AUTO = 'true';
}

// Load .env if present (without overwriting existing process.env vars).
const envPath = join(root, '.env');
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function applyStaticSecurityHeaders(res, pathname) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), geolocation=(self), payment=(), usb=()'
  );
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.supabase.co https://tile.openstreetmap.org https://tile.opentopomap.org https://server.arcgisonline.com https://s3.amazonaws.com; media-src 'self' data: blob: https://*.supabase.co; font-src 'self' data:; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://www.googleapis.com https://tile.openstreetmap.org https://tile.opentopomap.org https://server.arcgisonline.com https://s3.amazonaws.com https://nominatim.openstreetmap.org; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
  );

  if (pathname === '/sw.js' || pathname === '/auth-bridge.js' || pathname === '/index.html' || pathname === '/') {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  } else if (pathname.startsWith('/assets/')) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return handleApiRequest(req, res, process.env);
  }

  // Prevent directory traversal outside site/
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let targetPath = resolve(siteRoot, normalize(rel));
  if (!targetPath.startsWith(siteRoot)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  if (!existsSync(targetPath) || statSync(targetPath).isDirectory()) {
    // SPA fallback for extensionless paths
    if (!extname(pathname)) {
      targetPath = join(siteRoot, 'index.html');
    } else {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
  }

  const ext = extname(targetPath).toLowerCase();
  applyStaticSecurityHeaders(res, pathname);
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', statSync(targetPath).size);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(targetPath).pipe(res);
});

const port = Number.parseInt(process.env.PORT || '3000', 10);
server.listen(port, '127.0.0.1', () => {
  console.log(`Musafir's Kahani running at http://localhost:${port}`);
  console.log(
    `Database: ${process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY ? 'Supabase PostgreSQL (cloud)' : `SQLite local DB (${process.env.LOCAL_DB_PATH || './data/musafir.db'})`}`
  );
});
