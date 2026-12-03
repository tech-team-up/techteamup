import nodemailer from 'nodemailer';

// Email from the app, through the install's own mail server or provider (SMTP: a Google Workspace
// or Microsoft 365 mailbox, Amazon SES, Postmark, Mailgun, Brevo and the rest all take it). Connected
// in Admin settings > Connections > Email; without it nothing is ever emailed, and the features that
// email (alerts by email, Forgot password, invites) say so where they would be.
//
// settings: the 'email' connection, read at each send (it can be connected, changed or removed
// while the app runs). make: the transport maker (tests pass their own).

export const SMTP_SECURITY = [
  ['starttls', 'STARTTLS (usually port 587)'],
  ['tls', 'TLS from the start (usually port 465)'],
  ['none', 'None (a relay on this machine or your own network only)'],
];

export function transportOf(cfg, make = nodemailer.createTransport) {
  const port = Number(cfg.port) || (cfg.security === 'tls' ? 465 : 587);
  return make({
    host: cfg.host,
    port,
    secure: cfg.security === 'tls',
    requireTLS: cfg.security === 'starttls',
    ignoreTLS: cfg.security === 'none',
    auth: cfg.username ? { user: cfg.username, pass: cfg.password || '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

export const fromOf = (cfg) => ({ name: cfg.from_name || 'TechTeamUp', address: cfg.from });

export function createMailer({ settings, make = nodemailer.createTransport, log = console }) {
  let cached = null;
  let cachedKey = '';
  const transport = (cfg) => {
    const key = JSON.stringify(cfg);
    if (key !== cachedKey) {
      cached?.close?.();
      cached = transportOf(cfg, make);
      cachedKey = key;
    }
    return cached;
  };
  return {
    get on() {
      return !!settings();
    },
    // One email; resolves true when the server took it. Never throws.
    async send({ to, subject, text, html }) {
      const cfg = settings();
      if (!cfg || !to) return false;
      try {
        await transport(cfg).sendMail({ from: fromOf(cfg), to, subject, text, html });
        return true;
      } catch (e) {
        log.error(`email to ${String(to).replace(/^(.).*@/, '$1***@')} failed: ${e.message}`);
        return false;
      }
    },
  };
}

// ---- What an email looks like -------------------------------------------------------------------
// One designed layout for everything the app sends: the TechTeamUp bars (the brand's green, cyan
// and coral), a heading, a few lines, one
// button, and a quiet footer. Inline styles only (mail apps drop stylesheets); a plain text part
// goes with every email.
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function mailBody({ heading, lines = [], button = null, footer = '' }) {
  const paras = lines.filter(Boolean);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${escHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f6;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;border:1px solid #e3e7ea;">
<tr><td style="padding:28px 28px 0;">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:30px;"><div style="height:6px;width:26px;background:#94b630;border-radius:3px;margin:0 0 3px;"></div><div style="height:6px;width:26px;background:#07b2d0;border-radius:3px;margin:0 0 3px;"></div><div style="height:6px;width:26px;background:#ff5032;border-radius:3px;"></div></td>
<td style="padding-left:10px;font:700 17px/1 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0e0f10;letter-spacing:-0.2px;">TechTeamUp</td>
</tr></table></td></tr>
<tr><td style="padding:24px 28px 0;font:700 21px/1.3 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0e0f10;">${escHtml(heading)}</td></tr>
${paras.map((p) => `<tr><td style="padding:12px 28px 0;font:400 15px/1.55 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#33393d;">${escHtml(p)}</td></tr>`).join('\n')}
${button ? `<tr><td style="padding:24px 28px 0;"><a href="${escHtml(button.url)}" style="display:inline-block;background:#06748a;color:#ffffff;text-decoration:none;font:600 15px/1 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;padding:13px 20px;border-radius:10px;">${escHtml(button.label)}</a></td></tr>
<tr><td style="padding:14px 28px 0;font:400 12px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#7a8389;word-break:break-all;">If the button doesn't work, open this link: <a href="${escHtml(button.url)}" style="color:#06748a;">${escHtml(button.url)}</a></td></tr>` : ''}
<tr><td style="padding:28px 28px 26px;font:400 12px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#7a8389;">${escHtml(footer || 'Sent by your TechTeamUp workspace.')}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [heading, '', ...paras.flatMap((p) => [p, '']), button ? `${button.label}: ${button.url}` : '', '', footer || 'Sent by your TechTeamUp workspace.'].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { html, text };
}
