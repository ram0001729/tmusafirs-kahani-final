import { supabaseRest } from './supabase.mjs';

// Use the same deterministic order for listing, exporting and sharing. Multiple
// rows can be written in the same millisecond, especially during an import.
export async function readMemoryPage(config, owner, {
  offset, limit, accessToken, useAdminKey = false, mediaRef = null,
}) {
  let path = `memories?owner=eq.${encodeURIComponent(owner)}&select=id,owner,entry,revision,updated_at` +
    `&order=updated_at.desc,id.asc&limit=${limit}&offset=${offset}`;
  if (mediaRef) {
    // Only return matching rows for stream checks, including repeated uses of a file.
    const ref = encodeURIComponent(mediaRef);
    path += `&or=(entry->>media.eq.${ref},entry->>voice.eq.${ref})`;
  }
  const { data, headers } = await supabaseRest(config, path, {
    accessToken, useAdminKey, mediaRef, countExact: true,
  });
  const rows = Array.isArray(data) ? data : [];
  const end = offset + rows.length;
  const count = headers?.get('content-range')?.match(/\/(\d+)$/);
  const total = count ? Number(count[1]) : end;
  const hasMore = rows.length > 0 && (count ? end < total : rows.length === limit);
  return { rows, total, nextOffset: hasMore ? end : null };
}
