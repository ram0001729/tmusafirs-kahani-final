// Zero-dependency transactional email helper using Resend REST API.
// Gracefully reports { sent: false, reason: 'EMAIL_NOT_CONFIGURED' } when
// RESEND_API_KEY / INVITE_FROM_EMAIL are not configured so the UI can fall back to mailto:.

function escapeHtml(v) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function sendInviteEmail(config, { to, displayName, ownerEmail, scopeLabel, message, inviteUrl }) {
  if (!config?.emailEnabled) {
    return { sent: false, reason: 'EMAIL_NOT_CONFIGURED' };
  }

  const greeting = displayName ? `Hi ${displayName},` : 'Hi there,';
  const fromName = ownerEmail || 'A friend';
  const subject = `Musafir's Kahani — Private invite to ${scopeLabel}`;
  const textBody =
    `${greeting}\n\n` +
    `${fromName} invited you to view and listen to ${scopeLabel} on Musafir's Kahani.\n\n` +
    `${message ? `"${message}"\n\n` : ''}` +
    `Open your private listen-only gallery using ${to}:\n${inviteUrl}\n\n` +
    `If you didn't expect this invite, you can safely ignore this email.`;

  const htmlBody = `
    <div style="font-family:Georgia,serif;background:#fffbe9;color:#214c3f;padding:28px;border:2px solid #92aa8e;border-radius:18px;max-width:540px;margin:auto;">
      <h2 style="margin:0 0 8px;color:#214c3f;">Musafir&rsquo;s Kahani</h2>
      <p style="margin:0 0 14px;font-size:15px;">${escapeHtml(greeting)}</p>
      <p style="margin:0 0 14px;font-size:15px;"><strong>${escapeHtml(fromName)}</strong> invited you to view &amp; listen to <strong>${escapeHtml(scopeLabel)}</strong> (listen-only access).</p>
      ${message ? `<blockquote style="margin:0 0 18px;padding:10px 14px;border-left:3px solid #92aa8e;background:#e5eed7;color:#214c3f;font-style:italic;">${escapeHtml(message)}</blockquote>` : ''}
      <p style="margin:20px 0;">
        <a href="${escapeHtml(inviteUrl)}" style="display:inline-block;background:#ffcb57;color:#1f1b13;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:999px;border:2px solid #234935;">Open Shared Memories</a>
      </p>
      <p style="margin:0;font-size:12px;color:#556b62;">Sign in with <strong>${escapeHtml(to)}</strong> to access these memories. Access can be revoked anytime by the owner.</p>
    </div>
  `;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.inviteFromEmail,
        to: [to],
        subject,
        text: textBody,
        html: htmlBody,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      return { sent: false, reason: 'EMAIL_PROVIDER_ERROR', status: resp.status };
    }
    const data = await resp.json().catch(() => ({}));
    return { sent: true, id: data?.id || null };
  } catch {
    return { sent: false, reason: 'EMAIL_UNREACHABLE' };
  }
}
