// SwiftSell Mail relay — talks to Hostinger IMAP/SMTP for the Cloudflare bot
// (Cloudflare Workers cannot reach Hostinger's mail servers directly.)
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';

const KEY = '000b92715b5d79b17c7c3171e2b7e9fc661c71740a913a4b';
const IMAP_HOST = 'imap.hostinger.com';
const SMTP_HOST = 'smtp.hostinger.com';
const PREVIEW = 300000;

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).send('SwiftSell mail relay');
  const b = req.body || {};
  if (b.key !== KEY) return res.status(403).json({ error: 'forbidden' });
  try {
    res.status(200).json(await run(b));
  } catch (e) {
    res.status(500).json({ error: e.responseText || e.response || e.message || String(e), auth: !!(e.authenticationFailed || /auth/i.test(e.responseText || '')) });
  }
}

async function imap(b, fn) {
  const c = new ImapFlow({ host: IMAP_HOST, port: 993, secure: true, auth: { user: b.user, pass: b.pass }, logger: false, socketTimeout: 45000 });
  await c.connect();
  try { return await fn(c); } finally { try { await c.logout(); } catch { c.close(); } }
}
async function special(c, use, names) {
  const list = await c.list();
  const f = list.find((x) => x.specialUse === use) || list.find((x) => names.includes(x.path.toLowerCase()));
  return f ? f.path : null;
}
function htmlToText(h) {
  return (h || '')
    .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d|table|blockquote)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<a\s[^>]*href=["'](https?:[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, u, t) => { t = t.replace(/<[^>]+>/g, '').trim(); return t && !u.includes(t) ? `${t} (${u})` : t || u; })
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n))
    .replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function addrs(a) { return (a?.value || []).flatMap((x) => (x.group ? x.group : [x])).map((x) => x.address).filter(Boolean); }
function lite(p, full) {
  const from = p.from?.value?.[0] || {};
  return {
    subject: (p.subject || '').trim() || '(no subject)',
    fromName: from.name || from.address || '', fromAddr: from.address || '',
    replyTo: addrs(p.replyTo)[0] || from.address || '',
    to: addrs(p.to), cc: addrs(p.cc),
    date: (p.date || new Date()).toISOString(),
    messageId: p.messageId || '', references: Array.isArray(p.references) ? p.references.join(' ') : (p.references || ''),
    body: (p.text && p.text.trim()) ? p.text.trim() : htmlToText(p.html),
    html: full && p.html ? String(p.html).slice(0, 600000) : '',
    attachments: (p.attachments || []).filter((a) => a.contentDisposition !== 'inline' || a.filename).map((a) => ({ name: a.filename || 'attachment', size: a.size || 0 })),
  };
}

