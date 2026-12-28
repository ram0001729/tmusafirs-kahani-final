// Unified Vercel Serverless Function entry point (keeps total function count = 1,
// well within Vercel Hobby's 12-function limit while providing full REST routing).

import { getClientIp, getConfig } from '../lib/config.mjs';
import {
  handleDeleteAccount,
  handleExportAccount,
  handleLogin,
  handleLogout,
  handleLogoutAll,
  handleOAuthCallback,
  handleOAuthStart,
  handleRefresh,
  handleResetPassword,
  handleSession,
  handleSignup,
  handleUpdatePassword,
} from '../lib/handlers/auth.mjs';
import {
  handleAddCircleMember,
  handleCreateCircle,
  handleCreateCirclePost,
  handleDeleteCircle,
  handleDeleteCirclePost,
  handleGetCirclePost,
  handleListCircleMembers,
  handleListCirclePosts,
  handleListCircles,
  handleLookupVoicePost,
  handleRemoveCircleMember,
  handleUpdateCircleMember,
} from '../lib/handlers/circles.mjs';
import {
  handleCreateGrant,
  handleDeleteGrant,
  handleGetGrant,
  handleListGrants,
} from '../lib/handlers/grants.mjs';
import {
  handleDeleteInvite,
  handleListInvites,
  handleResendInviteEmail,
  handleUpsertInvite,
  handleViewInvite,
} from '../lib/handlers/invites.mjs';
import {
  handleLocalMediaDelete,
  handleLocalMediaStream,
  handleLocalMediaUpload,
} from '../lib/handlers/local-media.mjs';
import {
  handleCreateSignedReadUrl,
  handleCreateUploadUrl,
} from '../lib/handlers/media.mjs';
import {
  handleDriveCallback,
  handleDriveConfirmUpload,
  handleDriveConnect,
  handleDriveCreateUploadSession,
  handleDriveDeleteFile,
  handleDriveDisconnect,
  handleDriveGetFile,
  handleDriveListFiles,
  handleDriveStatus,
} from '../lib/handlers/drive.mjs';
import {
  handleDeleteMemory,
  handleGetMemory,
  handleListMemories,
  handleUpsertMemory,
} from '../lib/handlers/memories.mjs';
import {
  ApiError,
  applySecurityHeaders,
  enforceCsrf,
  getOrCreateRequestId,
  sendError,
  sendJson,
} from '../lib/http.mjs';
import { enforceRateLimitAsync } from '../lib/rate-limit.mjs';
import { supabaseFetch } from '../lib/supabase.mjs';

