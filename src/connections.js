// Connections: every outside service a feature can use,
// connected and tested in one place by an admin (Admin settings > Connections).
//
// Each connection has Connect (its settings and keys, checked live before they are kept), a live
// test, and the feature it turns on. Keys are sealed with the app's master key (secretbox.js) and
// never shown again: the page only says a key is saved. A feature whose connection is missing stays
// off and says what it needs. The agent's own link (address and key) is kept the same way, under
// Admin settings > Agents, with the test its adapter gives.
//
// Installs from before this kept these keys in the server's env file. At start-up any connection not
// yet in the database is filled from the env names below, once, so nothing stops working; after that
// the database is what counts and the env lines can go.
import { SMTP_SECURITY, fromOf, mailBody, transportOf } from './mail.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { boundedFetch } from './outbound.js';
import { keyStrengthBits } from './secretbox.js';
import { trimSlashes } from './slashes.js';

// The voice token opens the voice API (every task's conversation, sending and approving), so it
// must be at least 32 random characters (128 bits or more by keyStrengthBits' cautious count), and
// it goes into a raw HTTP header, so no control characters. Null when it is fine.
export const VOICE_TOKEN_MIN = 32;
export const hasControl = (s) => [...String(s ?? '')].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
// A call's provider rate: a plain amount of US dollars, e.g. 0.0078.
export function ratePerUnitProblem(v) {
  const t = String(v ?? '').trim().replace(/^\$/, '');
  return /^\d+(\.\d+)?$/.test(t) && Number(t) < 100 ? '' : 'Enter the cost as a plain number of US dollars, e.g. 0.0078.';
}

export function voiceTokenProblem(token) {
  const t = String(token ?? '');
  if (hasControl(t)) return "The voice token can't hold control characters (line breaks, tabs): copy it again without them.";
  if (t.length < VOICE_TOKEN_MIN || keyStrengthBits(t) < 128) return `The voice token must be at least ${VOICE_TOKEN_MIN} random characters, e.g. the output of \`openssl rand -hex 32\` (voice/setup.sh makes one). A shorter or guessable one is refused: it opens every task's conversation to the voice API.`;
  return null;
}

