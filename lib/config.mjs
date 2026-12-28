// Centralized, validated runtime configuration for Musafir's Kahani backend.
// Never expose SUPABASE_SERVICE_ROLE_KEY or any secret to client responses.

import { parseEncryptionKey } from './crypto.mjs';

const DEFAULT_OAUTH_PROVIDERS = ['google'];

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parsePositiveInt(value, fallback, min = 1, max = 1_000_000) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num) || num < min || num > max) return fallback;
  return num;
}

function normalizeOrigin(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function getConfig(env = process.env) {
  const supabaseUrlRaw = env.SUPABASE_URL || env.VITE_SUPABASE_URL || '';
  const supabaseUrl = supabaseUrlRaw ? normalizeOrigin(supabaseUrlRaw) : null;
  const supabaseAnonKey = (env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY || '').trim() || null;
  const supabaseServiceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim() || null;

  const appOrigin =
    normalizeOrigin(env.APP_ORIGIN) ||
    (env.VERCEL_PROJECT_PRODUCTION_URL ? normalizeOrigin(`https://${env.VERCEL_PROJECT_PRODUCTION_URL}`) : null) ||
    (env.VERCEL_URL ? normalizeOrigin(`https://${env.VERCEL_URL}`) : null);

  const extraOrigins = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);

  const allowedOrigins = new Set(extraOrigins);
  if (appOrigin) allowedOrigins.add(appOrigin);
  if (env.VERCEL_URL) {
    const vercelOrigin = normalizeOrigin(`https://${env.VERCEL_URL}`);
    if (vercelOrigin) allowedOrigins.add(vercelOrigin);
  }
  if (env.VERCEL_BRANCH_URL) {
    const branchOrigin = normalizeOrigin(`https://${env.VERCEL_BRANCH_URL}`);
    if (branchOrigin) allowedOrigins.add(branchOrigin);
  }

  const oauthProviders = String(env.OAUTH_PROVIDERS ?? DEFAULT_OAUTH_PROVIDERS.join(','))
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => ['google', 'github', 'apple'].includes(p));

  const isConfigured = Boolean(supabaseUrl && supabaseAnonKey);
  const isProduction = env.NODE_ENV === 'production' || Boolean(env.VERCEL);

  // Automatic local SQLite database fallback for local dev ONLY (never on Vercel serverless,
  // where disk is ephemeral — production always fails closed if Supabase env vars are missing).
  const allowLocalFallback =
    !isConfigured &&
    !isProduction &&
    !parseBoolean(env.REQUIRE_REMOTE_DB, false) &&
    parseBoolean(env.ENABLE_LOCAL_DB, !supabaseUrlRaw && !supabaseAnonKey && env.LOCAL_DB_AUTO === 'true');
  const dbMode = isConfigured ? 'supabase' : allowLocalFallback ? 'local-sqlite' : 'unconfigured';
  const localDbPath = (env.LOCAL_DB_PATH || './data/musafir.db').trim();
  const localUploadsDir = (env.LOCAL_UPLOADS_DIR || './data/uploads').trim();
  const effectiveConfigured = dbMode === 'supabase' || dbMode === 'local-sqlite';

  const upstashRedisUrl = normalizeOrigin(env.UPSTASH_REDIS_REST_URL) || null;
  const upstashRedisToken = (env.UPSTASH_REDIS_REST_TOKEN || '').trim() || null;
  const resendApiKey = (env.RESEND_API_KEY || '').trim() || null;
  const inviteFromEmail = (env.INVITE_FROM_EMAIL || '').trim() || null;

  const googleDriveClientId = (env.GOOGLE_DRIVE_CLIENT_ID || '').trim() || null;
  const googleDriveClientSecret = (env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim() || null;
  const tokenEncryptionKey = parseEncryptionKey(env.TOKEN_ENCRYPTION_KEY || '');
  const googleDriveFolderName = (env.GOOGLE_DRIVE_FOLDER_NAME || "Musafir's Kahani").trim().slice(0, 100);
  const googleDriveEnabled = Boolean(
    isConfigured &&
      supabaseServiceRoleKey &&
      googleDriveClientId &&
      googleDriveClientSecret &&
      tokenEncryptionKey
  );
  // Overridable in tests only via explicit env var.
  const googleOAuthBaseUrl = normalizeOrigin(env.GOOGLE_OAUTH_BASE_URL) || 'https://oauth2.googleapis.com';
  const googleAccountsBaseUrl = normalizeOrigin(env.GOOGLE_ACCOUNTS_BASE_URL) || 'https://accounts.google.com';
  const googleApiBaseUrl = normalizeOrigin(env.GOOGLE_API_BASE_URL) || 'https://www.googleapis.com';

  return {
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    hasAdminKey: Boolean((supabaseUrl && supabaseServiceRoleKey) || dbMode === 'local-sqlite'),
    isConfigured: effectiveConfigured,
    dbMode,
    localDbPath,
    localUploadsDir,
    upstashRedisUrl,
    upstashRedisToken,
    resendApiKey,
    inviteFromEmail,
    emailEnabled: Boolean(resendApiKey && inviteFromEmail),
    isProduction,
    appOrigin,
    allowedOrigins,
    allowSignups: parseBoolean(env.ALLOW_SIGNUPS, true),
    requireEmailVerification: dbMode === 'local-sqlite' ? false : parseBoolean(env.REQUIRE_EMAIL_VERIFICATION, true),
    oauthProviders: dbMode === 'local-sqlite' ? [] : oauthProviders,
    storageBucket: (env.STORAGE_BUCKET || 'musafir-media').trim(),
    googleDriveClientId,
    googleDriveClientSecret,
    tokenEncryptionKey,
    googleDriveFolderName,
    googleDriveEnabled,
    googleOAuthBaseUrl,
    googleAccountsBaseUrl,
    googleApiBaseUrl,
    trustProxy: parseBoolean(env.TRUST_PROXY, Boolean(env.VERCEL)),
    rateLimitAuthMax: parsePositiveInt(env.RATE_LIMIT_AUTH_MAX, 15, 3, 1000),
    rateLimitApiMax: parsePositiveInt(env.RATE_LIMIT_API_MAX, 120, 10, 5000),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 1000, 3_600_000),
    maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 4 * 1024 * 1024, 1024, 10 * 1024 * 1024),
  };
}

export function getRequestOrigin(req, config) {
  const protoHeader = config.trustProxy
    ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    : '';
  const hostHeader = (config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '';
  const host = String(hostHeader).split(',')[0].trim();

  if (!host) return config.appOrigin || null;
  const isLocal = /^localhost(:\d+)?$|^127\.0\.0\.1(:\d+)?$|^\[\:\:1\](:\d+)?$/i.test(host);
  const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : isLocal ? 'http' : 'https';
  return normalizeOrigin(`${proto}://${host}`);
}

export function isSecureRequest(req, config) {
  const origin = getRequestOrigin(req, config);
  if (origin) return origin.startsWith('https://');
  return config.isProduction;
}

export function getAllowedOrigins(req, config) {
  const set = new Set(config.allowedOrigins);
  const reqOrigin = getRequestOrigin(req, config);
  if (reqOrigin) set.add(reqOrigin);
  return set;
}

export function getClientIp(req, config) {
  if (config.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim().slice(0, 64);
    }
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim().slice(0, 64);
    }
  }
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 64);
}
