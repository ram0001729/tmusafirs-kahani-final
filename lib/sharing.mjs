// Invites grant access to current memories in scope. Use the same policy for
// the gallery and the underlying photo, video and voice streams.
import { readMemoryPage } from './memory-page.mjs';
import { supabaseRest } from './supabase.mjs';

export async function readInvitePage(config, invite, offset = 0, limit = 100, mediaRef = null) {
  const { rows, nextOffset } = await readMemoryPage(config, invite.owner, {
    useAdminKey: true, offset, limit, mediaRef,
  });
  const today = new Date().toISOString().slice(0, 10);
  const items = [];
  for (const { id, entry } of rows) {
    if (!entry || entry.plain || entry.sealed || (entry.unlock && entry.unlock > today)) continue;
    const included = invite.scope === 'all' ||
      (invite.scope === 'trips' && Array.isArray(invite.trips) && invite.trips.includes(entry.trip || 'Journal')) ||
      (invite.scope === 'media' && Array.isArray(invite.media_ids) && invite.media_ids.includes(id));
    if (!included) continue;
    // The listen-only preview does not include journal text, sketches or GPS.
    const { title, place, trip, video, media, voice } = entry;
    items.push({ id, title, place, trip, video, media, voice });
  }
  // Pagination advances over the owner's rows, even when none on this page matched.
  return { items, nextOffset };
}

export async function canReadSharedRef(config, session, owner, ref) {
  if (owner === session.user.id) return true;
  const options = { accessToken: session.accessToken };
  const ownerId = encodeURIComponent(owner);
  const value = encodeURIComponent(ref);
  // The caller's RLS visibility and the actual file owner's identity must both match.
  const { data: grants } = await supabaseRest(config,
    `media_grants?owner=eq.${ownerId}&media=eq.${value}&select=id&limit=1`, options);
  if (grants?.length) return true;
  const { data: posts } = await supabaseRest(config,
    `circle_posts?author=eq.${ownerId}&content=eq.${value}&select=id&limit=1`, options);
  if (posts?.length) return true;
  if (!config.hasAdminKey || !session.user.emailVerified || !session.user.email) return false;

  const email = session.user.email.toLowerCase();
  const { data } = await supabaseRest(config,
    `invites?owner=eq.${ownerId}&email=eq.${encodeURIComponent(email)}&limit=1`, options);
  const invite = data?.[0];
  if (!invite || invite.owner !== owner || invite.email !== email) return false;
  let offset = 0;
  do {
    const page = await readInvitePage(config, invite, offset, 100, ref);
    if (page.items.some((item) => item.media === ref || item.voice === ref)) return true;
    offset = page.nextOffset;
  } while (offset !== null);
  return false;
}