export const CONNECTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS connections (
  key TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL DEFAULT 1,
  settings TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  connected_by INTEGER,
  connected_at INTEGER,
  how TEXT NOT NULL DEFAULT 'page',
  tested_at INTEGER,
  test_ok INTEGER,
  test_message TEXT,
  updated_at INTEGER NOT NULL
);
`;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const trimSlash = trimSlashes; // slashes.js: linear, not /\/+$/
const validUrl = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:';
  } catch {
    return false;
  }
};
// A short reason from a failed fetch: the network code when there is one.
const why = (e) => e?.cause?.code || e?.cause?.message || e?.message || String(e);

// A tiny WAV of silence: enough for a speech-to-text service to answer, without saying anything.
export function silentWav(ms = 300, rate = 16000) {
  const n = Math.round((rate * ms) / 1000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  return b;
}

// The Agent's files connection's folders: one per line (or colon-separated, as FILES_ROOTS was).
export const rootsOf = (s) =>
  String(s || '')
    .split(/[\n:]/)
    .map((r) => r.trim())
    .filter(Boolean);
export const expandHome = (p) => String(p || '').replace(/^~(?=\/|$)/, os.homedir());

// The ways voice notes can be typed up: how each is asked and how its answer reads. request() resolves
// { ok, status, text, error }; where() names it for messages; by() is what the agent is told typed it up.
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return String(u || '');
  }
};
const termsOf = (words) =>
  String(words || '')
    .split(/[,\n]/)
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, 50);
async function answer(r, read) {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, status: r.status, error: String(j.error?.message || j.err_msg || j.error || j.message || '').slice(0, 200) };
  return { ok: true, status: r.status, text: String(read(j) || '').replace(/\s+/g, ' ').trim() };
}
export const TRANSCRIBE_PROVIDERS = [
  {
    key: 'local',
    label: 'Your own Whisper (on your server)',
    where: (cfg) => `the Whisper service at ${hostOf(cfg.url)}`,
    by: () => "TechTeamUp's own Whisper",
    async request(cfg, audio, { fetchImpl = fetch, timeoutMs }) {
      const u = new URL('/transcribe', trimSlash(cfg.url));
      if (cfg.language) u.searchParams.set('language', cfg.language);
      if (cfg.words) u.searchParams.set('prompt', String(cfg.words).slice(0, 800));
      const r = await fetchImpl(u, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': audio.mime || 'application/octet-stream' }, body: audio.body, signal: AbortSignal.timeout(timeoutMs) });
      return answer(r, (j) => j.text);
    },
    health: (cfg) => ({ url: new URL('/health', trimSlash(cfg.url)) }),
  },
  {
    key: 'openai',
    label: 'Hosted, OpenAI-style API (OpenAI, Groq and others)',
    where: (cfg) => hostOf(cfg.api_url || 'https://api.openai.com/v1'),
    by: (cfg) => `${hostOf(cfg.api_url || 'https://api.openai.com/v1')} speech-to-text`,
    async request(cfg, audio, { fetchImpl = fetch, timeoutMs }) {
      const form = new FormData();
      form.append('file', new Blob([audio.body], { type: audio.mime || 'application/octet-stream' }), audio.name || 'voice-note.webm');
      form.append('model', cfg.model || 'whisper-1');
      form.append('response_format', 'json');
      if (cfg.language) form.append('language', cfg.language);
      if (cfg.words) form.append('prompt', String(cfg.words).slice(0, 800));
      const r = await fetchImpl(`${trimSlash(cfg.api_url || 'https://api.openai.com/v1')}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${cfg.api_key}` }, body: form, signal: AbortSignal.timeout(timeoutMs) });
      return answer(r, (j) => j.text);
    },
    health: (cfg) => ({ url: `${trimSlash(cfg.api_url || 'https://api.openai.com/v1')}/models`, headers: { authorization: `Bearer ${cfg.api_key}` } }),
  },
  {
    key: 'deepgram',
    label: 'Hosted, Deepgram',
    where: (cfg) => `Deepgram (${hostOf(cfg.dg_url || 'https://api.deepgram.com')})`,
    by: () => 'Deepgram speech-to-text',
    async request(cfg, audio, { fetchImpl = fetch, timeoutMs }) {
      const u = new URL('/v1/listen', trimSlash(cfg.dg_url || 'https://api.deepgram.com'));
      u.searchParams.set('model', 'nova-3');
      u.searchParams.set('smart_format', 'true');
      u.searchParams.set('language', cfg.language || 'en');
      for (const t of termsOf(cfg.words)) u.searchParams.append('keyterm', t);
      const r = await fetchImpl(u, { method: 'POST', headers: { authorization: `Token ${cfg.dg_key}`, 'content-type': audio.mime || 'application/octet-stream' }, body: audio.body, signal: AbortSignal.timeout(timeoutMs) });
      return answer(r, (j) => j.results?.channels?.[0]?.alternatives?.[0]?.transcript);
    },
    health: (cfg) => ({ url: new URL('/v1/projects', trimSlash(cfg.dg_url || 'https://api.deepgram.com')), headers: { authorization: `Token ${cfg.dg_key}` } }),
  },
];
// A connection saved before there was a choice is the own Whisper service.
export const transcribeProvider = (cfg) => TRANSCRIBE_PROVIDERS.find((p) => p.key === (cfg?.provider || 'local')) || TRANSCRIBE_PROVIDERS[0];

// The outside services TechTeamUp can use today. A new one is one more entry here (and the feature
// reads it with connections.config(key)); https://techteamup.com/docs/settings-and-connections/ explains each part.
//   fields: what Connect asks for. secret = sealed and never shown again; blank keeps the saved one.
//   env: env names an older install kept it under (read once at start-up).
//   test(cfg, ctx): a live check of exactly what is saved; { ok, message }.
export const SERVICES = [
  {
    key: 'telegram',
    name: 'Telegram alerts',
    gives: 'Alerts by Telegram, for each person who adds their Telegram chat in My settings: as well as app notifications, or only when those have not reached them lately.',
    needs: 'a Telegram bot token from @BotFather',
    fields: [{ name: 'bot_token', label: 'Bot token', secret: true, required: true, placeholder: '123456789:ABC...', help: 'Make a bot with @BotFather in Telegram and paste the token it gives you. Each person then messages the bot once and adds their chat ID in My settings.' }],
    env: { bot_token: ['TELEGRAM_BOT_TOKEN'] },
    // chat: the admin testing it from the page (their own chat, '' when they have none); undefined
    // when the app tests it itself (start-up), which never messages anyone.
    async test(cfg, { fetchImpl = fetch, chat } = {}) {
      try {
        const r = await fetchImpl(`https://api.telegram.org/bot${cfg.bot_token}/getMe`, { signal: AbortSignal.timeout(15_000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) return { ok: false, message: r.status === 401 || r.status === 404 ? 'Telegram did not accept that bot token.' : `Telegram answered ${r.status}.` };
        const bot = j.result?.username ? `@${j.result.username}` : 'the bot';
        if (chat === undefined) return { ok: true, message: `Connected to ${bot}.` };
        if (!chat) return { ok: true, message: `Connected to ${bot}. Add your Telegram chat ID in My settings, then test again to get a test message.` };
        const s = await fetchImpl(`https://api.telegram.org/bot${cfg.bot_token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, text: 'TechTeamUp: Telegram alerts work.', disable_web_page_preview: true }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!s.ok) return { ok: false, message: `Connected to ${bot}, but it could not message your chat (${s.status}). Message the bot once in Telegram, then test again.` };
        return { ok: true, message: `Connected to ${bot}. A test message went to your Telegram.` };
      } catch (e) {
        return { ok: false, message: `Could not reach Telegram (${why(e)}).` };
      }
    },
  },
  {
    key: 'email',
    name: 'Email',
    docs: 'https://techteamup.com/docs/settings-and-connections/#email',
    gives: "Email from the app: alerts by email for anyone who wants them, Forgot password on the sign-in page, and invites that let new people set their own password. Without it nothing is emailed: people get alerts in the app and by Telegram, and an admin sets passwords.",
    needs: "an email account's SMTP settings (your mail provider's, or a sending service such as Amazon SES, Postmark or Brevo)",
    fields: [
      { name: 'host', label: 'Mail server address', where: true, required: true, placeholder: 'smtp.example.com', help: "Your provider's SMTP server, e.g. smtp.gmail.com, smtp.office365.com or email-smtp.eu-west-1.amazonaws.com." },
      { name: 'port', label: 'Port', default: '587', placeholder: '587', help: '587 for STARTTLS, 465 for TLS from the start.' },
      { name: 'security', label: 'Encryption', type: 'select', default: 'starttls', options: SMTP_SECURITY },
      { name: 'username', label: 'Username', placeholder: 'you@example.com', help: "Often the mailbox's own address. Leave blank for a relay that needs no sign-in." },
      { name: 'password', label: 'Password', secret: true, help: 'The SMTP password or app password (Gmail and Microsoft 365 need an app password when two-step sign-in is on).' },
      { name: 'from', label: 'Send from', required: true, placeholder: 'tasks@example.com', help: 'The address emails come from. Your provider must allow sending from it.', check: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim()) ? '' : 'Send from must be an email address.') },
      { name: 'from_name', label: 'Sender name', default: 'TechTeamUp', placeholder: 'TechTeamUp' },
    ],
    env: { host: ['SMTP_HOST'], port: ['SMTP_PORT'], security: ['SMTP_SECURITY'], username: ['SMTP_USER'], password: ['SMTP_PASS'], from: ['SMTP_FROM'], from_name: ['SMTP_FROM_NAME'] },
    // Signs in to the mail server, then (with the admin's own address) sends them a test email.
    async test(cfg, { smtp, to = '' } = {}) {
      const t = transportOf(cfg, smtp);
      try {
        await t.verify();
      } catch (e) {
        const m = String(e.message || e);
        if (e.code === 'EAUTH' || /auth|535|534|credentials/i.test(m)) return { ok: false, message: `${cfg.host} did not accept that username and password (${m.slice(0, 120)}).` };
        if (/ENOTFOUND|EAI_AGAIN|EDNS/.test(`${e.code} ${m}`)) return { ok: false, message: `Could not find a mail server called ${cfg.host}.` };
        if (/ECONNREFUSED|ETIMEDOUT|ESOCKET|ECONNECTION|timeout/i.test(`${e.code} ${m}`)) return { ok: false, message: `Could not reach ${cfg.host} on port ${Number(cfg.port) || 587} (${m.slice(0, 120)}). Check the port and encryption.` };
        return { ok: false, message: `${cfg.host} refused the connection (${m.slice(0, 160)}).` };
      } finally {
        t.close?.();
      }
      if (!to) return { ok: true, message: `Signed in to ${cfg.host}.` };
      const t2 = transportOf(cfg, smtp);
      try {
        const body = mailBody({ heading: 'Email from TechTeamUp works', lines: ['This is the test from Admin settings, Connections. Alerts, password resets and invites will come from this address.'] });
        await t2.sendMail({ from: fromOf(cfg), to, subject: 'TechTeamUp test email', ...body });
        return { ok: true, message: `Signed in to ${cfg.host} and sent a test email to ${to}.` };
      } catch (e) {
        return { ok: false, message: `Signed in to ${cfg.host}, but it would not send from ${cfg.from} (${String(e.message || e).slice(0, 160)}).` };
      } finally {
        t2.close?.();
      }
    },
  },
  {
    key: 'files',
    name: "Agent's files",
    docs: 'https://techteamup.com/docs/settings-and-connections/#agents-files',
    gives: 'Pictures, videos and documents your agent makes or names on its machine show in its tasks, with previews and the picture strip at the top of a task. Without it, a file the agent names shows as its path, and files people upload work as usual.',
    needs: 'the folders your agent writes files in, on this machine or on its own machine over SSH',
    fields: [
      { name: 'provider', label: 'Where the agent runs', type: 'select', default: 'local', options: [['local', 'On this machine'], ['ssh', 'On another machine, over SSH']] },
      { name: 'roots', label: 'Folders', when: { provider: ['local'] }, required: true, type: 'textarea', placeholder: '/home/agent/work', help: 'The folders the agent writes files in, one per line. Only pictures, videos and documents under them are shown, never hidden files.' },
      { name: 'host', label: 'SSH login', when: { provider: ['ssh'] }, required: true, placeholder: 'agent@agent-host', help: "The user and machine the agent runs as and on." },
      { name: 'key', label: 'Key file', when: { provider: ['ssh'] }, required: true, placeholder: '~/.ssh/techteamup_files', help: "A key on this server whose public half is allowed on the agent's machine only to run scripts/files-forced-command.py (the docs show the line)." },
    ],
    env: { provider: ['FILES_PROVIDER'], roots: ['FILES_ROOTS'], host: ['FILES_SSH_HOST'], key: ['FILES_SSH_KEY'] },
    async test(cfg, { protect = [] } = {}) {
      const { filesFetcherOf } = await import('./files.js');
      if (cfg.provider !== 'ssh') {
        const roots = rootsOf(cfg.roots);
        // Never the whole disk, nor a folder holding the app itself, its database or its keys: a
        // folder given here is readable through the app by anyone who can see the agent's tasks.
        const real = (x) => {
          try {
            return fs.realpathSync(path.resolve(expandHome(x)));
          } catch {
            return path.resolve(expandHome(x));
          }
        };
        const holds = roots.find((r) => real(r) === '/' || protect.some((x) => x && (real(x) + path.sep).startsWith(real(r) + path.sep)));
        if (holds) return { ok: false, message: `${holds} holds ${real(holds) === '/' ? 'everything on this server' : "the app's own files (its database or keys)"}: give the folders the agent writes its files in.` };
        const bad = roots.filter((r) => {
          try {
            return !fs.statSync(r).isDirectory() || (fs.accessSync(r, fs.constants.R_OK), false);
          } catch {
            return true;
          }
        });
        if (bad.length) return { ok: false, message: `This server can't read ${bad.join(', ')}: give folders that exist on the machine the app runs on.` };
        return { ok: true, message: `Reading files under ${roots.join(', ')}.` };
      }
      const keyPath = expandHome(cfg.key);
      if (!fs.existsSync(keyPath)) return { ok: false, message: `There is no key file at ${cfg.key} on this server.` };
      // A file that can't be there: the forced command answering 'not there' or 'not allowed' proves
      // the login, the key and the script all work.
      const st = await filesFetcherOf(cfg).stat('/techteamup-connection-test/missing.png');
      if (st.error === 'missing' || st.error === 'denied') return { ok: true, message: `Signed in to ${cfg.host} and its file script answered.` };
      if (st.error === 'usage') return { ok: false, message: `Signed in to ${cfg.host}, but the key doesn't run files-forced-command.py (it answered as something else). Check the authorized_keys line.` };
      return { ok: false, message: `Could not reach ${cfg.host} with that key (${st.detail || st.error || 'no answer'}).` };
    },
  },
  {
    key: 'voice',
    name: 'Voice calls',
    docs: 'https://techteamup.com/docs/settings-and-connections/#voice-calls',
    gives: 'A Call button on every task and at the top of every page: talk to the agent and it does the work while you are on the call. Until it is connected the Call buttons show dimmed and say how to set calls up.',
    needs: 'the voice service that comes with TechTeamUp, set up on your server with a Claude login or an Anthropic API key',
    fields: [
      { name: 'url', label: 'Voice service address', required: true, placeholder: 'http://127.0.0.1:3142', help: 'The voice service that comes with TechTeamUp (voice/), running beside the app on your server.' },
      { name: 'token', label: 'Voice service token', secret: true, required: true, help: 'The VOICE_TOKEN the voice service was started with: at least 32 random characters (openssl rand -hex 32).', check: voiceTokenProblem },
      { name: 'stt_per_min', label: 'Speech-to-text cost per minute (USD)', placeholder: '0.0078', help: 'What your speech-to-text service charges for each minute of audio it hears, so every call shows what it really cost. Empty = Deepgram Flux list price ($0.0065 plus $0.0013 for key terms). Not used when the voice service types speech up on your own server.', check: ratePerUnitProblem },
      { name: 'tts_per_1k', label: 'Voice cost per 1,000 characters (USD)', placeholder: '0.04', help: 'What your voice service charges for every 1,000 characters it speaks. Empty = ElevenLabs Flash list price. On a monthly plan, work it out from the plan: price per credit times the credits ElevenLabs takes per character (each reply shows it in its character-cost header). Not used when the voice is made on your own server.', check: ratePerUnitProblem },
    ],
    env: { url: ['VOICE_URL'], token: ['VOICE_TOKEN'] },
    async test(cfg, { fetchImpl = fetch } = {}) {
      const base = trimSlash(cfg.url);
      try {
        const h = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(8000) });
        const j = await h.json().catch(() => ({}));
        if (!h.ok || !j.ok) return { ok: false, message: `The voice service answered ${h.status} on /health.` };
        // A request with the token that is not a call: 401 = wrong token; anything else got past the check.
        const t = await fetchImpl(`${base}/call`, { headers: { 'X-Voice-Token': cfg.token }, signal: AbortSignal.timeout(8000) });
        if (t.status === 401) return { ok: false, message: 'The voice service is up but did not accept that token.' };
        // A service that reports how it reaches its model (since it could use an API key): none = every
        // call would fail at its first answer.
        if (j.model_access === 'none') return { ok: false, message: 'The voice service is up but has no model to talk with: give it a Claude login (CLAUDE_CREDENTIALS) or an ANTHROPIC_API_KEY in its env file, then restart it.' };
        return { ok: true, message: `Voice service up${j.voice ? `: voice ${j.voice}` : ''}${j.hearing ? `, hearing ${j.hearing}` : ''}${j.model_access ? `, model ${j.model} through ${j.model_access}` : ''}.` };
      } catch (e) {
        return { ok: false, message: `Could not reach the voice service at ${base} (${why(e)}).` };
      }
    },
  },
  {
    key: 'transcribe',
    name: 'Voice notes typed up',
    docs: 'https://techteamup.com/docs/settings-and-connections/#voice-notes-typed-up',
    gives: 'Voice notes recorded in the app are typed up, so the agent reads what was said and the words show under each note. Without it, voice notes still go to the agent as audio.',
    needs: 'a speech-to-text service: your own Whisper (comes with TechTeamUp) or a hosted one with your API key',
    // Three ways to type notes up (src/transcribe.js speaks each): the Whisper service that comes with
    // TechTeamUp, run on your own server; any hosted service with the OpenAI-style transcription API
    // (OpenAI, Groq, a self-hosted speaches or LocalAI); or Deepgram. Each keeps its own fields, so a
    // key given for one is never sent to another.
    fields: [
      { name: 'provider', label: 'Speech-to-text', type: 'select', default: 'local', options: TRANSCRIBE_PROVIDERS.map((p) => [p.key, p.label]) },
      { name: 'url', label: 'Whisper service address', when: { provider: ['local'] }, required: true, placeholder: 'http://127.0.0.1:3141', help: 'The Whisper service that comes with TechTeamUp (transcribe/), running on your own server. It needs no GPU.' },
      { name: 'token', label: 'Whisper service token', when: { provider: ['local'] }, secret: true, required: true, help: 'The TRANSCRIBE_TOKEN the service was started with.' },
      { name: 'api_url', label: 'API address', when: { provider: ['openai'] }, required: true, default: 'https://api.openai.com/v1', placeholder: 'https://api.openai.com/v1', help: 'Any service with the OpenAI-style transcription API, e.g. https://api.groq.com/openai/v1 for Groq.' },
      { name: 'api_key', label: 'API key', when: { provider: ['openai'] }, secret: true, required: true, help: "Your own key from that service. It pays for what it types up, at the service's price." },
      { name: 'model', label: 'Model', when: { provider: ['openai'] }, default: 'whisper-1', placeholder: 'whisper-1', help: 'whisper-1 at OpenAI, whisper-large-v3-turbo at Groq.' },
      { name: 'dg_url', label: 'Deepgram address', when: { provider: ['deepgram'] }, required: true, default: 'https://api.deepgram.com', placeholder: 'https://api.deepgram.com', help: 'https://api.eu.deepgram.com keeps the audio in the EU.' },
      { name: 'dg_key', label: 'Deepgram API key', when: { provider: ['deepgram'] }, secret: true, required: true, help: 'Your own key from console.deepgram.com.' },
      { name: 'language', label: 'Language', placeholder: 'en', default: 'en', help: 'Two-letter code of the language spoken (en when left blank).' },
      { name: 'words', label: 'Names and words to expect', type: 'textarea', help: 'Names, brands and terms it should spell right, separated by commas.' },
    ],
    env: { url: ['TRANSCRIBE_URL'], token: ['TRANSCRIBE_TOKEN'], language: ['TRANSCRIBE_LANGUAGE'], words: ['TRANSCRIBE_WORDS'] },
    async test(cfg, { fetchImpl = fetch } = {}) {
      const p = transcribeProvider(cfg);
      // A sentence starts with a capital, a host name stays as it is.
      const where = (c) => p.where(c).replace(/^the /, 'The ');
      try {
        const r = await p.request(cfg, { body: silentWav(), mime: 'audio/wav', name: 'test.wav' }, { fetchImpl, timeoutMs: 60_000 });
        if (r.status === 401 || r.status === 403) return { ok: false, message: `${where(cfg)} is up but did not accept that ${p.key === 'local' ? 'token' : 'key'}.` };
        if (r.status === 404 && p.key === 'openai') return { ok: false, message: `${where(cfg)} has no transcription API at that address (404). Check the address ends where its /audio/transcriptions starts, e.g. /v1.` };
        if (!r.ok) return { ok: false, message: `${where(cfg)} answered ${r.status}${r.error ? `: ${r.error}` : ''}.` };
        let model = '';
        if (p.key === 'local') model = await fetchImpl(new URL('/health', trimSlash(cfg.url)), { signal: AbortSignal.timeout(8000) }).then((x) => x.json()).then((j) => j.model || '').catch(() => '');
        else model = p.key === 'openai' ? cfg.model || 'whisper-1' : 'nova-3';
        return { ok: true, message: `${where(cfg)} typed up a test recording${model ? ` with ${model}` : ''}.` };
      } catch (e) {
        return { ok: false, message: `Could not reach ${p.where(cfg)} (${why(e)}).` };
      }
    },
  },
];