const ROUTES = [
  // System & public config
  ['GET', /^\/health$/, handleHealth, { rateGroup: 'api' }],
  ['GET', /^\/config$/, handlePublicConfig, { rateGroup: 'api' }],

  // Authentication & account lifecycle
  ['GET', /^\/auth\/session$/, handleSession, { rateGroup: 'api' }],
  ['POST', /^\/auth\/signup$/, handleSignup, { rateGroup: 'auth' }],
  ['POST', /^\/auth\/login$/, handleLogin, { rateGroup: 'auth' }],
  ['POST', /^\/auth\/refresh$/, handleRefresh, { rateGroup: 'auth' }],
  ['POST', /^\/auth\/logout$/, handleLogout, { rateGroup: 'api' }],
  ['POST', /^\/auth\/logout-all$/, handleLogoutAll, { rateGroup: 'auth' }],
  ['GET', /^\/auth\/oauth$/, handleOAuthStart, { rateGroup: 'auth' }],
  ['GET', /^\/auth\/callback$/, handleOAuthCallback, { rateGroup: 'auth' }],
  ['POST', /^\/auth\/reset-password$/, handleResetPassword, { rateGroup: 'auth' }],
  ['POST', /^\/auth\/update-password$/, handleUpdatePassword, { rateGroup: 'auth' }],
  ['GET', /^\/account\/export$/, handleExportAccount, { rateGroup: 'auth' }],
  ['DELETE', /^\/account$/, handleDeleteAccount, { rateGroup: 'auth' }],

  // Memories CRUD
  ['GET', /^\/memories$/, handleListMemories, { rateGroup: 'api' }],
  ['POST', /^\/memories$/, handleUpsertMemory, { rateGroup: 'api' }],
  ['GET', /^\/memories\/(?<id>[^/]+)$/, handleGetMemory, { rateGroup: 'api' }],
  ['PUT', /^\/memories\/(?<id>[^/]+)$/, handleUpsertMemory, { rateGroup: 'api' }],
  ['DELETE', /^\/memories\/(?<id>[^/]+)$/, handleDeleteMemory, { rateGroup: 'api' }],

  // Private Storage signed URLs
  ['POST', /^\/media\/upload-url$/, handleCreateUploadUrl, { rateGroup: 'api' }],
  ['GET', /^\/media\/signed-url$/, handleCreateSignedReadUrl, { rateGroup: 'api' }],

  // Local binary media upload & Range streaming (local SQLite dev mode only)
  ['POST', /^\/media\/local-upload$/, handleLocalMediaUpload, { rateGroup: 'api' }],
  ['GET', /^\/media\/local\/(?<fileId>[^/]+)$/, handleLocalMediaStream, { rateGroup: 'api' }],
  ['DELETE', /^\/media\/local\/(?<fileId>[^/]+)$/, handleLocalMediaDelete, { rateGroup: 'api' }],

  // Google Drive file storage (least-privilege drive.file scope)
  ['GET', /^\/drive\/status$/, handleDriveStatus, { rateGroup: 'api' }],
  ['GET', /^\/drive\/connect$/, handleDriveConnect, { rateGroup: 'auth' }],
  ['GET', /^\/drive\/callback$/, handleDriveCallback, { rateGroup: 'auth' }],
  ['POST', /^\/drive\/disconnect$/, handleDriveDisconnect, { rateGroup: 'auth' }],
  ['POST', /^\/drive\/upload-session$/, handleDriveCreateUploadSession, { rateGroup: 'api' }],
  ['POST', /^\/drive\/files\/confirm$/, handleDriveConfirmUpload, { rateGroup: 'api' }],
  ['GET', /^\/drive\/files$/, handleDriveListFiles, { rateGroup: 'api' }],
  ['GET', /^\/drive\/files\/(?<fileId>[^/]+)$/, handleDriveGetFile, { rateGroup: 'api' }],
  ['DELETE', /^\/drive\/files\/(?<fileId>[^/]+)$/, handleDriveDeleteFile, { rateGroup: 'api' }],

  // Friends-only media grants
  ['GET', /^\/media-grants$/, handleListGrants, { rateGroup: 'api' }],
  ['POST', /^\/media-grants$/, handleCreateGrant, { rateGroup: 'api' }],
  ['GET', /^\/media-grants\/(?<id>[^/]+)$/, handleGetGrant, { rateGroup: 'api' }],
  ['DELETE', /^\/media-grants\/(?<id>[^/]+)$/, handleDeleteGrant, { rateGroup: 'api' }],

  // Invite & Access Control records
  ['GET', /^\/invites$/, handleListInvites, { rateGroup: 'api' }],
  ['POST', /^\/invites$/, handleUpsertInvite, { rateGroup: 'api' }],
  ['GET', /^\/invites\/view\/(?<id>[^/]+)$/, handleViewInvite, { rateGroup: 'api' }],
  ['POST', /^\/invites\/(?<id>[^/]+)\/resend$/, handleResendInviteEmail, { rateGroup: 'auth' }],
  ['DELETE', /^\/invites\/(?<id>[^/]+)$/, handleDeleteInvite, { rateGroup: 'api' }],

  // Travel circles & posts
  ['GET', /^\/circles$/, handleListCircles, { rateGroup: 'api' }],
  ['POST', /^\/circles$/, handleCreateCircle, { rateGroup: 'api' }],
  ['GET', /^\/circles\/voice\/(?<sourceId>[^/]+)$/, handleLookupVoicePost, { rateGroup: 'api' }],
  ['DELETE', /^\/circles\/(?<id>[^/]+)$/, handleDeleteCircle, { rateGroup: 'api' }],
  ['GET', /^\/circles\/(?<id>[^/]+)\/members$/, handleListCircleMembers, { rateGroup: 'api' }],
  ['POST', /^\/circles\/(?<id>[^/]+)\/members$/, handleAddCircleMember, { rateGroup: 'api' }],
  ['PATCH', /^\/circles\/(?<id>[^/]+)\/members$/, handleUpdateCircleMember, { rateGroup: 'api' }],
  ['DELETE', /^\/circles\/(?<id>[^/]+)\/members$/, handleRemoveCircleMember, { rateGroup: 'api' }],
  ['GET', /^\/circles\/(?<id>[^/]+)\/posts$/, handleListCirclePosts, { rateGroup: 'api' }],
  ['POST', /^\/circles\/(?<id>[^/]+)\/posts$/, handleCreateCirclePost, { rateGroup: 'api' }],
  ['GET', /^\/circle-posts\/(?<postId>[^/]+)$/, handleGetCirclePost, { rateGroup: 'api' }],
  ['DELETE', /^\/circle-posts\/(?<postId>[^/]+)$/, handleDeleteCirclePost, { rateGroup: 'api' }],
];

