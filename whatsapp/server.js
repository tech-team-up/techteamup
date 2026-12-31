// The WhatsApp reader: a small program of its own beside TechTeamUp. It alone holds the WhatsApp links. TechTeamUp
// asks it over 127.0.0.1 with a shared key (WHATSAPP_READER_KEY), and it has no call that sends anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLink } from './link.js';

const ACCOUNT = /^person-\d{1,9}$/;

export function createReader({ dir, key, baileys, logger, ...opts }) {
  if (String(key || '').length < 32) throw new Error('WHATSAPP_READER_KEY must be at least 32 characters.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const links = new Map();
  const at = (id) => path.join(dir, id);
  const link = (id, make = false) => {
    if (!links.has(id) && (make || fs.existsSync(at(id)))) links.set(id, createLink({ dir: at(id), baileys, logger, ...opts }));
    return links.get(id);
  };
  for (const id of fs.readdirSync(dir).filter((x) => ACCOUNT.test(x))) if (link(id).resumes()) link(id).start().catch((e) => logger.error({ err: e.message }, 'whatsapp start'));
  const sweep = setInterval(() => links.forEach((l) => l.sweep()), 60_000);
  sweep.unref();

  const want = crypto.createHash('sha256').update(`Bearer ${key}`).digest();
  const allowed = (h) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(h || '')).digest(), want);
  const body = async (req) => {
    let s = '';
    for await (const d of req) if ((s += d).length > 2_000_000) throw Object.assign(new Error('Too much at once.'), { status: 413 });
    return s ? JSON.parse(s) : {};
  };
  const OFF = { state: 'off', qr: null, why: '', linked: false, choosing: false };
  const server = http.createServer(async (req, res) => {
    const say = (status, x) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(x));
    try {
      if (!allowed(req.headers.authorization)) return say(401, { error: 'Not allowed.' });
      const [, id, what = ''] = req.url.split('?')[0].split('/');
      if (!ACCOUNT.test(id)) return say(404, { error: 'No such link.' });
      const go = `${req.method} ${what}`;
      if (go === 'GET ') return say(200, link(id)?.status() || OFF);
      if (go === 'POST link') {
        const l = link(id, true);
        if (l.status().state === 'off') await l.start({ fresh: true });
        return say(200, l.status());
      }
      const l = link(id);
      if (go === 'DELETE ') {
        const r = l ? await l.remove() : { told: true };
        links.delete(id);
        return say(200, r);
      }
      if (go === 'GET chats') return say(200, l?.chats({ all: true }) || []);
      if (go === 'GET reading') return say(200, l?.chats() || []);
      if (!l) return say(404, { error: 'Not linked.' });
      if (go === 'PUT chats') {
        l.choose((await body(req)).chats || []);
        return say(200, l.chats());
      }
      if (go === 'POST find') return say(200, l.find(await body(req)));
      if (go === 'POST check') return say(200, l.check(await body(req)));
      return say(404, { error: 'No such call.' });
    } catch (e) {
      if (!e.status) logger.error({ err: e.message }, 'whatsapp reader');
      return say(e.status || 500, { error: e.status ? e.message : 'The WhatsApp reader had a problem.' });
    }
  });
  server.on('close', () => {
    clearInterval(sweep);
    links.forEach((l) => l.stop());
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.umask(0o077);
  const [baileys, { default: pino }] = await Promise.all([import('@whiskeysockets/baileys'), import('pino')]);
  // Only this program's own lines are logged. Baileys' own can hold phone numbers, so it is given a silent log.
  const logger = pino({ level: 'warn' });
  const library = pino({ level: 'silent' });
  const server = createReader({ dir: process.env.WHATSAPP_READER_DIR || path.join(process.env.HOME, '.local/share/techteamup-whatsapp'), key: process.env.WHATSAPP_READER_KEY, baileys, logger, library });
  const port = Number(process.env.WHATSAPP_READER_PORT || 3147);
  server.listen(port, '127.0.0.1', () => console.log(`whatsapp reader on 127.0.0.1:${port}`));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => process.exit(0)) && server.closeAllConnections());
}
