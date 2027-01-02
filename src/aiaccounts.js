// AI accounts (Admin settings > AI accounts): an admin connects the agent's own Claude and ChatGPT
// accounts without a terminal. The install's command (AI_ACCOUNTS_COMMAND) drives the agent's own
// sign-in on the agent's server; for Hermes that is scripts/hermes-ai-accounts.py, which runs
// `hermes auth add/list/remove`. The person signs in on the provider's own page; a code they paste
// back, or an API key typed on the masked form, goes straight to that command's standard input and
// is never kept, logged or shown. What the app keeps is nothing at all: accounts are read from the
// agent each time, and a sign-in in progress lives only in this process's memory.
//
// The command is run with no shell, as `<command...> status | connect PROVIDER | key PROVIDER |
// remove PROVIDER ID`, and answers with one JSON object per line on its standard output
// (techteamup.com/docs/security/#ai-accounts). Without one set up the page says so and does nothing.
//
// Memory (optional): a command that also answers `memory status|start|finish|remove` lets an admin
// sign the agent's MEMORY in to ChatGPT on the same page, with a sign-in of its own (never the agent's,
// so the two don't sign each other out). OpenAI sends the browser to a local address that won't load;
// the person copies that address back and it goes to `memory finish` on standard input. A command
// that doesn't answer `memory status` (any other install) shows no memory section at all. Where several agents
// share one memory, its answer can also list the Anthropic API keys memory can run on, in the order it uses them
// (`keys: [{agent, id}]`, an id as `status` gives it, '' for one typed on Agent keys), and say it is still moving to
// another account (`changing`). The page then says what taking a key out does to memory before it is taken out.
import crypto from 'node:crypto';
import { endError } from './bridge.js';
import { spawn } from './spawner.js';
import { agentArgs } from './agentcommand.js';

export const AI_PROVIDERS = {
  anthropic: { name: 'Claude', signIn: 'Sign in with Claude', key: 'Anthropic API key', keyHint: 'sk-ant-…' },
  'openai-codex': { name: 'ChatGPT', signIn: 'Sign in with ChatGPT' },
  'openai-api': { name: 'OpenAI API', key: 'OpenAI API key', keyHint: 'sk-…' },
};
export const SIGN_IN_PROVIDERS = ['anthropic', 'openai-codex'];
export const KEY_PROVIDERS = ['anthropic', 'openai-api'];
// Only links to the providers' own sign-in pages are ever shown.
const LINKS = { anthropic: /^https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9._~%&=+-]+$/, 'openai-codex': /^https:\/\/auth\.openai\.com\/codex\/device$/ };
const DEVICE_CODE = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/;
// Memory: only OpenAI's own authorise page is ever shown, and only the local address its sign-in
// sends the browser to is taken back.
const MEMORY_LINK = /^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?[A-Za-z0-9._~%&=+-]{20,6000}$/;
export const MEMORY_RETURN = /^http:\/\/(127\.0\.0\.1|localhost):1455\/auth\/callback\?[A-Za-z0-9._~%&=+/:@-]{10,6000}$/;
export const MEMORY_STATES = ['chatgpt', 'anthropic', 'none'];
// What disconnecting an agent's Claude key does to memory: null when memory doesn't run on it, else the key memory
// moves to ({ agent, id }), or next: null when none is left and memory goes off.
// guess: the command doesn't say which keys memory uses, so it is the app's own reading.
// An account row's id as memory's list of keys names it: '' for the one key in the agent's settings (typed on Agent keys),
// which both pages show.
export const SETTINGS_KEY = 'ANTHROPIC_API_KEY';
// The settings an agent can take its own AI account from: every name Hermes' providers register for one (api_key_env_vars).
export const AI_KEYS = `ACTUAL_API_KEY AI_GATEWAY_API_KEY ALIBABA_CODING_PLAN_API_KEY ALIBABA_CODING_PLAN_CN_API_KEY ALIBABA_TOKEN_PLAN_API_KEY
  ALIBABA_TOKEN_PLAN_CN_API_KEY ANTHROPIC_API_KEY ANTHROPIC_TOKEN ARCEEAI_API_KEY AZURE_FOUNDRY_API_KEY CLAUDE_CODE_OAUTH_TOKEN
  COMMANDCODE_API_KEY DASHSCOPE_API_KEY DEEPINFRA_API_KEY DEEPSEEK_API_KEY FIREWORKS_API_KEY GEMINI_API_KEY GLM_API_KEY GMI_API_KEY
  GOOGLE_API_KEY HF_TOKEN KILOCODE_API_KEY KIMI_API_KEY KIMI_CN_API_KEY KIMI_CODING_API_KEY LM_API_KEY META_API_KEY META_MODEL_API_KEY
  MINIMAX_API_KEY MINIMAX_CN_API_KEY MODEL_API_KEY NEBIUS_API_KEY NEBIUS_TOKEN_FACTORY_API_KEY NOVITA_API_KEY NVIDIA_API_KEY
  OLLAMA_API_KEY OPENAI_API_KEY OPENCODE_GO_API_KEY OPENCODE_ZEN_API_KEY OPENROUTER_API_KEY RAMP_ROUTER_API_KEY ROUTER_API_KEY
  STEPFUN_API_KEY TOKENHUB_API_KEY TOKENPLAN_API_KEY UPSTAGE_API_KEY XAI_API_KEY XIAOMI_API_KEY ZAI_API_KEY Z_AI_API_KEY`.split(/\s+/);