async function run(b) {
  switch (b.op) {
    case 'ping': return imap(b, async () => ({ ok: true }));

    case 'check': return imap(b, async (c) => {
      const mb = await c.mailboxOpen('INBOX', { readOnly: true });
      const uidvalidity = String(mb.uidValidity), uidnext = Number(mb.uidNext);
      if (b.last == null || String(b.uidvalidity) !== uidvalidity) return { init: true, uidvalidity, last: Math.max(0, uidnext - 1) };
      if (uidnext - 1 <= b.last) return { uidvalidity, mails: [] };
      const out = [];
      for await (const m of c.fetch(`${b.last + 1}:*`, { uid: true, source: { start: 0, maxLength: PREVIEW } }, { uid: true })) {
        if (m.uid <= b.last) continue;
        out.push({ uid: m.uid, ...lite(await simpleParser(m.source), false) });
        if (out.length >= 10) break;
      }
      out.sort((x, y) => x.uid - y.uid);
      return { uidvalidity, mails: out };
    });

    case 'list': return imap(b, async (c) => {
      await c.mailboxOpen('INBOX', { readOnly: true });
      let q;
      if (b.box === 'search' && b.q) q = { or: [{ from: b.q }, { subject: b.q }, { body: b.q }] };
      else if (b.box === 'unread') q = { seen: false };
      else if (b.before) q = { uid: `1:${b.before - 1}` };
      else q = { all: true };
      const uids = ((await c.search(q, { uid: true })) || []).sort((x, y) => x - y).slice(-(b.limit || 30));
      if (!uids.length) return { rows: [] };
      const rows = [];
      for await (const m of c.fetch(uids.join(','), { uid: true, envelope: true, flags: true }, { uid: true })) {
        const f = m.envelope.from?.[0] || {};
        rows.push({ uid: m.uid, from: f.name || f.address || '?', email: f.address || '', subject: m.envelope.subject || '(no subject)',
          date: m.envelope.date ? new Date(m.envelope.date).toISOString() : null, unseen: !m.flags.has('\\Seen'), answered: m.flags.has('\\Answered') });
      }
      return { rows: rows.sort((x, y) => y.uid - x.uid) };
    });

    case 'get': return imap(b, async (c) => {
      await c.mailboxOpen('INBOX', { readOnly: !b.markRead });
      const m = await c.fetchOne(String(b.uid), { uid: true, source: b.full ? true : { start: 0, maxLength: PREVIEW } }, { uid: true });
      if (!m || !m.source) return { notFound: true };
      if (b.markRead) await c.messageFlagsAdd(String(b.uid), ['\\Seen'], { uid: true });
      return { mail: lite(await simpleParser(m.source), !!b.full) };
    });

    case 'flag': return imap(b, async (c) => {
      await c.mailboxOpen('INBOX');
      if (b.add) await c.messageFlagsAdd(String(b.uid), [b.flag], { uid: true });
      else await c.messageFlagsRemove(String(b.uid), [b.flag], { uid: true });
      return { ok: true };
    });

    case 'trash': return imap(b, async (c) => {
      const trash = await special(c, '\\Trash', ['trash', 'inbox.trash', 'deleted', 'deleted items']);
      await c.mailboxOpen('INBOX');
      if (trash) await c.messageMove(String(b.uid), trash, { uid: true });
      else await c.messageDelete(String(b.uid), { uid: true });
      return { ok: true };
    });

    case 'files': return imap(b, async (c) => {
      await c.mailboxOpen('INBOX', { readOnly: true });
      const m = await c.fetchOne(String(b.uid), { uid: true, source: true }, { uid: true });
      if (!m) return { sent: 0 };
      const p = await simpleParser(m.source);
      let sent = 0;
      for (const a of p.attachments || []) {
        if (a.contentDisposition === 'inline' && !a.filename) continue;
        const fd = new FormData();
        fd.append('chat_id', String(b.chat));
        fd.append('caption', `📎 from “${p.subject || ''}”`.slice(0, 1000));
        fd.append('document', new Blob([a.content]), a.filename || 'attachment');
        const r = await fetch(`https://api.telegram.org/bot${b.token}/sendDocument`, { method: 'POST', body: fd });
        if (r.ok) sent++;
      }
      return { sent };
    });

    case 'send': {
      const t = nodemailer.createTransport({ host: SMTP_HOST, port: 465, secure: true, auth: { user: b.user, pass: b.pass } });
      await t.sendMail({ envelope: { from: b.user, to: b.rcpts }, raw: b.raw });
      let saved = false;
      try {
        await imap(b, async (c) => {
          const sent = await special(c, '\\Sent', ['sent', 'inbox.sent', 'sent items', 'sent messages']);
          if (sent) { await c.append(sent, b.raw, ['\\Seen']); saved = true; }
          if (b.answeredUid) { await c.mailboxOpen('INBOX'); await c.messageFlagsAdd(String(b.answeredUid), ['\\Seen', '\\Answered'], { uid: true }); }
        });
      } catch {}
      return { ok: true, saved };
    }
  }
  throw new Error('unknown op');
}
