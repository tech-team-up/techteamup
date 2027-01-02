import crypto from 'node:crypto';
import { noteWriter } from './teamuse.js';
import { noteTurn } from './aipeople.js';
import { setTimeout as delay } from 'node:timers/promises';
import { isUnreachable } from './agents/shared.js';
import { getTask, tagList } from './db.js';
import { knowsOn } from './knows.js';
import { maybeRefs } from './refs.js';
import { listProjects } from './projects.js';
import { names } from './names.js';
import { installRules, withImages } from './tasks.js';
import { accountOwnerId, agentWorkspaces, isLimited, mainAgent, mayUseAgent, memoryAuthor, readyAgents, visibleWorkspaces } from './people.js';
import { askPlace, asksWho, isOwner, memoryPlace, ownersOnly, teamsOn, sharesByDefault } from './teams.js';
import { teamAgent, walledFrom } from './people.js';
import { limitedRunRules } from './agentscope.js';
import { bindRunKey, endRunKey, issueRunKey, memberOf, memberRunNote, memberRunRules, noteRun, teamRunNote, teamRunRules } from './runscope.js';
import { NOTE_RULE, noteText, withNote } from './runrules.js';
import { listStrategies, strategyBlock, strategyRule } from './strategy.js';
import { isSelfEnded } from './agents/contract.js';
import { CLAUDE_WAIT_LINE, createClaudeCool, isRateLimited, runFailure } from './ratelimit.js';
import { isNoAiAccount } from './aiready.js';
import { strongIntake } from './strong.js';


// "Ask the assistant anything" on home. It is tasks only, and nobody waits for it: sending makes the
// task there and then (tasks.holdAsk) and the page shows a link to it. An intake run in its own Hermes
// session then works out, in the background, where it belongs: it files that same task under its
// workspace, project, title and brief (task_create with ask=), or puts the words into the existing
// task they continue (task_message with ask=, which reopens a finished one), and the link leads there.
// There is no quick-answer lane.
// Nothing typed is ever lost: when the intake can't take it (the agent has no AI account, its run
// failed, or it replied without filing anything), the app files the task itself (tasks.fileAsk). With
// no AI account the task waits for one, saying so plainly, and starts by itself once one is connected
// (aiready.js).
// Files sent with the ask (a voice note is one) are shown to the intake, then go where the words go. A
// new task shows them with its request and its first run gets them (images inline). When the words go
// into an existing task, task_message takes the files along with them (filesOf), in the one message.
//
// Asks live in the database (table asks), not in memory: the Hermes run carries on while the
// app restarts for a release, so on start-up every ask still going is picked up again and ends
// in its true outcome (the task it became), and the page can always look it up.
// They are kept for good (only a cancelled one is forgotten): every ask, and any answer one got,
// stays findable in search and on the Asks page (/asks/<id> opens one conversation).
//
// The owner can cancel an ask while it is going (a typo, a change of mind): its run is stopped
// and the ask ends as cancelled with its task gone, so it is never picked up again. If the intake had
// already filed it before the stop landed, the cancel says so (that task is real and stays).