export const memoryId = (a) => (a.fromSettings && a.label === SETTINGS_KEY ? '' : a.id);
// For a command that doesn't list the keys memory can run on: the main agent's own.
export const keysFrom = (accounts) => (accounts?.anthropic || []).filter((a) => a.kind === 'api_key').map((a) => ({ agent: 'main', id: memoryId(a) }));
export function memoryWithout(memory, agent, id) {
  if (memory?.state !== 'anthropic') return null;
  const [now, next = null] = memory.keys || [];
  return now?.agent === agent && now.id === id ? { next, guess: !!memory.guess } : null;
}
export const PASTED_CODE = /^[A-Za-z0-9_-]{8,400}(#[A-Za-z0-9_-]{8,200})?$/;
const VALUE_MAX = 8192;
const STATUS_TIMEOUT_MS = 90_000;
const START_TIMEOUT_MS = 90_000;
const FINISH_TIMEOUT_MS = 150_000;
export const SIGN_IN_MS = 15 * 60_000;
const OUT_MAX = 64 * 1024;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
export const commandArgv = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean);

// What the command runs with: the app's own PATH, HOME and USER (as Agent keys' delivery command), nothing else.
const commandEnv = () => ({ PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.USER ? { USER: process.env.USER } : {}) });

// Runs the command and reads its JSON lines. onEvent sees each one as it arrives. Its standard error
// is never read, so nothing the agent's tooling prints can reach a page or the app's log. `end` is how
// it ended, for bridge.js to tell the app's own stop from a fault.
function runCommand(argv, args, { input = null, keepOpen = false, onEvent = () => {}, timeoutMs }) {
  let child;
  const events = [];
  const done = new Promise((resolve) => {
    let buf = '';
    let size = 0;
    let finished = false;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ...r, events });
    };
    try {
      child = spawn(argv[0], [...argv.slice(1), ...args], { stdio: ['pipe', 'pipe', 'ignore'], env: commandEnv() });
    } catch (e) {
      return finish({ code: null, why: `the AI accounts command could not start (${e.code || 'error'})`, end: { error: e } });
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref?.();
      finish({ code: null, why: 'the AI accounts command took too long', end: { timedOut: true } });
    }, timeoutMs);
    child.on('error', (e) => finish({ code: null, why: e.helperGone ? 'the AI accounts command was cut off' : `the AI accounts command could not start (${e.code || 'error'})`, end: { error: e } }));
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > OUT_MAX) return child.kill('SIGTERM');
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev && typeof ev === 'object') {
          events.push(ev);
          onEvent(ev);
        }
      }
    });
    child.on('close', (code, signal) => finish({ code, end: { code, signal } }));
    child.stdin.on('error', () => {});
    // One line in at most (a key, or later a code), then the input closes, so the command never waits on it.
    if (input != null) child.stdin.end(`${input}\n`);
    else if (!keepOpen) child.stdin.end();
  });
  return { child, done };
}

const lastFailure = (r) => [...r.events].reverse().find((e) => e.event === 'failed')?.why;
const said = (r, fallback) => {
  const why = lastFailure(r);
  return typeof why === 'string' && why.length < 300 ? why : fallback;
};