// The agent's link is a connection too, kept under 'agent:<agents.key>' and shown on the Agents page.
// Its fields and test come from the adapter (adapter.connection); without one, the agent is set up in
// the env file only.
export const agentKey = (agentKeyName = 'main') => `agent:${agentKeyName}`;

// A field shown only for some choices (when: { provider: ['openai'] }): does it apply to what was
// entered? A choice left blank counts as its default.
export function applies(def, f, input) {
  if (!f.when) return true;
  return Object.entries(f.when).every(([name, values]) => {
    const g = def.fields.find((x) => x.name === name);
    const v = String(input?.[name] ?? '').trim() || g?.default || '';
    return values.includes(v);
  });
}

// fetchImpl: every test's outbound calls; by default bounded (outbound.js: no redirects followed,
// time-limited, answers read up to 1 MB).
export function createConnections({ db, box, services = SERVICES, log = console, fetchImpl = (url, opts) => boundedFetch(url, opts), smtp = undefined, protect = [], now = Date.now }) {
  db.exec(CONNECTIONS_SCHEMA);
  const defs = new Map(services.map((s) => [s.key, s]));
  const cache = new Map();
  const listeners = new Set();
  const row = (key) => db.prepare('SELECT * FROM connections WHERE key = ?').get(key);
  const parse = (s) => {
    try {
      return JSON.parse(s || '{}');
    } catch {
      return {};
    }
  };

  function define(def) {
    defs.set(def.key, def);
    cache.delete(def.key);
  }
  const defOf = (key) => {
    const d = defs.get(key);
    if (!d) throw bad(`No connection called "${key}".`, 404);
    return d;
  };

  // The whole saved setting (keys included), or null when not connected. Read by the features.
  function config(key) {
    if (cache.has(key)) return cache.get(key);
    const r = row(key);
    let out = null;
    if (r) {
      try {
        out = { ...parse(r.settings), ...(r.secret ? box.open(r.secret) : {}) };
      } catch (e) {
        // Sealed with another master key (ENCRYPTION_KEY changed or encryption.key lost).
        log.error(`connection ${key}: its saved keys can't be read with this master key (${e.message}); connect it again`);
        out = null;
      }
    }
    cache.set(key, out);
    return out;
  }
  const on = (key) => !!config(key);

  // Split what was entered into settings (shown) and secrets (sealed). A blank secret keeps the one
  // saved, but only while the address stays the same: a saved key is never sent to a new address
  // (the test would hand it to whatever answers there), so a changed address needs it given again.
  // where: a field naming where keys go that isn't a web address (a mail server's host name).
  // A field holding several addresses (f.addresses splits it): one that was not there before.
  const SURE_MS = 10 * 60_000;
  const warned = new Map(); // key -> the change its admin was warned about
  const newAddress = (f, v, had) => f.addresses(v).some((u) => !f.addresses(had).includes(u));
  const isAddress = (f) => !f.secret && (f.where || /address$/i.test(f.label));
  function shape(def, input, before) {
    const settings = {};
    const secrets = {};
    const fields = def.fields.filter((f) => applies(def, f, input));
    const moved = !!before && fields.some((f) => (f.addresses ? newAddress(f, input?.[f.name], before[f.name]) : isAddress(f) && before[f.name] != null && trimSlash(input?.[f.name]) !== trimSlash(before[f.name])));
    for (const f of fields) {
      let v = input?.[f.name];
      v = v == null ? '' : String(v).trim();
      const kept = f.secret && !v && before?.[f.name];
      if (kept) {
        if (moved) throw bad(`${f.label} is needed again: the address changed, so the saved one is not sent to the new address.`);
        v = before[f.name];
      }
      // A field's own rule (the voice token's strength), for what is entered now; one already saved
      // and left as it is stays as it was.
      if (v && f.check && !(kept || (f.secret && before?.[f.name] === v))) {
        const why = f.check(v);
        if (why) throw bad(why);
      }
      if (!v && f.default) v = f.default;
      if (f.required && !v) throw bad(`${f.label} is needed.`);
      if (f.type === 'select' && !f.options.some(([k]) => k === v)) throw bad(`${f.label}: choose one of the options.`);
      if (v && /address$/i.test(f.label) && !f.where) {
        v = trimSlash(v);
        if (!validUrl(v)) throw bad(`${f.label} should be a web address starting http:// or https://.`);
      }
      if (v.length > 4000) throw bad(`${f.label} is too long.`);
      (f.secret ? secrets : settings)[f.name] = v;
    }
    return { settings, secrets };
  }

  function store(key, { settings, secrets }, { by = null, how = 'page', test = null } = {}) {
    const at = now();
    db.prepare(`INSERT INTO connections (key, settings, secret, connected_by, connected_at, how, tested_at, test_ok, test_message, updated_at)
      VALUES (@key, @settings, @secret, @by, @at, @how, @tested_at, @test_ok, @test_message, @at)
      ON CONFLICT(key) DO UPDATE SET settings = excluded.settings, secret = excluded.secret, connected_by = excluded.connected_by, connected_at = excluded.connected_at, how = excluded.how, tested_at = excluded.tested_at, test_ok = excluded.test_ok, test_message = excluded.test_message, updated_at = excluded.updated_at`).run({
      key,
      settings: JSON.stringify(settings),
      secret: Object.keys(secrets).length ? box.seal(secrets) : null,
      by,
      at,
      how,
      tested_at: test ? at : null,
      test_ok: test ? (test.ok ? 1 : 0) : null,
      test_message: test?.message || null,
    });
    cache.delete(key);
    changed(key);
  }

  function changed(key) {
    for (const fn of listeners) {
      try {
        fn(key, config(key));
      } catch (e) {
        log.error(`connection ${key} change: ${e.message}`);
      }
    }
  }

  async function runTest(def, cfg, ctx) {
    try {
      const r = await Promise.race([def.test(cfg, { fetchImpl, smtp, protect, ...ctx }), sleep(90_000, null, { ref: false }).then(() => ({ ok: false, message: 'The test took longer than 90 seconds.' }))]);
      return { ok: !!r?.ok, message: String(r?.message || (r?.ok ? 'Working.' : 'Not working.')).slice(0, 500) };
    } catch (e) {
      return { ok: false, message: `The test failed: ${e.message}`.slice(0, 500) };
    }
  }

  return {
    SERVICES: services,
    define,
    config,
    on,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // Connect (or change): checked live first; only a passing check is kept.
    async connect(key, input, { by = null, ctx = {} } = {}) {
      const def = defOf(key);
      const shaped = shape(def, input, config(key));
      const cfg = { ...shaped.settings, ...shaped.secrets };
      const test = def.test ? await runTest(def, cfg, ctx) : { ok: true, message: 'Saved.' };
      if (!test.ok) throw bad(test.message);
      // Something the change would cut off: said once, and the same change saved again goes through.
      const same = JSON.stringify(shaped.settings);
      const sure = warned.get(key)?.same === same && now() - warned.get(key).at < SURE_MS;
      const leaving = sure || !def.leaving || !config(key) ? '' : await def.leaving(cfg, config(key), { fetchImpl, ...ctx });
      if (leaving) {
        warned.set(key, { same, at: now() });
        throw bad(leaving);
      }
      warned.delete(key);
      store(key, shaped, { by, how: 'page', test });
      log.log(`connection ${key} connected${by ? ` by person ${by}` : ''}: ${test.message}`);
      return test;
    },
    // A live test of what is saved, recorded for the page.
    async test(key, ctx = {}) {
      const def = defOf(key);
      const cfg = config(key);
      if (!cfg) return { ok: false, message: `Not connected. It needs ${def.needs || 'connecting first'}.` };
      const r = def.test ? await runTest(def, cfg, ctx) : { ok: true, message: 'Saved.' };
      db.prepare('UPDATE connections SET tested_at = ?, test_ok = ?, test_message = ? WHERE key = ?').run(now(), r.ok ? 1 : 0, r.message, key);
      log.log(`connection ${key} test: ${r.ok ? 'ok' : 'failed'}: ${r.message}`);
      return r;
    },
    disconnect(key, { by = null } = {}) {
      defOf(key);
      const n = db.prepare('DELETE FROM connections WHERE key = ?').run(key).changes;
      cache.delete(key);
      // Its old env lines, if they are still there, don't bring it back at the next start.
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`connection_off:${key}`, '1');
      if (n) {
        log.log(`connection ${key} disconnected${by ? ` by person ${by}` : ''}`);
        changed(key);
      }
      return n > 0;
    },
    // What the page shows: never a key, only that one is saved.
    view(key) {
      const def = defOf(key);
      const r = row(key);
      const settings = r ? parse(r.settings) : {};
      const saved = r ? Object.keys(config(key) || {}) : [];
      return {
        key,
        name: def.name,
        gives: def.gives,
        docs: def.docs || '',
        // The agent runs on this machine (through its own software here) rather than behind an address.
        local: !!def.local,
        needs: def.needs,
        on: !!r && !!config(key),
        unreadable: !!r && !config(key),
        fields: def.fields.map((f) => ({ ...f, value: f.secret ? '' : settings[f.name] ?? '', saved: f.secret ? saved.includes(f.name) && !!config(key)?.[f.name] : undefined })),
        connected_at: r?.connected_at || null,
        connected_by: r?.connected_by ?? null,
        how: r?.how || null,
        tested_at: r?.tested_at || null,
        test_ok: r?.test_ok == null ? null : !!r.test_ok,
        test_message: r?.test_message || '',
      };
    },
    list(filter = (d) => !d.key.startsWith('agent:')) {
      return [...defs.values()].filter(filter).map((d) => this.view(d.key));
    },
    // Fill, once, any connection not yet in the database from an older install's env names. No live
    // test here (the service may still be starting); the Connections page tests it on demand.
    importEnv(env = process.env) {
      const moved = [];
      for (const def of defs.values()) {
        if (!def.env || row(def.key)) continue;
        const input = {};
        for (const [field, names] of Object.entries(def.env)) {
          const name = names.find((n) => env[n] != null && String(env[n]).trim() !== '');
          if (name) input[field] = env[name];
        }
        if (!def.fields.filter((f) => f.required && applies(def, f, input)).every((f) => input[f.name])) continue;
        if (db.prepare('SELECT 1 FROM meta WHERE key = ?').get(`connection_off:${def.key}`)) {
          log.log(`connection ${def.key}: its env lines are ignored, because it was disconnected in Admin settings. Connect it there`);
          continue;
        }
        try {
          store(def.key, shape(def, input, null), { how: 'env' });
          moved.push(def.key);
        } catch (e) {
          log.error(`connection ${def.key}: the env file's values could not be used (${e.message})`);
        }
      }
      if (moved.length) log.log(`connections moved from the env file into the database: ${moved.join(', ')} (those env lines can now go)`);
      return moved;
    },
  };
}