// asker: a member who asked (null: the owner or another admin). Their words are never called the
// owner's, and big picture (strategy, an admin's) is neither shown nor recorded for them.
export function intakeInstructions(baseUrl, { files = false, strategies = [], askId = null, catalogue = '', asker = null, sorted = false } = {}) {
  const { owner, assistant } = names;
  const who = asker || owner;
  return [
    asker ? `${asker}, a member (not ${owner}), typed this into the "Ask ${assistant} anything" box in TechTeamUp.` : `${owner} typed this into the "Ask ${assistant} anything" box in TechTeamUp.`,
    `The Ask box is tasks only: everything typed here becomes a task, or goes into the existing task it belongs to. Never answer it here, however quick the question: a quick question is a task too, and the answer is given in that task. Do not do the work here; it runs in the task.`,
    `A new task: file it straight away with ONE call to the TechTeamUp task_create tool (through tool_call when it is deferred; you do not need tool_describe, tags_list or projects_list first: its arguments and the current brands, types of work and projects are below). Arguments: brand (one brand below), tags (1-2 types of work below; any client, event or site goes in project), project (one of that brand's projects below, a new name for a new client, event, site or ongoing responsibility, or leave out for a one-off), title (short), brief (the full request with any context needed), request (${who}'s words exactly), start=${files ? 'false' : 'true'}${askId ? `, ask="${askId}"` : ''}. Reuse these names exactly; only call tags_list or projects_list if you genuinely need more detail than this. Then reply with just the task ref, e.g. SC-14.`,
    files
      ? `${who} attached files, voice notes included (listed below the message; images are inline so you can see them, and a voice note's words are typed up there). TechTeamUp takes the files to whichever task the words go to, new or existing, so having files never makes it a new task: decide from what they say and show. It starts a new one with them itself, which is why start=false there; in its brief, describe what the files show where it matters to the work.`
      : '',
    `An existing task: when the words plainly continue a task that already exists (they name it, its title or subject, or follow up work already in hand, open or done), find it with task_list (query = a few of its words) and post the words there with ONE call to task_message (ref, text = ${who}'s ${files ? 'typed words exactly, or "" when they typed none (never the typed-up voice note: it goes with its file)' : 'words exactly'}, via="Ask box"${askId ? `, ask="${askId}"` : ''}). That carries the task on, and reopens it if it was finished. A question about a task ("how is X getting on?") goes to it the same way and is answered there. When the task is waiting on ${who} (status needs_you or review), the words reach it and its card stays open, unanswered: that is right for anything they ask, add or comment. Only when the words plainly answer the question it has on screen (needs in the task_list result) also pass answers = that question word for word; never for an approval (send, buy, publish), which ${who} taps on the card. Then reply with just that task's ref. When it is not plainly the same work, or you are unsure, file a new task.`,
    strongIntake(),
    sorted ? 'TechTeamUp itself decides who sees each task and cuts every look-up to what its readers may have. So the brief is what they want done and nothing about privacy: never write that something must not be looked up, answered or posted, who can read the task, or that it should be asked in private.' : '',
    'A request for a discussion, conversation, brainstorming or planning becomes a task for the continuing exchange, even when no implementation is requested. For a discussion task, the brief must say to begin the conversation and ask the first unresolved question; do not settle open decisions or start implementing merely because a task was created.',
    asker ? '' : `Big picture: ${strategyRule(owner, baseUrl)} Here in the Ask box that means: record it with strategy_set (via="Ask box"), then file one task (start=true, in that brand's Other unless a project fits${askId ? `, ask="${askId}"` : ''}) to check the brand's plans, open tasks, routines and project purposes against it, with their words in full in the brief, and say in its brief that the strategy is now held on the Overview (${baseUrl}/overview). Reply with just that task's ref.`,
    asker ? '' : strategyBlock(strategies, owner, baseUrl),
    catalogue,
    `TechTeamUp: ${baseUrl}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// The names task_create takes, from the live database, so the intake files the task in one call
// instead of first loading the tool and listing tags and projects (each a model round trip).
// member: a member's ask lists projects only of the workspaces they see.
// agent: a limited agent's intake names only its own workspaces.
export function intakeCatalogue(db, { member = null, agent = null, place = null } = {}) {
  const tags = tagList(db);
  const its = isLimited(agent) ? agentWorkspaces(db, agent) : null;
  const brands = tags.filter((t) => t.kind === 'brand' && (!its || its.has(t.brand_id)) && (!place || t.brand_id === place.team)).map((t) => t.name);
  const work = tags.filter((t) => t.kind === 'work').map((t) => t.name);
  const theirs = member ? visibleWorkspaces(db, member) : null;
  const ids = place ? new Set([place.team]) : its && theirs ? new Set([...its].filter((id) => theirs.has(id))) : its || theirs;
  const seen = ids ? new Set(db.prepare('SELECT id, name FROM brands').all().filter((b) => ids.has(b.id)).map((b) => b.name)) : null;
  const byBrand = new Map();
  for (const p of listProjects(db)) {
    if (seen && !seen.has(p.brand)) continue;
    if (!byBrand.has(p.brand)) byBrand.set(p.brand, []);
    byBrand.get(p.brand).push(p.name);
  }
  return [
    `Brands: ${brands.join(', ')}`,
    `Types of work: ${work.join(', ')}`,
    `Projects, by brand (Other = that brand's one-offs):`,
    ...[...byBrand].map(([b, ps]) => `- ${b}: ${ps.join('; ')}`),
  ].join('\n');
}

// The task this intake filed: a ref in the reply that was created after the ask started.
export function findFiledRef(db, output, since) {
  for (const ref of maybeRefs(output)) {
    const t = getTask(db, ref);
    if (t && t.created_at >= since - 1000) return t.ref;
  }
  return null;
}

const DAY = 24 * 60 * 60_000;

// Restarts that may cut one ask's turn before it gives up and says so (a chain of four restarts
// in eight minutes can happen); anything beyond that is not a restart.
export const CUT_MAX = 6;

// How many times a 500 from Hermes is tried again while an ask starts (see startup).
export const BUSY_RETRIES = 6;
export function createAsk({ db, adapter, baseUrl, tasks = null, attachments = async () => null, claim = () => {}, log = console, pollMs = 2000, keepMs = 7 * DAY, retryMs = 2000, cancelWaitMs = 20_000, outMs = 5000 }) {
  const baseOf = typeof baseUrl === 'function' ? baseUrl : () => baseUrl; // live: the setup can change it
  let stopped = false;
  const live = new Map(); // id -> the ask a run() in this process is following
  const save = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE asks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
  };
  const load = (row) => row && { ...row, files: JSON.parse(row.files || '[]') };
  // Whose asks a list shows: a member only their own; the owner and admins their own and those from
  // before asks recorded who asked.
  const whose = (member) => (member ? 'user_id IS ?' : '(user_id IS NULL OR user_id IS ?)');
  // One ask as the Asks page shows it.
  const card = (a) => {
    const n = JSON.parse(a.files || '[]').length;
    const ref = a.ref || a.filed_ref || tasks?.askTask?.(a.id)?.ref || null;
    const state = a.status === 'running' && !ref ? 'waiting' : a.status === 'failed' ? 'failed' : a.answer ? 'answer' : ref ? 'filed' : 'failed';
    return { id: a.id, text: a.text || '', label: n ? (n === 1 ? '1 file' : `${n} files`) : '', started: a.started, ended: a.ended_at || null, thread: a.session_id || a.id, state, answer: a.answer || null, ref, title: a.title || null, error: a.error || null };
  };
  // The files sent with an ask, for the message that takes its words into an existing task (mcp.js
  // task_message). typed: whether any words were typed with them. Null when it carries none.
  async function filesOf(id) {
    const ask = live.get(String(id)) || load(db.prepare("SELECT * FROM asks WHERE id = ? AND status = 'running'").get(String(id)));
    if (!ask?.files?.length) return null;
    const att = ask.att || (await attachments(ask.files));
    return att && { ...att, typed: !!ask.text };
  }
  tasks?.askFilesBy?.(filesOf);
  const finish = (ask, fields) => save(ask.id, { ...fields, ended_at: Date.now() });
  // Claude rate limits: the same hold the tasks use, so an ask and the tasks back off together.
  const cool = tasks?.claude || createClaudeCool({ db });

  // The filed task gets the files: shown with the request, and given to its run.
  async function handOver(ref, ask, att) {
    const task = getTask(db, ref);
    claim(ask.files, task.id, 'request');
    if (!tasks) return;
    await tasks.startAttached(ref, att);
  }

  // Session titles must be unique in Hermes; the same question asked again gets "(2)" and so on.
  // Which agent answers the Ask box: the main agent, or for a member who may not use it, the first
  // agent they may use. (With one agent: always the main agent, as before.)
  // With teams on, the agent of the team chosen for it: a team with its own never shares its words.
  function askAgent(ask) {
    const main = mainAgent(db);
    const member = memberOf(db, ask.user_id);
    if (ask.team_id != null && teamsOn(db)) {
      const a = teamAgent(db, ask.team_id) || main;
      if (!member || mayUseAgent(db, member, a.id) || walledFrom(db, ask.team_id, main)) return a;
      // Not that one: another they may use that covers the team, else none (start refuses it).
      return readyAgents(db, member).find((x) => !agentWorkspaces(db, x) || agentWorkspaces(db, x).has(Number(ask.team_id))) || a;
    }
    if (!member || mayUseAgent(db, member, main.id)) return main;
    const mine = readyAgents(db, member)[0];
    if (mine) return mine;
    return main;
  }
  const placeOf = (ask) => (ask.team_id != null && teamsOn(db) ? { team: ask.team_id, own: !!ask.own } : null);
  async function newSession(title, id, agent = null) {
    for (let n = 1; ; n++) {
      try {
        return await adapter.createSession(n === 1 ? title : `${title} (${n})`, { id, ...(agent && adapter.holderOf ? { agent: agent.id } : {}) });
      } catch (e) {
        if (n >= 20 || !/already in use/i.test(e.message)) throw e;
      }
    }
  }

  // The intake's reply. Hermes keeps a run's status only briefly, so a run it no longer knows
  // (the app was down when it ended) is read from the session's last message instead.
  async function outcome(ask) {
    const r = await adapter.getRun(ask.run_id).catch((e) => (e.status === 404 ? { status: 'gone' } : null));
    if (!r || r.status === 'running' || r.status === 'queued' || r.status === 'stopping') return null;
    if (r.status === 'gone') {
      const m = await adapter.lastMessage(ask.session_id).catch(() => null);
      return { status: 'completed', output: m && m.role === 'assistant' ? m.content : '' };
    }
    return r;
  }

  // Retry only an unavailable transport, never an invalid request or a failed agent run.
  // The persisted ask is the queue; neither age nor the number of attempts can discard it.
  // A busy Hermes answers 500 for a moment too: its database writer held past its patience refuses
  // the session create (7 Dec 2026: the owner's ask failed at once). Both steps are safe to send
  // again (the session's id is chosen here, the run start carries its idempotency key), so a 500 is
  // tried again a few times (about a minute and a half) before the ask fails.
  async function startup(ask, fn) {
    let wait = retryMs;
    let busy = 0;
    // Not said for the few seconds of a planned restart, only once the assistant has stayed out of reach.
    const held = (on) => tasks?.askHeld?.(ask.id, on);
    let out = 0;
    try {
      for (;;) {
        if (stopped || ask.cancelled) throw Object.assign(new Error('ask stopped'), { name: 'AbortError' });
        try {
          return await fn();
        } catch (e) {
          const busyHermes = e?.status === 500 && ++busy <= BUSY_RETRIES;
          if (stopped || ask.cancelled || !(isUnreachable(e) || busyHermes)) throw e;
          if (out >= outMs) held(true);
          await delay(wait, undefined, { signal: ask.abort.signal });
          out += wait;
          wait = Math.min(30_000, wait * 2);
        }
      }
    } finally {
      held(false);
    }
  }

  // Keyed by the ask, so starting it again after a restart gets the same run, never a second one.
  // The owner's own words: when Hermes is full it waits first in line for a slot (the card
  // stays in progress) rather than failing; cancelling the ask ends the wait.
  // A member's ask runs with their access only (runscope.js): its own key, ended with the ask.
  async function startAsk(ask, att, key) {
    const input = withImages([ask.text, att?.text].filter(Boolean).join('\n\n'), att?.images);
    const member = memberOf(db, ask.user_id);
    endRunKey(ask.runKey?.token || ask.noted);
    const agent = askAgent(ask);
    ask.runKey = member ? issueRunKey(db, member.id, { askId: ask.id, agentId: agent.id, place: placeOf(ask) }) : null;
    ask.noted = ask.runKey ? null : noteRun(ask.user_id ?? accountOwnerId(db), { askId: ask.id });
    // An ask keeps the rules it was first sent with, however often it goes again in its conversation (an
    // app restart, a turn cut off): Hermes refuses a changed request under a key it took, and Claude
    // drops its earlier thinking when the rules change (runrules.js). A member's run key goes in the
    // turn's note, new each time.
    let was = null;
    try {
      was = JSON.parse(ask.sent_rules || 'null');
    } catch {
      // unreadable: made afresh
    }
    const rules = typeof was?.rules === 'string' ? was.rules : [intakeInstructions(baseOf(), { sorted: knowsOn(db), files: !!att, strategies: member && !(teamsOn(db) && isOwner(db, member.id) && placeOf(ask) && ownersOnly(db, member.id, placeOf(ask))) ? [] : listStrategies(db), askId: ask.id, catalogue: intakeCatalogue(db, { member, agent, place: placeOf(ask) }), asker: member?.label || null }), installRules({ people: { worker: { agent } } }), limitedRunRules(db, agent, names.owner), member ? (placeOf(ask) ? teamRunRules({ sharing: sharesByDefault(db) }) : memberRunRules(names.owner)) : '', member ? NOTE_RULE : ''].filter(Boolean).join('\n');
    const note = member ? noteText([placeOf(ask) ? teamRunNote(db, ask.runKey.token, member, placeOf(ask)) : memberRunNote(ask.runKey.token, member.label, names.owner)]) : '';
    if (was?.rules !== rules) {
      ask.sent_rules = JSON.stringify({ key, rules });
      save(ask.id, { sent_rules: ask.sent_rules });
    }
    try {
      // Filed in the agent's memory under the person who asked (a scheduled ask is the owner's).
      const author = (member && placeOf(ask) && memoryPlace(db, member.id, placeOf(ask))) || memoryAuthor(db, ask.user_id ?? accountOwnerId(db));
      noteWriter(ask.session_id, author);
      noteTurn(ask.session_id, ask.user_id);
      ask.run_id = await startup(ask, () => adapter.startRun({ ...(ask.runKey ? { scope: ask.runKey } : {}), input: withNote(input, note), sessionId: ask.session_id, instructions: rules, idempotencyKey: key, priority: 'owner', signal: ask.abort.signal, ...(author ? { author } : {}) }));
    } catch (e) {
      // Hermes already holds a start under this key with another request (a member's rules made
      // afresh, or one sent by an older build): it went in before the restart. The ask goes again
      // under a new key, waiting behind that one in the same session, and is the run followed.
      if (!e.taken || stopped || ask.cancelled) throw e;
      log.log(`ask ${ask.id}: Hermes already holds its start from before the restart; asking again behind it`);
      return startAsk(ask, att, `${key}-taken-${Date.now()}`);
    }
    if (ask.runKey || ask.noted) bindRunKey(ask.runKey?.token || ask.noted, ask.run_id);
    if (!stopped) save(ask.id, { run_id: ask.run_id });
  }

  // Claude refused the intake with a rate limit: Hermes wrote "not processed" into the
  // session. The card says it is waiting for Claude, and the same words go again once the hold ends
  // (a new key: the refused run is over). Cancel still ends it; a restart picks the wait up (note).
  async function askAgain(ask, att) {
    if (!ask.note) {
      ask.note = CLAUDE_WAIT_LINE;
      save(ask.id, { note: ask.note });
    }
    await cool.wait(ask.abort.signal);
    if (stopped || ask.cancelled) return;
    ask.limited = (ask.limited || 0) + 1;
    await startAsk(ask, att, `ask-${ask.id}-limited${ask.limited}-${Date.now()}`);
    ask.note = null;
    save(ask.id, { note: null });
  }

  async function run(ask) {
    if (stopped || live.has(ask.id)) return;
    live.set(ask.id, ask);
    ask.abort = new AbortController();
    let att = null;
    try {
      att = ask.files.length ? await attachments(ask.files) : null;
      ask.att = att;
      // No AI account connected (aiready.js): the intake can't run, so the app files the words
      // itself and the task waits for an account, rather than a run Hermes refuses.
      if (!ask.run_id && tasks?.aiMissing?.(askAgent(ask).id)) {
        ask.selfFiling = true;
        return await fileItself(ask, att, true);
      }
      if (!ask.run_id) {
        if (!ask.session_id) {
          // A voice note with no typed words is titled by what was said.
          const said = att?.text.match(/own Whisper \(take it as the owner's words\): "(.*)"/)?.[1] || '';
          const title = (ask.text || said).replace(/\s+/g, ' ').slice(0, 60) || 'Files';
          // The identity is derived from the already committed ask, before the POST.
          // If Hermes accepted the create but its reply was lost, retry resolves the same ID.
          ask.session_id = await startup(ask, () => newSession(`Ask: ${title}`, `ttu-ask-${ask.id}`, askAgent(ask)));
          if (stopped) return;
          save(ask.id, { session_id: ask.session_id });
        }
        if (stopped || ask.cancelled) return;
        await startAsk(ask, att, `ask-${ask.id}`);
        if (stopped) return;
      } else if (ask.note) {
        await askAgain(ask, att);
        if (stopped || ask.cancelled) return;
      }
      for (;;) {
        if (ask.cancelled) return; // cancel() takes it from here
        await new Promise((r) => setTimeout(r, pollMs));
        if (stopped || ask.cancelled) return;
        const r = await outcome(ask);
        if (!r) continue;
        // Hermes restarted before the intake finished: free its session, keep a task it already filed,
        // otherwise ask again (the owner's ask is never dropped for it).
        if (r.status === 'unknown') {
          if (adapter.resolveUnknownRun && r.admission_id) await adapter.resolveUnknownRun(ask.run_id, r.admission_id, r.execution_generation).catch((e) => log.error(`ask: resolving lost run ${ask.run_id}: ${e.message}`));
          const filed = await filedBefore(ask);
          if (!filed) {
            ask.lost = (ask.lost || 0) + 1;
            log.log(`ask ${ask.id}: run ${ask.run_id} was lost in a Hermes restart; asking again`);
            await startAsk(ask, att, `ask-${ask.id}-lost${ask.lost}-${Date.now()}`);
            continue;
          }
          r.status = 'completed';
          r.output = filed;
        }
        // A Hermes restart ends the going turn as 'interrupted' or, when the
        // shutdown is forced, as a plain 'cancelled' with no error. Only the owner's cancel (which
        // returns above) or the app stopping ends an ask, so either is a turn that was cut off:
        // a task it already filed is kept, otherwise it is asked again in the same session.
        if (r.status === 'cancelled' || r.status === 'interrupted') {
          const filed = await filedBefore(ask);
          if (stopped || ask.cancelled) return;
          if (!filed) {
            ask.cut = (ask.cut || 0) + 1;
            if (ask.cut > CUT_MAX) throw new Error(`run ${r.status} ${ask.cut - 1} times in a row`);
            const why = runFailure(r) || `the run was ${r.status}`;
            // A restart is on record already; the agent ending a turn itself is for whoever looks after it.
            log[isSelfEnded(r.error) ? 'error' : 'log'](`ask ${ask.id}: ${why}; asking again`);
            await startAsk(ask, att, `ask-${ask.id}-cut${ask.cut}-${Date.now()}`);
            continue;
          }
          r.status = 'completed';
          r.output = filed;
        }
        adapter.runEnded?.();
        // Claude refused it: the 429 can be in the error or, with the whole pool limited,
        // only in the output (no error at all). A task it filed first is kept.
        if (r.status === 'failed' && isRateLimited(r.error, r.output, r.turn_exit_reason)) {
          const filed = await filedBefore(ask);
          if (filed) {
            r.status = 'completed';
            r.output = filed;
          } else {
            cool.hit();
            log.log(`ask ${ask.id}: Claude was rate-limited; asking again when it is free`);
            await askAgain(ask, att);
            continue;
          }
        }
        if (r.status !== 'completed') throw new Error(runFailure(r) || `run ${r.status}`);
        cool.clear();
        const ref = knowsOn(db) ? filedRef(ask.id) : findFiledRef(db, r.output, ask.started) || filedRef(ask.id);
        if (ref) {
          // Keep the owner's own words on the task so it opens with "Your request".
          await settle(ask, ref, att);
        } else {
          log.log(`ask ${ask.id}: the intake replied without filing it; filing it as it was typed`);
          await fileItself(ask, att, false);
        }
        return;
      }
    } catch (e) {
      if (stopped || ask.cancelled) return;
      // Nothing typed is ever lost: the words become a task whatever stopped the intake. With no
      // AI account the task waits for one; otherwise it starts like any other.
      let who = null;
      try {
        who = askAgent(ask);
      } catch {
        // no agent for them: said below
      }
      const ready = who && (who.id === mainAgent(db).id ? tasks?.aiReady : tasks?.aiReadyOf?.(who.id));
      const noAi = isNoAiAccount(e.message) && !!who && (who.id === mainAgent(db).id || !!ready);
      // No AI account yet is an expected state, as for a task's run (tasks.js), not a fault to fix.
      if (isNoAiAccount(e.message)) log.log(`ask ${ask.id}: ${who?.name || 'the agent'} has no AI account to work with (${e.message})`);
      else log.error(`ask failed: ${e.message}`);
      if (noAi) ready?.failed(e.message);
      try {
        if (ask.selfFiling) throw e; // it was the app's own filing that failed
        const filed = await filedBefore(ask).catch(() => null);
        if (stopped || ask.cancelled) return;
        if (filed) {
          await settle(ask, filed, att);
        } else await fileItself(ask, att, noAi);
      } catch (e2) {
        log.error(`ask ${ask.id}: filing it as a task failed too: ${e2.message}`);
        const kept = tasks?.keepAsk?.(ask.id, e2.message);
        if (kept) return finish(ask, { status: 'done', ref: kept, title: getTask(db, kept)?.title || '' });
        const name = who?.name || 'No agent';
        finish(ask, { status: 'failed', error: noAi ? `${name} has no AI account connected yet, and this couldn't be kept as a task (${e2.message}).` : `${name} couldn't take this, and it couldn't be kept as a task (${e2.message}).` });
      }
    } finally {
      ask.done = true;
      endRunKey(ask.runKey?.token || ask.noted);
      if (live.get(ask.id) === ask) live.delete(ask.id);
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A task made for the words keeps them as its request. One that was there before them doesn't: they
  // show there as the message they are, and its page would otherwise open with words sent long after it.
  function keepWords(ask, ref) {
    if (ask.text) db.prepare("UPDATE tasks SET request = ? WHERE ref = ? AND request = '' AND created_at >= ?").run(ask.text, ref, ask.started);
  }
  // The task the words ended up in, with the files unless they went with the words.
  async function settle(ask, ref, att) {
    keepWords(ask, ref);
    save(ask.id, { ref });
    tasks?.landAsk?.(ask.id, ref); // an intake that filed a task without naming the ask
    // Words that went into an existing task took their files with them: never its first run again.
    if (att && !filesSent(ask.id)) await handOver(ref, ask, att);
    finish(ask, { status: 'done', title: getTask(db, ref)?.title || '' });
  }
  const filesSent = (id) => !!db.prepare('SELECT files_sent FROM asks WHERE id = ?').get(id)?.files_sent;
  // The task this ask's intake filed with task_create(ask=...), known the moment it was filed.
  const filedRef = (id) => db.prepare('SELECT filed_ref FROM asks WHERE id = ?').get(id)?.filed_ref || null;

  // The app files the ask itself (tasks.fileAsk) when the intake didn't: no AI account (it waits
  // for one), or the intake failed or filed nothing (it starts). Files go with it: shown with the request, and given
  // to its first run (with no account, listed in its brief for when it starts).
  async function fileItself(ask, att, noAi) {
    if (!tasks?.fileAsk) throw new Error('no task service to file it in');
    const ref = await tasks.fileAsk({ text: ask.text, userId: ask.user_id, place: placeOf(ask), askId: ask.id, noAi, start: !att, extra: noAi && att?.text ? att.text : '' });
    keepWords(ask, ref);
    save(ask.id, { ref });
    if (att && !noAi) await handOver(ref, ask, att);
    else if (att) claim(ask.files, getTask(db, ref).id, 'request');
    log.log(`ask ${ask.id}: filed as ${ref} by the app${noAi ? '; it waits for an AI account' : ''}`);
    finish(ask, { status: 'done', title: getTask(db, ref)?.title || '' });
  }

  // A task the intake filed before it was stopped: its task_create answer is in the session.
  async function filedBefore(ask) {
    const linked = filedRef(ask.id);
    if (linked) return linked;
    if (!ask.session_id || knowsOn(db)) return null; // a number seen in the talk may be somebody else's task
    const msgs = await adapter.messages(ask.session_id).catch(() => []);
    const text = msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n');
    return findFiledRef(db, text, ask.started);
  }

  async function cancel(id) {
    const row = load(db.prepare('SELECT * FROM asks WHERE id = ?').get(String(id)));
    if (!row) return null;
    if (row.status !== 'running') return api.get(id); // already ended: its true outcome
    const ask = live.get(row.id) || row;
    ask.cancelled = true;
    finish(ask, { status: 'cancelled' });
    tasks?.dropAsk?.(ask.id);
    // Still waiting for a run slot: it never started, so ending the wait is the whole cancel.
    ask.abort?.abort();
    // The run may be starting this moment: wait briefly for its id so it can be stopped.
    const end = Date.now() + cancelWaitMs;
    while (!ask.run_id && !ask.done && live.get(ask.id) === ask && Date.now() < end) await sleep(Math.min(pollMs, 250));
    if (!ask.run_id) return api.get(id);
    await adapter.stopRun(ask.run_id).catch((e) => log.error(`ask cancel: stopping ${ask.run_id}: ${e.message}`));
    // Once the run has really ended, see whether it got as far as filing a task.
    while (Date.now() < end && !(await outcome(ask).catch(() => ({})))) await sleep(Math.min(pollMs, 500));
    const ref = await filedBefore(ask);
    if (ref) {
      keepWords(ask, ref);
      finish(ask, { status: 'done', ref, title: getTask(db, ref)?.title || '' });
      log.log(`ask cancelled after it filed ${ref}`);
    }
    return api.get(id);
  }

  const api = {
    // The words are saved with their task (tasks.holdAsk) before this returns; the rest is background.
    // id: chosen by the caller, so the same send twice is one ask.
    start(text, { files = [], id = null, userId = null, team = null, own = null } = {}) {
      const body = String(text || '').trim();
      if (!body && !files.length) throw new Error('text is required.');
      if (id && db.prepare('SELECT 1 FROM asks WHERE id = ?').get(String(id))) return String(id);
      // Only cancelled asks are ever forgotten (the owner withdrew them). Every question and its
      // answer stays: the Asks page and search find it long after its card was closed.
      db.prepare("DELETE FROM asks WHERE status = 'cancelled' AND started < ?").run(Date.now() - keepMs);
      // Teams on: who it is for is settled before anything is sent.
      const at = asksWho(db) ? askPlace(db, userId ?? accountOwnerId(db), { team, own }) : null;
      if (at && !teamAgent(db, at.team)) throw Object.assign(new Error('That workspace has its own assistant, which isn\'t set up yet: a company owner does that in Admin settings, Workspaces.'), { status: 409 });
      if (at && memberOf(db, userId) && !mayUseAgent(db, memberOf(db, userId), askAgent({ user_id: userId, team_id: at.team }).id)) throw Object.assign(new Error("You can't use the assistant: a company owner can allow it in Admin settings, People."), { status: 403 });
      const ask = { id: id ? String(id) : crypto.randomUUID(), text: body, files, started: Date.now(), status: 'running', session_id: null, run_id: null, user_id: userId, team_id: at?.team ?? null, own: at ? (at.own ? 1 : 0) : null };
      // Who asked: the task it files is theirs.
      const taskId = db.transaction(() => {
        db.prepare('INSERT INTO asks (id, text, files, started, status, user_id, team_id, own) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(ask.id, ask.text, JSON.stringify(files), ask.started, ask.status, userId, ask.team_id, ask.own);
        return tasks?.holdAsk?.({ id: ask.id, text: ask.text, userId, place: placeOf(ask) }) ?? null;
      })();
      if (taskId) {
        claim(files, taskId, 'request');
        tasks.changed(taskId);
      }
      run(ask);
      return ask.id;
    },
    // On start-up: every ask that was still going when the app stopped is watched again.
    resume() {
      const rows = db.prepare(`SELECT a.* FROM asks a WHERE a.status = 'running' OR (
        a.status = 'done' AND a.files != '[]' AND a.files_sent = 0 AND EXISTS (
          SELECT 1 FROM tasks t WHERE t.ref = a.ref AND t.status = 'working'
          AND t.start_pending = 0 AND t.turn_pending IS NULL
          AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id)
        )
      )`).all().map(load);
      for (const ask of rows) {
        // It had filed its task and was handing the files over: that was under way, so it is done.
        if (ask.ref) {
          // Older releases could stop in handOver while waiting for a slot, before
          // recording any durable task start. Recover that input, never replay a run.
          const task = getTask(db, ask.ref);
          const ran = task && db.prepare('SELECT 1 FROM task_runs WHERE task_id = ? LIMIT 1').get(task.id);
          if (task && ask.files.length && !ask.files_sent && !ran && !task.turn_pending && !task.start_pending) {
            attachments(ask.files).then((att) => handOver(ask.ref, ask, att)).then(() => finish(ask, { status: 'done', title: task.title })).catch((e) => log.error(`ask handover ${ask.id}: ${e.message}`));
          } else finish(ask, { status: 'done', title: task?.title || '' });
        } else run(ask);
      }
      return rows.length;
    },
    get(id) {
      const a = db.prepare('SELECT * FROM asks WHERE id = ?').get(String(id));
      if (!a) return null;
      // Its task: the one made when it was sent, then the one it was filed as or went into.
      const ref = a.filed_ref || a.ref || tasks?.askTask?.(a.id)?.ref || null;
      const task = ref ? getTask(db, ref) : null;
      // Filed by the intake while its run is still closing: shown as filed at once.
      const status = a.status === 'running' && (a.filed_ref || a.ref) ? 'filed' : a.status;
      return {
        status,
        ref: (!a.answer && ref) || null,
        title: task?.title || a.title || null,
        answer: a.answer || null,
        error: a.error || null,
        // The words went into a task that was there before them.
        ...(task && task.created_at < a.started ? { joined: true } : {}),
        ...(status === 'running' && a.note ? { note: a.note } : {}),
      };
    },
    cancel,
    // Every conversation in the Ask box, newest first (the Asks page): `limit` conversations, each
    // whole, those holding `q` in a question or answer when given, those before `before` (ms, the
    // newest ask of the last one shown) for the next page, or the one holding ask `id`.
    history({ userId = null, member = false, q = '', before = null, id = null, limit = 30 } = {}) {
      const where = [`status != 'cancelled'`, whose(member)];
      const args = [userId];
      const words = String(q || '').trim().slice(0, 200);
      if (words) {
        const like = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        where.push(`(text LIKE ? ESCAPE '\\' OR answer LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR ref LIKE ? ESCAPE '\\')`);
        args.push(like, like, like, like);
      }
      if (id) {
        where.push('COALESCE(session_id, id) = (SELECT COALESCE(session_id, id) FROM asks WHERE id = ?)');
        args.push(String(id));
      }
      const having = before ? 'HAVING last < ?' : '';
      const keys = db
        .prepare(`SELECT COALESCE(session_id, id) AS k, MAX(started) AS last FROM asks WHERE ${where.join(' AND ')} GROUP BY k ${having} ORDER BY last DESC LIMIT ?`)
        .all(...args, ...(before ? [Number(before)] : []), limit + 1);
      const more = keys.length > limit;
      const shown = keys.slice(0, limit);
      const all = shown.length ? db.prepare(`SELECT * FROM asks WHERE COALESCE(session_id, id) IN (SELECT value FROM json_each(?)) AND status != 'cancelled' ORDER BY started`).all(JSON.stringify(shown.map((k) => k.k))) : [];
      const threads = shown.map((k) => ({ key: k.k, last: k.last, asks: all.filter((a) => (a.session_id || a.id) === k.k).map(card) }));
      return { threads, more: more ? shown.at(-1).last : null };
    },
    stop() {
      stopped = true;
      // Waits for a run slot end with the process; the next start-up picks those asks up again.
      for (const a of live.values()) a.abort?.abort();
    },
  };
  return api;
}