// agent: the added agent it is for (agentcommand.js); the main agent's otherwise.
export function createAiAccounts({ command = null, agent = null, log = console, now = () => Date.now(), timeouts = {} } = {}) {
  const base = Array.isArray(command) ? command : commandArgv(command);
  const argv = base.length ? [...base, ...agentArgs(agent)] : base;
  const configured = () => argv.length > 0;
  const t = { status: STATUS_TIMEOUT_MS, start: START_TIMEOUT_MS, finish: FINISH_TIMEOUT_MS, signIn: SIGN_IN_MS, ...timeouts };
  const notReady = () => bad("This install can't connect AI accounts yet: set AI_ACCOUNTS_COMMAND (see the security notes in the TechTeamUp docs).", 409);
  const signIns = new Map(); // id -> sign-in in progress (memory only)
  // The memory sign-in in progress (one per install, this process's memory only): { url, startedAt }.
  let memorySignIn = null;
  let memoryBusy = false;
  const memoryPending = () => {
    if (memorySignIn && now() - memorySignIn.startedAt > t.signIn) memorySignIn = null;
    return memorySignIn ? { url: memorySignIn.url, startedAt: memorySignIn.startedAt, checking: memoryBusy } : null;
  };
  // An action whose command failed: 502, marked when it was only the app's own stop (bridge.js).
  const failed = (message, end, status = 502) => endError(message, end, { make: (m) => bad(m, status) });
  const memoryKeys = (rows) => (Array.isArray(rows) ? rows.filter((k) => /^(main|a[1-9]\d{0,3})$/.test(k?.agent) && /^[A-Za-z0-9]{0,32}$/.test(k.id ?? '')).map((k) => ({ agent: k.agent, id: k.id ?? '' })) : null);
  const memoryOf = (ev) => ({ state: ev.state, account: String(ev.account || '').slice(0, 120), keys: memoryKeys(ev.keys), changing: ev.changing === true });

  const pub = (s) => (s ? { id: s.id, provider: s.provider, name: AI_PROVIDERS[s.provider].name, state: s.state, url: s.url || '', code: s.code || '', needsCode: !!s.needsCode, why: s.why || '', label: s.label || '', sameAccount: !!s.sameAccount, startedAt: s.startedAt } : null);
  const end = (s, state, extra = {}) => {
    Object.assign(s, { state, endedAt: now(), ...extra });
    s.child = null;
  };
  // Ended sign-ins are kept a little while so the page can show how they ended, then dropped.
  const sweep = () => {
    for (const [id, s] of signIns) if (s.endedAt && now() - s.endedAt > 10 * 60_000) signIns.delete(id);
  };

  return {
    configured,
    // The accounts the agent holds now: { provider: [{ id, label, kind, fromSettings, resting, limit, refused, signedOut }] }.
    async status() {
      if (!configured()) throw notReady();
      const r = await runCommand(argv, ['status'], { timeoutMs: t.status }).done;
      const ev = r.events.find((e) => e.event === 'status');
      if (r.code !== 0 || !ev || typeof ev.accounts !== 'object') throw await failed(`Couldn't read the agent's accounts: ${said(r, r.why || 'the command failed')}.`, r.end);
      const out = {};
      for (const p of Object.keys(AI_PROVIDERS)) {
        out[p] = (Array.isArray(ev.accounts[p]) ? ev.accounts[p] : [])
          .filter((a) => a && /^[A-Za-z0-9]{1,32}$/.test(String(a.id)))
          .map((a) => ({ id: String(a.id), label: String(a.label || '').slice(0, 80), kind: a.kind === 'api_key' ? 'api_key' : 'sign_in', fromSettings: !!a.from_settings, resting: !!a.resting, limit: !!a.limit, refused: !!a.refused, signedOut: !!a.signed_out }));
      }
      return out;
    },
    // Starts a sign-in on the agent's server and returns once its link is ready. A sign-in already
    // going for the same provider is returned again rather than started twice.
    // by: the person whose own account it is (aipeople.js), label: what the agent calls it, onDone: told which was saved.
    // Each person's sign-in is their own: nobody is handed the link of somebody else's.
    async start(provider, { by = null, label = '', onDone = null } = {}) {
      if (!configured()) throw notReady();
      if (!SIGN_IN_PROVIDERS.includes(provider)) throw bad('That account has no sign-in here.');
      sweep();
      const going = [...signIns.values()].find((s) => s.provider === provider && !s.endedAt && s.by === by);
      if (going) return pub(going);
      const s = { id: crypto.randomBytes(16).toString('hex'), provider, by, state: 'starting', startedAt: now() };
      signIns.set(s.id, s);
      let linked;
      const ready = new Promise((r) => (linked = r));
      const run = runCommand(argv, ['connect', provider, ...(label ? [label] : [])], {
        timeoutMs: t.signIn,
        keepOpen: provider === 'anthropic',
        onEvent: (ev) => {
          if (ev.event === 'link' && !s.url) {
            const url = String(ev.url || '');
            const code = String(ev.code || '');
            if (!LINKS[provider].test(url) || (provider === 'openai-codex' && !DEVICE_CODE.test(code))) {
              s.child?.kill('SIGTERM');
              return;
            }
            Object.assign(s, { state: 'waiting', url, code: provider === 'openai-codex' ? code : '', needsCode: provider === 'anthropic' });
            linked();
          }
        },
      });
      s.child = run.child;
      s.done = run.done.then((r) => {
        s.how = r.end;
        const ok = r.code === 0 && r.events.some((e) => e.event === 'done');
        const fin = r.events.find((e) => e.event === 'done');
        const ranOut = !!(r.end?.timedOut && s.url);
        let kept = '';
        try {
          if (ok) onDone?.(fin);
        } catch (e) {
          kept = e.message;
          log.error?.(`AI accounts: a sign-in was saved, but not whose it is: ${e.message}`);
        }
        if (ok && kept) end(s, 'failed', { why: 'It signed in, but TechTeamUp could not note it as yours. Ask an owner to disconnect it in Admin settings, AI accounts, then try again.' });
        else if (ok) end(s, 'done', { label: String(fin.label || '').slice(0, 80), sameAccount: !!fin.same_account });
        else end(s, s.state === 'cancelled' ? 'cancelled' : 'failed', { why: s.state === 'cancelled' ? '' : ranOut ? 'The sign-in ran out of time. Start again.' : said(r, r.why ? `It didn't finish: ${r.why}.` : "The sign-in didn't finish. Start again.") });
        log.log?.(`AI accounts: ${AI_PROVIDERS[provider].name} sign-in ${ranOut ? 'ran out of time' : s.state}`);
        linked();
        return s;
      });
      const timer = setTimeout(() => {
        if (!s.url) s.child?.kill('SIGTERM');
      }, t.start);
      await ready;
      clearTimeout(timer);
      if (!s.url && !s.endedAt) await s.done;
      if (s.state === 'failed' && !s.url) throw await failed(s.why || "The sign-in didn't start.", s.how);
      log.log?.(`AI accounts: ${AI_PROVIDERS[provider].name} sign-in started`);
      return pub(s);
    },
    get: (id) => pub(signIns.get(String(id)) || null),
    byOf: (id) => signIns.get(String(id))?.by ?? null,
    cancelOf(by) {
      for (const s of signIns.values()) if (by != null && s.by === by && !s.endedAt) this.cancel(s.id);
    },
    // The code the person copied from Claude's page. Waits for the sign-in to finish.
    async code(id, value) {
      const s = signIns.get(String(id));
      if (!s || s.endedAt) throw bad('This sign-in has ended. Start again.', 410);
      if (!s.needsCode) throw bad('This sign-in finishes by itself once you sign in.');
      const v = String(value ?? '').trim();
      if (!PASTED_CODE.test(v)) throw bad("That isn't the code from Claude's page. Copy the whole code and paste it again.");
      if (s.state === 'checking') throw bad('That code is already being checked.', 409);
      s.state = 'checking';
      s.child?.stdin.end(`${v}\n`);
      const timer = setTimeout(() => s.child?.kill('SIGTERM'), t.finish);
      await s.done;
      clearTimeout(timer);
      return pub(s);
    },
    cancel(id) {
      const s = signIns.get(String(id));
      if (!s) return null;
      if (!s.endedAt) {
        s.state = 'cancelled';
        s.child?.kill('SIGTERM');
      }
      return pub(s);
    },
    // An API key typed on the masked form goes to the command's standard input and nowhere else.
    async addKey(provider, value) {
      if (!configured()) throw notReady();
      if (!KEY_PROVIDERS.includes(provider)) throw bad('That kind of key is not taken here.');
      const v = String(value ?? '').trim();
      if (!v) throw bad('Type or paste the key.');
      if (v.length > VALUE_MAX || /[\r\n\0]/.test(v)) throw bad('A key is one line: paste it again without line breaks.');
      const r = await runCommand(argv, ['key', provider], { input: v, timeoutMs: t.finish }).done;
      if (r.code !== 0 || !r.events.some((e) => e.event === 'done')) throw await failed(`The key was not saved: ${said(r, r.why || 'the command failed')}`, r.end, r.code === 2 ? 400 : 502);
      log.log?.(`AI accounts: ${AI_PROVIDERS[provider].key} added`);
    },
    // Memory: null when the command doesn't do memory (the page then shows nothing about it), else
    // { state: chatgpt|anthropic|none, account, keys, changing, signIn }.
    async memoryStatus() {
      if (!configured()) return null;
      const r = await runCommand(argv, ['memory', 'status'], { timeoutMs: t.status }).done;
      const ev = r.events.find((e) => e.event === 'memory');
      if (r.code !== 0 || !ev || !MEMORY_STATES.includes(ev.state)) return null;
      return { ...memoryOf(ev), signIn: memoryPending() };
    },
    memoryPending,
    async memoryStart() {
      if (!configured()) throw notReady();
      if (memoryPending()) return memoryPending();
      const r = await runCommand(argv, ['memory', 'start'], { timeoutMs: t.start }).done;
      const ev = r.events.find((e) => e.event === 'link');
      if (r.code !== 0 || !ev) throw await failed(said(r, r.why ? `The memory sign-in didn't start: ${r.why}.` : "The memory sign-in didn't start."), r.end);
      const url = String(ev.url || '');
      if (!MEMORY_LINK.test(url)) throw bad("The memory sign-in didn't start: the sign-in link wasn't OpenAI's.", 502);
      memorySignIn = { url, startedAt: now() };
      log.log?.('AI accounts: memory sign-in started');
      return memoryPending();
    },
    // The address the browser was sent to after signing in. It goes to the command's standard input only.
    async memoryFinish(value) {
      if (!memoryPending()) throw bad('This sign-in has ended. Start again.', 410);
      const v = String(value ?? '').trim();
      if (!MEMORY_RETURN.test(v)) throw bad("That isn't the address ChatGPT sent you to. Copy the whole address from the browser's address bar (it starts http://127.0.0.1:1455) and paste it again.");
      if (memoryBusy) throw bad('That address is already being checked.', 409);
      memoryBusy = true;
      let r;
      try {
        r = await runCommand(argv, ['memory', 'finish'], { input: v, timeoutMs: t.finish }).done;
      } finally {
        memoryBusy = false;
      }
      const ev = r.events.find((e) => e.event === 'done');
      // A sign-in address works once: whatever happened, the next try starts afresh.
      memorySignIn = null;
      if (r.code !== 0 || !ev) {
        log.log?.('AI accounts: memory sign-in failed');
        throw await failed(said(r, r.why ? `Memory wasn't connected: ${r.why}. Start again.` : "Memory wasn't connected. Start again."), r.end);
      }
      log.log?.('AI accounts: memory sign-in done');
      return memoryOf({ state: MEMORY_STATES.includes(ev.state) ? ev.state : 'chatgpt', account: ev.account });
    },
    memoryCancel() {
      memorySignIn = null;
    },
    async memoryRemove() {
      if (!configured()) throw notReady();
      const r = await runCommand(argv, ['memory', 'remove'], { timeoutMs: t.finish }).done;
      const ev = r.events.find((e) => e.event === 'done');
      if (r.code !== 0 || !ev) throw await failed(`Memory was not disconnected: ${said(r, r.why || 'the command failed')}`, r.end);
      memorySignIn = null;
      log.log?.('AI accounts: memory disconnected from ChatGPT');
      return memoryOf({ state: MEMORY_STATES.includes(ev.state) ? ev.state : 'none', account: '' });
    },
    async remove(provider, id) {
      if (!configured()) throw notReady();
      if (!AI_PROVIDERS[provider] || !/^[A-Za-z0-9]{1,32}$/.test(String(id || ''))) throw bad('No such account.');
      const r = await runCommand(argv, ['remove', provider, String(id)], { timeoutMs: t.status }).done;
      if (r.code !== 0 && r.code !== 4) throw await failed(`It was not disconnected: ${said(r, r.why || 'the command failed')}`, r.end);
      log.log?.(`AI accounts: a ${AI_PROVIDERS[provider].name} account was disconnected`);
    },
  };
}
