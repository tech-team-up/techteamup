// Each person's own AI accounts (AI_ACCOUNTS_EACH=on). Everybody signs in to their own Claude and ChatGPT on
// Connections, and the agent holds them all in one pool:
//
// - a person's work runs on their own account first;
// - when that one runs out it carries on with a colleague's, by itself, and goes back once theirs has reset;
// - work that is nobody's (the app's own reviews) takes whichever account resets soonest.
//
// The agent picks the account, in its own pool (scripts/hermes-team-guard). This says whose turn it is and whose each
// account is, and never holds a sign-in. An account nobody is recorded for was there before, and is the company owner's.
import { accountOwnerId, person } from './people.js';
import { SIGN_IN_PROVIDERS } from './aiaccounts.js';

const PROVIDERS = new Set(SIGN_IN_PROVIDERS);

export function setupAiPeople(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ai_account_people (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0, -- its person has left: to be disconnected, and used last until it is
    told TEXT NOT NULL DEFAULT '',   -- what its person was last told about it
    PRIMARY KEY (provider, account_id)
  );
  CREATE INDEX IF NOT EXISTS ai_account_people_user ON ai_account_people(user_id);`);
}

// Whose words a conversation's turn carries (0: nobody's), noted just before the agent is asked to start it: the agent
// picks an account before the app has its run id to write down.
const turns = new Map();
export function noteTurn(sessionId, userId) {
  const sid = String(sessionId ?? '');
  if (!sid) return;
  put(sid, Number(userId) || 0);
}
// A small job the app does about a conversation (wording its steps) is that conversation's work, whosever it is.
export const sameTurn = (sid, sessionId) => sessionId && put(String(sid), { as: String(sessionId) });
function put(sid, whose) {
  turns.delete(sid);
  turns.set(sid, whose);
  if (turns.size > 2000) turns.delete(turns.keys().next().value);
}

// What the agent's store calls the account: the person's name, so its own logs and limits say whose it is.
export const labelFor = (p) => {
  const plain = String(p?.label || p?.name || '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return plain.length > 1 && !/^\d+$/.test(plain) ? plain : `person-${p?.id ?? 0}`;
};

export function createAiPeople({ db, accounts, log = console, tell = null, now = () => Date.now() }) {
  const rows = () => db.prepare('SELECT * FROM ai_account_people').all();
  const ownerOf = (provider, id, all = rows()) => all.find((r) => r.provider === provider && r.account_id === String(id))?.user_id ?? accountOwnerId(db);

  function whoseTurn(sessionId) {
    const sid = String(sessionId ?? '');
    if (!sid) return 0;
    const noted = turns.get(sid);
    if (noted != null) return typeof noted === 'number' ? noted : whoseTurn(noted.as);
    // Since the app last started: what was written down when the turn did.
    const t = db.prepare("SELECT r.for_user, t.owner_id FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE t.session_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1").get(sid);
    if (t) return t.for_user ?? t.owner_id ?? accountOwnerId(db);
    return db.prepare('SELECT user_id FROM asks WHERE session_id = ? ORDER BY started DESC LIMIT 1').get(sid)?.user_id ?? 0;
  }

  const api = {
    ownerOf,
    // What the agent's pool goes by for one conversation. mine: this person's accounts. others: everybody else's that is
    // recorded. unclaimed: whether an account in neither is theirs too. last: a leaver's.
    order(sessionId) {
      const who = whoseTurn(sessionId);
      const all = rows();
      const known = who && person(db, who) ? who : 0;
      return {
        mine: all.filter((r) => known && r.user_id === known && !r.gone).map((r) => r.account_id),
        others: all.filter((r) => !known || r.user_id !== known || r.gone).map((r) => r.account_id),
        unclaimed: !!known && known === accountOwnerId(db),
        last: all.filter((r) => r.gone).map((r) => r.account_id),
      };
    },
    // A person's own sign-ins, as accounts.status() gives them. Whose an account is stays written down when a reading leaves it
    // out: a wrong one would otherwise hand it to the company's owner for good.
    async mine(userId) {
      const held = await accounts.status();
      const all = rows();
      const own = (p) => (held[p] || []).filter((a) => a.kind === 'sign_in' && ownerOf(p, a.id, all) === userId);
      return { anthropic: own('anthropic'), 'openai-codex': own('openai-codex') };
    },
    async start(provider, userId) {
      const p = person(db, userId);
      if (!p) throw Object.assign(new Error('Sign in to TechTeamUp first.'), { status: 403 });
      return accounts.start(provider, { by: userId, label: labelFor(p), onDone: (fin) => api.record(provider, fin.id, userId) });
    },
    record(provider, id, userId) {
      if (!PROVIDERS.has(provider) || !/^[A-Za-z0-9]{1,32}$/.test(String(id || ''))) throw new Error('the agent did not say which account it saved');
      // Left while signing in: it goes straight away again.
      const gone = person(db, userId) ? 0 : 1;
      db.prepare('INSERT INTO ai_account_people (provider, account_id, user_id, added_at, gone) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, account_id) DO UPDATE SET user_id = excluded.user_id, added_at = excluded.added_at, gone = excluded.gone, told = \'\'').run(provider, String(id), userId, now(), gone);
      if (gone) void tidy();
      else void replaced(provider, String(id), userId).catch((e) => log.error?.(`AI accounts: an old sign-in is still listed: ${e.message}`));
    },
    // Their own, or anybody's for a company owner.
    async remove(provider, id, { userId, any = false }) {
      if (!any && !(await api.mine(userId))[provider]?.some((a) => a.id === String(id))) throw Object.assign(new Error('That account is already gone.'), { status: 404 });
      await accounts.remove(provider, String(id));
      forget({ provider, account_id: String(id) });
    },
    // Somebody left or deleted their login here: their accounts go from the agent, tried again until they have.
    leaves(userId) {
      accounts.cancelOf?.(userId);
      const n = db.prepare('UPDATE ai_account_people SET gone = 1 WHERE user_id = ?').run(userId).changes;
      return n ? tidy() : Promise.resolve();
    },
    tidy,
    // Once per trouble: work carries on with colleagues' accounts, so nobody would notice theirs had signed out.
    async look() {
      await tidy();
      if (!rows().length) return;
      const held = await accounts.status();
      for (const r of rows()) {
        const a = (held[r.provider] || []).find((x) => x.id === r.account_id);
        const state = a?.signedOut || a?.refused ? 'out' : '';
        if (!a || r.gone || state === r.told) continue;
        db.prepare('UPDATE ai_account_people SET told = ? WHERE provider = ? AND account_id = ?').run(state, r.provider, r.account_id);
        if (state) await tell?.(r.user_id, r.provider === 'anthropic' ? 'Claude' : 'ChatGPT');
      }
    },
  };
  // Signed in again: their sign-ins for it that no longer work go, so nobody has to clear up after it.
  async function replaced(provider, id, userId) {
    const held = await accounts.status();
    for (const a of held[provider] || []) {
      if (a.id === id || a.kind !== 'sign_in' || !(a.signedOut || a.refused) || ownerOf(provider, a.id) !== userId) continue;
      await accounts.remove(provider, a.id);
      forget({ provider, account_id: a.id });
    }
  }
  const forget = (r) => db.prepare('DELETE FROM ai_account_people WHERE provider = ? AND account_id = ?').run(r.provider, r.account_id);

  let busy = null;
  function tidy() {
    busy ??= (async () => {
      const going = rows().filter((x) => x.gone);
      const held = going.length ? await accounts.status().catch(() => null) : null;
      for (const r of going) {
        try {
          // Already out, by a reading that plainly worked (it has others in it).
          if (held && !(held[r.provider] || []).some((a) => a.id === r.account_id) && Object.values(held).some((l) => l.length)) {
            forget(r);
            continue;
          }
          await accounts.remove(r.provider, r.account_id);
          forget(r);
          log.log?.('AI accounts: disconnected an account of somebody who has left');
        } catch (e) {
          log.error?.(`AI accounts: an account of somebody who has left is still connected, and is tried again: ${e.message}`);
        }
      }
    })().finally(() => (busy = null));
    return busy;
  }
  return api;
}