async function handlePublicConfig(req, res, { config }) {
  return sendJson(res, 200, {
    configured: config.isConfigured,
    dbMode: config.dbMode,
    authMode: config.isConfigured ? 'cookie-session' : 'local-only',
    allowSignups: config.allowSignups,
    requireEmailVerification: config.requireEmailVerification,
    oauthProviders: config.isConfigured ? config.oauthProviders : [],
    storageEnabled: config.isConfigured && config.dbMode === 'supabase',
    localMediaEnabled: config.dbMode === 'local-sqlite',
    emailEnabled: config.emailEnabled,
    distributedRateLimit: Boolean(config.upstashRedisUrl && config.upstashRedisToken),
    googleDriveEnabled: config.googleDriveEnabled,
    accountDeletionEnabled: config.hasAdminKey,
    storageBucket: config.storageBucket,
  });
}

async function handleHealth(req, res, { config }) {
  const status = {
    ok: true,
    service: 'musafir-kahani-api',
    configured: config.isConfigured,
    dbMode: config.dbMode,
    adminKeyConfigured: config.hasAdminKey,
    timestamp: new Date().toISOString(),
  };

  if (config.isConfigured) {
    try {
      const check = await supabaseFetch(config, '/auth/v1/health', {
        method: 'GET',
        timeoutMs: 4000,
      });
      status.upstream = check.ok ? 'healthy' : 'degraded';
      if (!check.ok) status.ok = false;
    } catch {
      status.upstream = 'unreachable';
      status.ok = false;
    }
  } else {
    status.upstream = 'unconfigured';
  }

  return sendJson(res, status.ok ? 200 : 503, status);
}

function resolveRoutePath(req) {
  const url = new URL(req.url || '/', 'http://localhost');
  const query = new URLSearchParams(url.searchParams);

  // Explicit rewrite path from vercel.json: /api/(.*) -> /api/index?__path=$1
  let rawPath;
  if (query.has('__path')) {
    rawPath = query.get('__path') || '';
    query.delete('__path');
  } else {
    rawPath = url.pathname.replace(/^\/api\/?/, '');
  }

  // Normalize leading/trailing slashes and block path traversal tricks.
  const normalized = '/' + rawPath.replace(/^\/+|\/+$/g, '');
  if (normalized.includes('..') || normalized.includes('\\')) {
    throw new ApiError(400, 'INVALID_PATH', 'Invalid API path.');
  }
  return { routePath: normalized === '/' ? '/' : normalized, query };
}

export async function handleApiRequest(req, res, env = process.env) {
  const requestId = getOrCreateRequestId(req);
  applySecurityHeaders(res, requestId);

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  try {
    const config = getConfig(env);
    const { routePath, query } = resolveRoutePath(req);

    // Rate limiting keyed by client IP + route group.
    const ip = getClientIp(req, config);
    const matched = [];
    for (const [m, pattern, handler, meta] of ROUTES) {
      const exec = pattern.exec(routePath);
      if (exec) {
        matched.push({ method: m, handler, meta, params: exec.groups || {} });
      }
    }

    if (!matched.length) {
      throw new ApiError(404, 'ROUTE_NOT_FOUND', `API endpoint not found: ${method} /api${routePath}`);
    }

    const route = matched.find((r) => r.method === method);
    if (!route) {
      res.setHeader('Allow', matched.map((r) => r.method).join(', '));
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', `Method ${method} is not allowed on this endpoint.`);
    }

    const isAuthGroup = route.meta.rateGroup === 'auth';
    await enforceRateLimitAsync(
      res,
      `${route.meta.rateGroup}:${ip}`,
      {
        max: isAuthGroup ? config.rateLimitAuthMax : config.rateLimitApiMax,
        windowMs: config.rateLimitWindowMs,
      },
      config
    );

    enforceCsrf(req, config);

    await route.handler(req, res, {
      config,
      query,
      params: route.params,
      requestId,
    });
  } catch (err) {
    sendError(res, err, requestId);
  }
}

export default async function handler(req, res) {
  return handleApiRequest(req, res, process.env);
}
