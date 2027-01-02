import { dashboardData, findWorkspace, workspaceById, workspaceData, workspaceIdOfChat } from './dashboard.js';
import { chatCards, chatScope, chatsList, inScope } from './chatcards.js';
import { refreshLooks, workspaceIcon } from './workspaces.js';
import { createLinkNames, sshDriveNames, youtubeNames } from './linknames.js';
import { createVoice } from './voice.js';
import { showTests, TESTS_COOKIE, withTests, notTest } from './testview.js';
import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { startSpawner } from './spawner.js';
import zlib from 'node:zlib';
import { ensureRunCode, errorHref, fillLinkCodes, isLinkCode, routineHref, runGroupHref, runGroupKey, runPathFor, sidOfRunCode } from './links.js';
import { atWork, brandTag, brandTags, byListed, countsForMe, tagsInUse, cleanTagName, deletedTask, ensureTag, tagSet, findBrand, findTag, getMeta, getTask, getTaskById, getTasksByIds, projectTaskIds, setDefaultBrand, setMeta, taskTitleByRef, importSeed, listTasks, markDoneRead, needsCounts, noAccessTimes, openDb, unreadDoneCount, openTagCounts, statusCounts, parseTags, tagList, taskOptions, TYPE_TAGS_SQL, withAllTags } from './db.js';
import { createAsk } from './ask.js';
import { createLater } from './later.js';
import { answerSender, createHeldYes } from './heldyes.js';
import { createRepeats, repeatBlock, taskIdsWithJobs } from './repeats.js';
import { repeatRows } from './repeatviews.js';
import { labelSends, sendNote, sendsFor } from './sends.js';
import { issueLessonKey, nameRuns, runKey } from './runscope.js';
import { isOutside, askPlace, asksWho, needsAsking, isOwner as companyOwner, mayOpenPrivate, openPrivate, ownersOnly, setPrivate, teamsOn, mustBeOwner, recordPerson, removeTeam, saveTeam, setPeople, setShares, setSharing, setStanding, startTeams, allTeams, peopleIn, team as teamRow, allOwners, commonSees, runSees, setAgentOff, keepProcessAccess, startsIn } from './teams.js';
import { filed, forgotten, listConnections, setConnection, mayLearn, mayReview, mayUse, memoryFor, workOf, removeSkill, sawConnections } from './teamuse.js';
import { askTeam, askTeams, lockedPage, personTeams, seesBit, skillCheckPage, teamsPage } from './teamsviews.js';
import { createAppFeedback } from './appfeedback.js';
import { createHelp, DEFAULT_RELAY, wantsPrivate } from './help.js';
import { feedbackPage, ticketPage } from './helpviews.js';
import { checkRuns, createWorkers } from './workers.js';
import { sshProcShow, sshProcsReader, sshProgressReader, sshTurnsReader, sshUnitReader } from './procs.js';
import { createNotifier, deviceName } from './notify.js';
import { saveQuiet, isQuiet } from './quiet.js';
import { ALERT_KINDS, FOLLOW, TELEGRAM_WHEN, migrateTelegramChat, readPrefs, savePrefs } from './prefs.js';
import { agentKey, createConnections } from './connections.js';
import { describeHost, fits, hostCapability } from './capability.js';
import { createMailer, mailBody } from './mail.js';
import { createSecretBox, loadMasterKey } from './secretbox.js';
import { createUrgent, openUrgent, MAX_WAIT_S } from './urgent.js';
import { createKeyAsks } from './keyasks.js';
import { createGate, KINDS as GATED_KINDS, recordFile } from './gated.js';
import { createSignInAsks, SIGN_IN_URL } from './signinasks.js';
import { firstSteps, hideFirstSteps, setupFirstSteps } from './firststeps.js';
import { createSkillFiles } from './skillfiles.js';
import { askedAfter, cardTitle, checkable, createConnectCards } from './connectcards.js';
import { viewerSession } from './viewer.js';
import { createSites, siteAddress, SITE_NAME } from './sites.js';
import { asksOpen, createSystems, saidOf, setupSystems, SYSTEMS, systemAt, systemsRoutes } from './clientsystems.js';
import { choicesFor, chosenNow, isHeld, keepUse, otherConnections, planFor, whoFills, whoUses, words } from './connectionuse.js';
import { askCards, connectionsList, myConnections, ownerCards, useCopyBox, usePage } from './connectionviews.js';
import { createWhatsApp, whatsappRoutes, startsTurn } from './whatsapp.js';
import { createSecondStep } from './secondstep.js';
import { amountOf, gatedRoutes } from './gatedroutes.js';
import { browserGates, commandAgents } from './agentcommand.js';
import { ACTIONS as OUT_ACTIONS, createOut, OUT, outGates } from './outgate.js';
import { createAiPeople } from './aipeople.js';
import { browserGone, companyPeople, personLeaves, setCompanyPeople, createPersonBrowsers, keyOfPerson, personOfHeld, personOfKey } from './personbrowsers.js';
import { SIGN_IN_PROVIDERS, AI_KEYS, AI_PROVIDERS, createAiAccounts, keysFrom, memoryId, memoryWithout } from './aiaccounts.js';
import { createAiReady } from './aiready.js';
import { addPerson, createAuth, linkOf, makeLink, safeNext, setOwner, setPassword } from './auth.js';
import * as sv from './setupviews.js';
import { isSessionGone, isUnreachable } from './agents/shared.js';
import { AGENT_CONNECTIONS, createAgent, describeAgent, joinsItself, kindInfo, kindsOffered, limitedByRules, mainKind } from './agents/index.js';
import { loadClaudeSdk } from './agents/claude-code/index.js';
import { createAgentPool } from './agents/pool.js';
import { createTelegram } from './telegram.js';
import { createTaskService } from './tasks.js';
import { createCronSync, cronRunState } from './cronsync.js';
import { routineRunTasks, routineSkips, RUN_TASK_DAYS } from './runtasks.js';
import { agentName as displayAgent, createRoutineCost, loadAccountAliases, createRunSync, groupRuns, liveRuns, routineOutcomes, groupTitle, routineUsage, runTree, sshRunsReader, taskUsage, usageByAccount, usageByOwner } from './runs.js';
import { createReview, parkedOn } from './stale.js';
import { isSnoozed } from './snooze.js';
import { isPaused } from './pause.js';
import { createManage, DELETED_DAYS, putAway, sideProjects } from './manage.js';
import { deletedTaskPage, putAwayPage } from './manageviews.js';
import { hasStaffOverview, staffOverview } from './staffoverview.js';
import { answerWho, askFirst, chosenAssistant, giveAssistant, whoCards, whoHref, whoPage } from './whosees.js';
import { approveProject, getProjectBySlug, overview, projectReviewCount, reopenProject } from './projects.js';
import { plainBrand } from './lookup.js';
import { getStrategy } from './strategy.js';
import { getProcess, processAreas, processHref, processIdOfChat, processMap, processOnProject, projectProcesses, setAgentNames } from './processes.js';
import { mcpHandler } from './mcp.js';
import { shownCall } from './stepsecrets.js';
import { groupSteps, grownTranscriptSoon, isInjected, refsIn, steerText, transcriptWorkSoon, unlookMade } from './timeline.js';
import { AGENT_FILE_MAX, AGENT_TASK_MAX, BOX_CALLS_MAX, BOX_WRONG_MAX, handsOver as kindOfName, createFiles, filesFetcherOf, PDF_PAGES, unavailable, extractFiles, ownFolder, fileKey, otherFolderTask, uploadCapBytes, DEFAULT_MEMBER_UPLOAD_GB, loadSharp } from './files.js';
import { Transform } from 'node:stream';
import { createTranscriber } from './transcribe.js';
import { createVoiceSends } from './voicesend.js';
import { SHARE_MAX_BYTES, SHARE_TARGET, shareTasks } from './share.js';
import { createSearch } from './search.js';
import { Readable } from 'node:stream';
import { openSet } from './questions.js';
import { createUsage, sshUsageReader } from './usage.js';
import { nextReset } from './workhold.js';
import { PRIORITIES, PRIORITY_LABELS, routineKey, writeHelperLimit, writeHelpersPerTask, writeLimit, writeRoutineLimit } from './slots.js';
import { createTokenUse, sshLedgerReader } from './tokens.js';
import { warmDb, worthWarming } from './dbcache.js';
import { hugePageLine, nameProcess, protection, protectionLine, protectionNeeded } from './memprotect.js';
import { cachedReads } from './cachedreads.js';
import { createUsageReporter } from './usagereport.js';
import { createWalSync } from './walsync.js';
import { prepareRamDb, leaveRamDb } from './ramdb.js';
import { PERIODS, tokenUsagePage } from './tokenviews.js';
import { appStopping, controlDirOf, isStopped, markStopping } from './bridge.js';
import { createLabeller } from './labeller.js';
import { knowsRoutes, startKnows } from './knowsrun.js';
import * as v from './views.js';
import { cardKey } from './cards.js';
import { markField, sameCard } from './samecard.js';
import { drawsButtons, press as pressAlert } from './alertactions.js';
import { appPages, appVersionOf, createRelay, forgetPerson, forgetSession, nativeDevices, registerDevice } from './nativeapp.js';
import { endedCards, shownHistory } from './shown.js';
import { names, readNamesFrom, refsToTitles, setNames, withAgentName } from './names.js';
import { cookieName, secureAttr } from './cookies.js';
import { withViewer, viewer } from './viewer.js';
import { ASSIGN, accountOwnerId, addAgent, agentById, agentCanSee, agentConnected, agentReady, agentWorkspaces, isLimited, saveAgentAccess, canSee, cleanName, scopeFor, isAdmin, isMainAgent, listAgents, listPeople, mainAgent, mayUseAgent, migrateNames, ownerIdOf, ownerName, pauseAgent, person, readyAgents, removeAgent, saveAgentAbout, setMainAgentKind, removePerson, savePerson, saveWorkspaceRule, severalAgents, taskMessages, taskPeople, tasksWorkedBy, visibleWorkspaces, workerOf, deleteBlockOf, deleteOwnAccount, workspaceRule, ownTakesTask, teamAgent, walledFrom, waitsFor } from './people.js';
import { captureConsole, createErrorLog, logPath } from './errors.js';
import { operatorSocket } from './operator.js';
import { agentsHeard } from './heard.js';
import { createGcWatch, createStallWatch, createWaitSampler } from './stall.js';
import { pageTurns } from './turns.js';
import Database from 'better-sqlite3';
import inspector from 'node:inspector';
import { isSelfAgent, selfAgent, setSelfAgent } from './self.js';
import { appBrand, loadBrand, LOGO_MAX, logoPng, removeLogo, saveColours, saveLogo } from './branding.js';
import { brandPage } from './brandviews.js';
import { appClock, loadClock, localeString, saveClock, zoneList } from './clock.js';
import { agentOfKey, createAgentKeys, issueAgentKey } from './agentkeys.js';
import { plainHttpFromOutside } from './plainhttp.js';
import { cspMiddleware, OPENER_POLICY, PERMISSIONS_POLICY } from './csp.js';
import { lockDown } from './filemodes.js';
import { baseUrlOf, chooseAlerts, cleanBaseUrl, codeOk, finishSetup, installSecrets, joinInstruction, markJoined, markOlderInstallSetUp, proofOk, saveBaseUrl, seedPathOf, setupCode, setupLogLine, setupProof, setupState, SETUP_PROOF_MS } from './firstrun.js';
import { dropEndSlashes } from './slashes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAB_COOKIE = 'inbox_tab';
const PERIOD_COOKIE = 'runs_period';
// Proof the setup link was opened with the right code (firstrun.js setupProof), for /setup only.
const SETUP_COOKIE = 'ttu_setup';
const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return ''; // not a cookie this app wrote
      }
    }
  }
  return '';
};

// A settled helper's transcript never changes, so what it holds for the card strip is worked out
// once and kept on its row. Without this every strip pass asked Hermes for every helper the task
// ever had (141 on one task), re-read whole transcripts once the held copies were pushed out, and
// asked again each pass about helpers whose sessions Hermes had pruned: Hermes builds each answer
// on its own thread, so that flood slowed page opens, the Ask box and routine starts (7 Dec 2026).
// The kept result is tied to the time the helper settled (a resumed helper settles again later)
// and to the transcript parser's source, so a parser change reads it again once.
const STRIP_PARSER = (() => {
  const h = crypto.createHash('sha1');
  for (const f of ['src/timeline.js', 'src/files.js', 'src/slashes.js', 'src/names.js', 'public/describe.js']) {
    try {
      h.update(fs.readFileSync(path.join(ROOT, f)));
    } catch {
      h.update(f);
    }
  }
  return h.digest('hex').slice(0, 12);
})();
const keptWork = (w) => (w.settled_at && w.status !== 'running' ? `${STRIP_PARSER}:${w.settled_at}` : null);
async function helperWork(db, workers, w) {
  const key = keptWork(w);
  if (key) {
    const row = db.prepare('SELECT strip_work FROM workers WHERE id = ?').get(w.id);
    let kept;
    try {
      kept = row?.strip_work ? JSON.parse(row.strip_work) : null;
    } catch {
      kept = null; // unreadable: worked out again below
    }
    if (kept?.k === key) return { files: kept.files.map((f) => ({ ...f })), made: { paths: new Set(kept.made.paths), dirs: new Set(kept.made.dirs), touched: new Set(kept.made.touched) } };
  }
  let gone = false;
  const src = await workers.source(w).catch((e) => {
    gone = isSessionGone(e);
    return null;
  });
  // Pruned from Hermes: nothing to read now or later. Any other failure (an outage) is tried again.
  const work = src ? await transcriptWorkSoon(src.msgs) : gone ? { files: [], made: { paths: new Set(), dirs: new Set(), touched: new Set() } } : null;
  if (key && work) {
    const made = { paths: [...work.made.paths], dirs: [...work.made.dirs], touched: [...work.made.touched] };
    db.prepare('UPDATE workers SET strip_work = ? WHERE id = ? AND settled_at = ?').run(JSON.stringify({ k: key, files: work.files, made }), w.id, w.settled_at);
  }
  return src ? work : null;
}

// Every file in a task, newest first: its own session, its workers' logs, and the owner's uploads.
export async function taskFiles({ db, adapter, workers }, task, messages = null) {
  const list = [];
  const made = { paths: new Set(), dirs: new Set(), touched: new Set() };
  const add = (work) => {
    work.made.paths.forEach((p) => made.paths.add(p));
    work.made.dirs.forEach((d) => made.dirs.add(d));
    work.made.touched.forEach((d) => made.touched.add(d));
  };
  if (task.session_id) {
    const work = await transcriptWorkSoon(messages || (await adapter.messages(task.session_id).catch(() => [])));
    add(work);
    list.push(...work.files);
  }
  let ref = task.ref;
  const exists = new Map();
  const isTask = (r) => {
    if (!exists.has(r)) exists.set(r, !!db.prepare('SELECT 1 FROM tasks WHERE ref = ? COLLATE NOCASE').get(r));
    return exists.get(r);
  };
  for (const w of workers ? workers.list(task.id) : []) {
    if (w.kind === 'cron_job') continue;
    // One transcript at a time with the event loop turning in between: helpers' histories already
    // held answer at once, and a task with many helpers otherwise ran as one stretch.
    await new Promise((r) => setImmediate(r));
    const work = await helperWork(db, workers, w);
    if (!work) continue;
    if (ref === undefined) ref = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(task.id)?.ref || null;
    const own = String(ref || '').toUpperCase();
    add(work);
    // A file a helper made for another task: a task can start helpers to build reports for two
    // other tasks; they work in those tasks' tmp folders and put the PDFs on those tasks' approval
    // cards, and without this both PDFs would fill the first task's Files. A file a helper's call made in
    // another task's work folder (tmpRefs), or handed to another task's record (handoff), belongs
    // to that task, unless the same helper also tied it to this one. Otherwise it stays here.
    const mine = new Set();
    const theirs = new Map();
    for (const f of work.files) {
      const k = fileKey(f);
      // Where the file itself sits says most: in this task's folder it is this task's, in another
      // task's tmp folder that task's; otherwise the folder the call worked in, or the record it
      // handed the file to (a helper can save shots in its own task's folder while reading another task's notes).
      const inside = f.type === 'path' ? refsIn(f.path) : [];
      const refs = inside.length ? inside : [f.to, ...(f.at || [])].filter(Boolean);
      if (!refs.length) continue;
      if (refs.includes(own) || (f.type === 'path' && ownFolder(f.path, own))) mine.add(k);
      else {
        const other = refs.find(isTask);
        if (other && !theirs.has(k)) theirs.set(k, other);
      }
    }
    // A helper's brief is the agent's instructions to it, not the owner's words: a file it names counts
    // the way a tool's output does, only when it is this task's (a fix helper's brief quoted the
    // path of another task's screenshot it was asked to keep off the card, and the card showed it).
    // Its replies stay its own words, but a file it made for another task is left out (elsewhere).
    for (const f of work.files) {
      const k = fileKey(f);
      const g = f.from === 'owner' ? { ...f, from: 'call' } : f;
      list.push(theirs.has(k) && !mine.has(k) ? { ...g, elsewhere: theirs.get(k) } : g);
    }
  }
  // A picture the task (or one of its helpers) made and later only listed is still its own.
  unlookMade(list, made, { skip: (f) => !!f.elsewhere });
  // An upload no message names (sent with the request, or kept by the app) is dated by when it came in.
  for (const u of db.prepare("SELECT id, created_at FROM files WHERE source = 'upload' AND task_id = ?").all(task.id)) list.push({ type: 'upload', id: u.id, ts: u.created_at || 0 });
  return list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

// Keeps a task card's image strip current: its newest images, whatever was said since.
// A task's history up to the run going now (its steps come from the live stream). The run starts
// at its own input, which Hermes stores a moment after the app records the start: cut at the
// newest owner message from around then, else at the start time itself. (A fixed margin before the
// start used to drop the end of a run that finished less than a second before the next began, so
// a run between two others vanished from the page.) Words the owner pushed into the run (Send
// now) and notices Hermes adds mid-turn are user rows inside the run, never where it began: cutting
// at one put the whole run so far in the history, above the message that started it, and again in
// the live area below. Hermes' stored rows are not always in time order (compaction
// stores the opening messages again with their old times), so every row is looked at.
export function beforeRun(messages, startedAt) {
  let cut = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || !m.timestamp || m.timestamp * 1000 < startedAt - 3000) continue;
    const content = String(m.content || '');
    if (steerText(content) !== null || isInjected(content)) continue;
    cut = i;
    break;
  }
  if (cut >= 0) return messages.slice(0, cut);
  return messages.filter((m) => !m.timestamp || m.timestamp * 1000 < startedAt);
}

// One at a time per task: every view, live refresh, run end and helper change asks, and on a busy
// task those asks came several at once, each reading every transcript again. An ask while
// one is going is folded into a single further pass with the newest ask's history, run once it ends.
const stripping = new Map();
export function updateStrip(ctx, task, messages = null) {
  if (!ctx?.files?.enabled || !task) return Promise.resolve();
  const going = stripping.get(task.id);
  if (going) {
    going.next = { ctx, task, messages };
    return (going.after ||= going.done.catch(() => {}).then(() => updateStrip(going.next.ctx, going.next.task, going.next.messages)));
  }
  const s = { done: null, next: null, after: null };
  s.done = stripOnce(ctx, task, messages).finally(() => stripping.get(task.id) === s && stripping.delete(task.id));
  stripping.set(task.id, s);
  return s.done;
}
async function stripOnce({ db, adapter, files, workers, changed = null }, task, messages) {
  const ids = await files.latestImages(await taskFiles({ db, adapter, workers }, task, messages), task.id, task.ref);
  const json = ids.length ? JSON.stringify(ids) : null;
  // When the strip was last worked out, so a restart only looks again at tasks changed since.
  db.prepare('UPDATE tasks SET strip_at = ? WHERE id = ?').run(Date.now(), task.id);
  // Compared with what is stored now: an earlier pass may have changed it since this task was read.
  const stored = db.prepare('SELECT recent_files FROM tasks WHERE id = ?').get(task.id);
  if (json === ((stored ? stored.recent_files : task.recent_files) || null)) return;
  db.prepare('UPDATE tasks SET recent_files = ? WHERE id = ?').run(json, task.id);
  // New thumbnails on the card: open lists refresh.
  changed?.(task.id);
}

// The app's own files the service worker keeps for offline opening: every script and the stylesheet.
export function shellFiles(dir = path.join(ROOT, 'public')) {
  const walk = (d, pre = '') =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'brand' ? [] : walk(path.join(d, e.name), `${pre}${e.name}/`)) : /\.(m?js|css)$/.test(e.name) && e.name !== 'sw.js' ? [`${pre}${e.name}`] : []));
  return walk(dir).sort();
}

export function serviceWorkerScript(version, dir = path.join(ROOT, 'public')) {
  return fs
    .readFileSync(path.join(dir, 'sw.js'), 'utf8')
    .replace("const BUILD = 'dev';", `const BUILD = ${JSON.stringify(String(version || 'dev'))};`)
    .replace('const FILES = [];', `const FILES = ${JSON.stringify(shellFiles(dir))};`);
}

// Hub changes the open pages are not told about: a run's step-by-step progress
// ('event') is for the open task's own stream; lists keep their "Now:" line current on their own
// 15 s refresh. Sent to every page, it made each one fetch its whole list after every step (405 of
// 456 messages in two minutes, measured live).
export const LIST_QUIET = new Set(['event']);

// TRUST_PROXY: which proxy's X-Forwarded-For says who the visitor is (their address is what the
// login lock counts). Loopback (a proxy on this machine) unless set: a Docker or other-host proxy is
// named by address or range ('loopback, 172.18.0.0/16'), or as a hop count ('1'). Anything Express's
// 'trust proxy' takes; that proxy must overwrite X-Forwarded-For, never pass on the visitor's own.
export function trustProxyOf(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'loopback';
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  return s;
}

// A file the app chose (never a path from a request), sent from its own folder. res.sendFile(abs)
// refuses any path with a dot folder in it, and the install script keeps the data in
// ~/.local/share/<name>, so every upload, thumbnail and agent file answered 500 there. With root set,
// send checks only the file's own name: a hidden file is still never served.
export const sendFrom = (res, file, opts = {}) => res.sendFile(path.basename(file), { ...opts, root: path.dirname(file) });

// When this process started: a page waiting out a restart (switching the agent) sees it change.
const STARTED_AT = Date.now();
// Whether something brings the app back after it exits (systemd sets INVOCATION_ID; the Docker
// image runs with a restart policy; RESTARTS=1 says so for anything else). The service's own
// shutdown exits 0, and both systemd (Restart=always) and Docker (unless-stopped) start it again.
export const supervised = (env = process.env) => !!(env.INVOCATION_ID || env.RESTARTS === '1' || fs.existsSync('/.dockerenv'));

export function createApp({ aiEach = false, diskCopy = null, operatorLogins = [], systems = null, whatsapp = null, browserGate = null, outGate = null, gateBox = null, gateShip = null, trustProxy = 'loopback', voice = null, voiceSends = null, db, tasks, adapter, labeller, ask, later = null, repeats = null, heldYes = null, workers = null, notifier = null, auth = null, files = null, linkNames = null, errors = null, usage = null, tokens = null, feedback = null, runSync = null, urgent = null, urgentToken = '', mcpToken, agentKeys = null, keyAsks = null, aiAccounts = null, aiAgents = null, aiReady = null, mailer = null, addons = [], uploadMaxBytes = 200 * 1024 * 1024, shareMaxBytes = SHARE_MAX_BYTES, version = 'dev', log = console, stalls = null, connections = null, setup = null, help = null, voiceTyped = () => !!connections?.on('transcribe'), relay = null, knows = null }) {
  // Connections: main() passes the app's own (sealed with its master key); tests get one
  // with a throwaway key.
  connections = connections || createConnections({ db, box: createSecretBox(crypto.randomBytes(32)), log });
  // Urgent requests; main() passes the one its timers run, tests get their own.
  keyAsks = keyAsks || createKeyAsks({ db, deliver: null, log });
  // Actions only a person can set off, and the second sign-in step they need (gated.js, secondstep.js).
  const gBox = gateBox || createSecretBox(crypto.randomBytes(32));
  const second = createSecondStep({ db, box: gBox });
  // With teams on, someone who only runs the settings is not an owner: they approve nothing and set none of this.
  const gateOwner = (u) => isAdmin(u) && (!teamsOn(db) || companyOwner(db, u.id));
  const signIns = createSignInAsks({ db });
  const peopleGate = [].concat(browserGate || []).find((g) => g.people);
  const personBrowsers = peopleGate ? createPersonBrowsers({
    db, sendKey: peopleGate.key, mayCompany: (id) => companyWho().includes(id),
    mayCompanyHere: (session) => mayUse(db, mainAgent(db), session, 'web-browser').ok,
  }) : null;
  // An owner is asked to give somebody more: on their devices too.
  if (knows?.wants) knows.wants.alert = (ids, title, line, url) => notifier?.tell?.({ ref: `access-${url}`, title, url }, line, ids, 'needs')?.catch?.((e) => log.error(`access notice: ${e.message}`));
  if (knows && personBrowsers) knows.pageOf = (session) => personBrowsers.pageOf(session);
  nameRuns(personBrowsers ? () => teamsOn(db) : false);
  // Somebody has left: their own browser goes, with every site they signed in to and their vault's token.
  let aiPeople = null; // set up with the AI accounts, below
  const browserGoes = (id) => {
    aiPeople?.leaves(id).catch((e) => log.error(`AI accounts: ${e.message}`));
    const k = personLeaves(db, id);
    if (!k) return;
    personBrowsers?.leaves(id);
    Promise.resolve(systems?.dropBrowser ? systems.dropBrowser(k).then(() => browserGone(db, k)) : null).catch((e) => log.error(`browser ${k} is still there, and goes before anybody has it again: ${e.message}`));
  };
  for (const k of personBrowsers?.waitingToGo() || []) personBrowsers.gone(k, systems?.dropBrowser).catch((e) => log.error(`browser ${k} is still there: ${e.message}`));
  // Who may sign an assistant's browser in, for what somebody is told before its saved logins are connected.
  const signInPeople = () => listPeople(db).filter((p) => p.role !== 'system' && gate.mayKind(p, 'web')).map((p) => ({ name: p.label || p.email.split('@')[0], runs: operatorLogins.includes(p.email.toLowerCase()) }));
  const orWords = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} or ${l.at(-1)}` : l[0] || 'An owner');
  // Systems connected from a task (connectcards.js). An owner past their second step is who can press the button.
  const cards = systems?.on && auth ? createConnectCards({ db, systems, owners: () => listPeople(db).filter((p) => gateOwner(p)), signers: () => signInPeople() }) : null;
  let sites = null; // set up with the browsers, below
  const cardWaits = (id) => !!cards?.openOn(id).length;
  // Back to work once nothing else on the task waits for a person.
  const freeTask = (id) => {
    const t = getTaskById(db, id);
    if (t?.status === 'needs_you' && !gate.waiting(id).length && !signIns.openOn(id).length && !cardWaits(id) && !skillFiles?.openOn(id).length) tasks.update(t.ref, { status: 'working', system: true });
  };
  // The task says whose turn it is: the owners', or the colleague's an owner asked for the login.
  const cardNeed = (c, to = null) => {
    const name = SYSTEMS[c.svc].name;
    const t = getTaskById(db, c.taskId);
    const own = cards.owners();
    const theirs = c.by && !own.some((p) => p.id === c.by);
    const needs = to ? (to === t.owner_id ? `Add the ${name} login` : `${person(db, to)?.label} has been asked to add the ${name} login`) : theirs ? `${orWords(own.map((p) => p.label))} needs to turn on ${name}` : cardTitle(c);
    tasks.update(t.ref, { status: 'needs_you', needs, system: true });
    tasks.hub?.emit('any', { type: 'task', ref: t.ref });
  };
  const cardsNeed = (svc, to = null) => cards.openAll().filter((c) => c.svc === svc).forEach((c) => cardNeed(c, to));
  const cardAsked = (task, c) => {
    const asker = c.by && !cards.owners().some((p) => p.id === c.by);
    cardNeed(c);
    const told = cards.owners().filter((p) => p.id !== c.by && (asker || p.id !== (task.owner_id ?? accountOwnerId(db)))).map((p) => p.id);
    if (asker) notifier?.tell?.({ ref: `connect-card-${c.id}`, title: cardTitle(c), url: `/admin/systems/${c.svc}?card=${c.id}` }, `${person(db, c.by)?.label} asked for this. You choose who can use it.`, told, 'needs')?.catch?.((e) => log.error(`connection alert: ${e.message}`));
  };
  // Any website or app, by signing the assistant's own browser in to it (sites.js). browsers and sites are set up below.
  const hasGate = [].concat(browserGate || []).length > 0;
  const refusal = (m) => Object.assign(new Error(m), { status: 400 });
  // Whose work may use that browser: the same answer its guard gets.
  const browserPeople = (k) => (teamsOn(db) && otherConnections(db, []).some((c) => c.name === 'web-browser') ? whoUses(db, 'web-browser', [k]) : whoFills(db, [k]));
  // With a browser each, whose work may use the company's logins: the people an owner picked, else those whose
  // workspace has the browser already. Nobody gets it by this being switched on.
  const companyWho = () => companyPeople(db) ?? browserPeople('main').people.map((p) => p.id);
  const mayBrowse = (k, uid) => uid == null || !teamsOn(db) || browserPeople(k).people.some((p) => p.id === uid);
  // Whether this task's work has it: what its guard goes by is the workspace, not the person.
  const hasBrowserHere = (k, task, uid) => !teamsOn(db) || browserPeople(k).places.some((w) => w.id === task.brand_id) || (uid != null && ownersOnly(db, uid, task.id));
  // A workspace without it: an owner gives it on the task, once.
  const askForBrowser = (task, { system, url, why }, by, k) => {
    const u = siteAddress(url);
    const place = db.prepare('SELECT name FROM brands WHERE id = ?').get(task.brand_id).name;
    const a = signIns.ask({ taskId: task.id, agent: k, url: u.href, name: String(system || u.hostname).trim().slice(0, 60), why: why || 'The assistant needs it for this task.', allow: task.brand_id });
    const own = listPeople(db).filter(gateOwner);
    tasks.update(task.ref, { status: 'needs_you', needs: by != null && own.some((p) => p.id === by) ? `Let ${place} use the assistant’s browser` : `${orWords(own.map((p) => p.label))} needs to let ${place} use the assistant’s browser`.slice(0, 290), system: true });
    notifier?.tell?.({ ...task, title: `Let ${place} use the assistant’s browser?` }, `It’s needed to connect ${a.name}.`, own.map((p) => p.id).filter((id) => id !== by))?.catch?.((e) => log.error(`browser alert: ${e.message}`));
    return { system: a.name, status: 'waiting for an owner', next: `${place} doesn’t have your browser yet. The task shows an owner one button to give it. Send only a summary with task_update (no status, needs, context, options or action), say so in a line, then end your turn. You get a turn when they have, and connect it then.` };
  };
  const usersOf = (k) => (personOfKey(k) != null ? listPeople(db).filter((p) => p.id === personOfKey(k)) : personBrowsers && k === 'main' ? listPeople(db).filter((p) => companyWho().includes(p.id)) : null)?.map((p) => ({ id: p.id, name: p.label })) ?? browserPeople(k).people;
  // Whose account it is, in words: the company's, or the one person's whose requests it is used for.
  const accountOf = (k) => (personOfKey(k) == null ? 'the company’s' : `${person(db, personOfKey(k))?.label || 'one person'}’s own, used only for what they ask for`);
  const peopleOf = (k) => usersOf(k).map((p) => p.name).join(', ');
  // Everybody but the one about to sign in, whose work can use this browser.
  const othersOn = (k, uid) => {
    if (personOfKey(k) != null) return ''; // somebody's own: nobody else's work
    return words(usersOf(k).filter((p) => p.id !== uid).map((p) => p.name));
  };
  // A sign-in that would show company money, pay or the like to people who aren't owners, in a browser whose sites can't
  // be kept to some of them: an owner opens it, having read who would get what. { names, shows }, or null: anybody who
  // may sign in does. a: { agent, name, site, shows: in the assistant's words }.
  const ownersFirst = (a) => {
    const svc = systemAt(a.name, a.site);
    const shows = a.shows || (svc && (SYSTEMS[svc].site.shows || SYSTEMS[svc].shows)) || '';
    if (!shows || a.allow || !teamsOn(db) || personOfKey(a.agent) != null) return null;
    const staff = usersOf(a.agent).filter((p) => !gateOwner(person(db, p.id)));
    return staff.length ? { names: words(staff.map((p) => p.name)), shows } : null;
  };
  // Who may sign the browser in for what was asked on a task. Anybody an owner lets approve sending on websites, as
  // before. And somebody on the staff, for an ordinary website with a login of their own, where the browser is one their
  // work uses anyway: they are let in to that site alone (guest, the gate holds them to it). Never where it shows money
  // or the like, where a login is saved for it, or where somebody else has connected it.
  const staffMaySign = (a, u) => {
    const at = a?.site?.replace(/\.+$/, '');
    if (!u || !a?.open || a.allow || !a.own || !teamsOn(db) || !sites?.staffSignIn() || ownersFirst(a)) return false;
    const t = getTaskById(db, a.taskId);
    const p = person(db, u.id);
    if (!t || !p || p.role === 'system' || !canSee(db, p, t) || !usersOf(a.agent).some((x) => x.id === p.id) || !browserPeople(a.agent).places.some((w) => w.id === t.brand_id)) return false;
    return !sites.on(a.agent).some((r) => (at === r.site || at.endsWith(`.${r.site}`) || r.site.endsWith(`.${at}`)) && r.by_user !== p.id);
  };
  const maySignAs = (a, u) => (personOfKey(a.agent) != null ? personOfKey(a.agent) === u.id : maySign(a, u));
  const mayStopAsk = (a, t, u) => gateOwner(u) || ownerIdOf(db, t) === u.id || (!a.allow && (personOfKey(a.agent) != null ? personOfKey(a.agent) === u.id : maySign(a, u)));
  const maySign = (a, u) => (gate.mayKind(u, 'web') && (!ownersFirst(a) || gateOwner(u))) || staffMaySign(a, u);
  // Whether a task's work may use one of the look-up systems: the answer its guard would get.
  const worksOn = (svc, t) => {
    if (!teamsOn(db)) return true;
    const w = workerOf(db, t);
    const a = w.type === 'agent' ? agentById(db, w.id) : mainAgent(db);
    if (!isHeld(db, a)) return true;
    const c = listConnections(db, a.id).find((x) => x.name === svc);
    return c?.used_by === 'everyone' || (c?.used_by === 'teams' && c.teams.includes(t.brand_id)) || (!!c && ownersOnly(db, ownerIdOf(db, t), t.id));
  };
  const siteLine = (row, event, by, more = {}) => gate.record({ event, site: row.site, by, name: by == null ? '' : person(db, by)?.label || 'Someone', ...(row.browser === 'main' ? {} : { agent: row.browser }), ...more });
  const hostOf = (url) => { try { return url ? siteAddress(url).hostname : ''; } catch { return ''; } };
  async function connectSite(task, { system, url, why, login, kind, shows = '', whose = null }, by, agent) {
    const sid = getTaskById(db, task.id)?.session_id;
    const each = personBrowsers && agent === 'main';
    if (kind === 'use') {
      if (!each) throw refusal('There is only one account for each site here. Nothing was done.');
      const r = personBrowsers.use(sid, url ? siteAddress(url).href : '', whose);
      if (!r.ok) throw refusal(r.why);
      return { system, account: accountOf(r.browser), status: 'chosen', next: 'Open it in your browser now and carry on. This work keeps to that account until you choose again.' };
    }
    // Asked for by name alone: looked for among the accounts this work may use.
    const at = !url && each ? personBrowsers.usable(sid).filter((b) => sites.find(b, system) && (!whose || (whose === 'company') === (b === 'main'))) : [];
    if (at.length > 1) throw refusal(`There are two accounts called ${system}, the company's and one of the person who asked. Call this again with whose (company or person). Nothing was done.`);
    const named = at[0] || null;
    if (!url && !named && each) throw refusal(kind === 'disconnect' ? `${system} isn’t connected for this work. Nothing was done.` : `Find the address ${system || 'the site'} signs in at and give it as url (${SIGN_IN_URL.most}). Nothing was done.`);
    const k = named || signIns.whose?.(task, url, agent, whose) || agent;
    // Where it goes decides, never what it is called: an address given with the name of a site already connected is still
    // somewhere new, and has an owner asked like anywhere else.
    const atUrl = url ? sites.on(k).find((r) => { const h = siteAddress(url).hostname; return h === r.site || h.endsWith(`.${r.site}`); }) || null : null;
    const row = url && kind !== 'disconnect' ? atUrl : sites.find(k, system) || atUrl;
    if (kind === 'disconnect') {
      if (!row) throw refusal(`${system} isn’t connected. Nothing was done.`);
      // Those that share its sign-in go too, so each has to be theirs.
      const notTheirs = by != null && personOfKey(k) == null && !gateOwner(person(db, by)) ? [row, ...sites.sharing(row)].find((x) => x.by_user !== by) : null;
      if (notTheirs) throw refusal(`Only an owner, or ${person(db, notTheirs.by_user)?.label || 'whoever connected it'}, can disconnect ${notTheirs.name}${notTheirs.id === row.id ? '' : `, which shares a sign-in with ${row.name}`}. Nothing was done.`);
      const { gone } = await sites.remove(row.id);
      for (const g of gone) siteLine(g, 'site disconnected', by);
      return { system: row.name, status: 'disconnected', next: `Disconnected: ${words(gone.map((g) => g.name))}${gone.length > 1 ? ', which share a sign-in' : ''}. Say so in a line.` };
    }
    if (!url && !row) throw refusal(`Find the address ${system || 'the site'} signs in at and give it as url (${SIGN_IN_URL.most}). Nothing was done.`);
    const u = siteAddress(url || row.url);
    const name = String(system || row?.name || u.hostname.replace(/^www\./, '')).trim();
    SITE_NAME.check(name);
    if (await sites.acts(k, u.href)) throw refusal(`That address does something by being opened, or leads to one that does, so it can’t be where ${name} is signed in to. Give the address of its sign-in page on its own, without what comes after it. Nothing was done.`);
    const first = row ? null : ownersFirst({ agent: k, name, site: u.hostname, shows });
    const svc = cards && teamsOn(db) && personOfKey(k) == null ? systemAt(row ? '' : name, u.hostname) : null;
    const here = cards ? await systems.all().catch(() => null) : null;
    if (svc) {
      // Its look-ups are on for fewer people than use this browser: its website would hand them what an owner kept back.
      if (!here) throw refusal(`Who can use ${SYSTEMS[svc].name} couldn’t be checked just now, so nothing was done. Try again in a few minutes.`);
      const on = here.on[svc] || [];
      const has = on.length ? whoUses(db, svc, on).people.map((p) => p.id) : null;
      if (has && usersOf(k).some((p) => !has.includes(p.id))) throw refusal(`${SYSTEMS[svc].name} isn’t on for everyone who shares this browser, and signing in to its website here would show it to all of them. Nothing was done. Don’t look for another way to reach it. Say that a company owner chooses who can use it, and if the person this is for is one, offer to do this in a private task.`);
    }
    // One that needs an owner's say is never signed in to before they have given it, saved login or not.
    const r = first ? { state: (await sites.never(k, u.href)) ? 'never' : 'person', why: '', filled: [] } : await sites.signIn(k, { url: u.href, login: String(login || '').slice(0, 120) }).catch(() => ({ state: 'person', why: '', filled: [] }));
    const used = [...new Set((r.filled || []).map((f) => f.login))].join(', ');
    if (r.state === 'never') throw refusal(`${name} can’t be connected: the assistant’s browser is never signed in to banks, payment companies or TechTeamUp itself. Nothing was done. Say so plainly, and offer to work from a file they export.`);
    if (r.state === 'busy') return { system: name, status: 'busy', next: 'The browser is in use for another sign-in. Wait a minute and call this again.' };
    if (r.state === 'which') return { system: name, status: 'several logins', logins: r.titles, next: 'Ask which one to use, unless it is plain from the work, then call this again with login.' };
    if (used) siteLine({ site: u.hostname, browser: k }, r.state === 'in' ? 'signed itself in' : 'could not sign itself in', by, { login: used, ...(r.state === 'in' ? {} : { why: r.why }) });
    // No form there and no login saved for it: nobody has vouched for that site, so a person opens it first. Otherwise a
    // page the assistant was told to read could have itself added to the list.
    if (r.state === 'in' || (r.state === 'none' && (r.saved || row))) {
      const c = await sites.add(k, { url: u.href, name, by });
      if (c.fresh) siteLine(c, 'site connected', by);
      return { system: c.name, site: c.site, status: r.state === 'in' ? 'connected' : 'open', next: r.state === 'in' ? `You’re signed in. Open it in your browser now, make one small real look-up, and tell them it works with what you saw. Then carry on with what they wanted, setting up there yourself whatever it needs. ${peopleOf(k)} can have you use it.` : 'There was no sign-in form on that page, so you may be signed in already. Open it and look. If you are signed out, find the page that has the form and call this again with its address.' };
    }
    const saved = /1Password isn't connected|no login saved/.test(r.why || '') || ['off', 'none'].includes(r.state);
    const a = signIns.ask({ taskId: task.id, agent: k, url: u.href, name, why: why || 'The assistant needs it for this task.', left: saved ? '' : r.why || '', shows, own: !first && saved && r.state !== 'off' });
    signIns.asked?.(task, a, by);
    const offer = /1Password isn't connected/.test(r.why || '') && here?.offered.includes('onepassword') && by != null && gateOwner(person(db, by));
    if (first) return { system: name, site: u.hostname, status: 'waiting for an owner', next: `The task shows a company owner one button, Open ${name}, and says that ${first.names} could then ask about ${first.shows}, because they share this browser. Send only a summary with task_update (no status, needs, context, options or action), say in a line that an owner decides, then end your turn.${first && svc && here?.offered.includes(svc) ? ` If they would rather keep it to owners, call this again with system ${SYSTEMS[svc].name} and how lookups: that link can be kept to them.` : ''}` };
    return { system: name, site: u.hostname, status: 'waiting for a person to sign in', because: r.why || undefined, next: `The task shows them one button, Open ${name}. Send only a summary with task_update (no status, needs, context, options or action), say in a line that they sign in there and you do the rest, then end your turn.${offer ? ' You can add that with 1Password connected (connection_request, system onepassword) you would sign in by yourself next time.' : ''}` };
  }
  const cardTools = (cards || hasGate) && {
    async list(scope, check, agent = 'main', sees = undefined) {
      const uid = scope?.userId ?? null;
      const said = cards ? await cards.list({ userId: uid, at: scope ? scope.taskId ?? scope.place ?? null : null, taskId: scope?.taskId ?? null, sees }) : { connections: [], cards_open: [] };
      const me = agent === 'main' ? mainAgent(db) : listAgents(db).find((a) => a.key === agent);
      const session = scope?.taskId ? getTaskById(db, scope.taskId)?.session_id : null;
      for (const r of said.connections) { const more = r.status === 'connected' ? out.instead(me, session, r.system) : null; if (more) r.beyond_the_look_ups = more; }
      const on = scope?.taskId ? getTaskById(db, scope.taskId) : null;
      // With a browser each: the sites of the person this work is for, and the company's.
      const each = personBrowsers && agent === 'main';
      if (hasGate && browsers.has(agent) && (each || (on ? hasBrowserHere(agent, on, uid) : mayBrowse(agent, uid)))) {
        const from = !each ? [agent] : on ? personBrowsers.usable(on.session_id) : [];
        said.connections.unshift(...from.flatMap((k) => sites.on(k).map((r) => ({ system: r.name, site: r.site, open_at: r.url, status: 'connected', how: 'signed in, in your browser', ...(each ? { account: accountOf(k) } : {}), can_use: peopleOf(k) }))));
        said.anything_else = 'Any other website, app or platform: connect it yourself with connection_request (its name and the address it signs in at). It doesn’t have to be listed here.';
      }
      if (!check) return said;
      const { test: it, said: answer } = askedAfter(said, check);
      if (answer) return { ...said, check: answer };
      if (!it) throw refusal(`That isn’t the name of anything you can use here. Nothing was tested. ${said.connections.length ? `You can check ${checkable(said)}.` : 'There is nothing here to check.'}${hasGate ? ' For any other website, open it in your browser and look.' : ''}`);
      const has = await systems.all();
      const works = await systems.run(has.on[it.system]?.[0], 'check', it.system).then((x) => ({ works: true, said: x.message }), (e) => ({ works: false, said: e.message }));
      return { ...said, check: { system: it.name, status: it.status, tested: true, ...works } };
    },
    async request(task, { system = '', kind = 'connect', who, how: asked = '', ...rest }, scope, agent = 'main') {
      const how = asked || 'website';
      const other = kind === 'connect' && !asked && rest.whose !== 'person' ? out.instead(agent === 'main' ? mainAgent(db) : listAgents(db).find((a) => a.key === agent), task.session_id, system) : null;
      if (other) return { system, status: 'nobody was asked', next: `${other} If that can’t give what the work needs, call this again with how website.` };
      const svc = Object.keys(SYSTEMS).find((x) => x === String(system).trim().toLowerCase() || SYSTEMS[x].name.toLowerCase() === String(system).trim().toLowerCase()) || (how === 'lookups' ? systemAt(system, hostOf(rest.url)) : null);
      // With a browser each, the account is that of whoever this task's turn is for. A turn for somebody else, on another
      // task, can't ask in their name.
      const turn = personBrowsers && agent === 'main' ? personBrowsers.workOf(getTaskById(db, task.id)?.session_id) : null;
      if (turn != null && turn !== scope?.userId) throw refusal(`${task.ref} is being worked on for somebody else just now. Ask on the task you are working on. Nothing was done.`);
      const by = scope?.userId ?? turn ?? ownerIdOf(db, task) ?? null;
      const site = hasGate && browsers.has(agent) && svc !== 'onepassword' && how !== 'lookups' && kind !== 'who';
      // Its look-ups are what is connected, so changing or ending "it" means those.
      // With a browser each, theirs and the company's are both looked in, and whose says it is one of those.
      const known = site ? (personBrowsers && agent === 'main' ? personBrowsers.usable(getTaskById(db, task.id)?.session_id) : [agent]).map((k) => sites.find(k, system)).find(Boolean) : null;
      const card = cards && svc && (!site || (!['connect', 'use'].includes(kind) && !rest.whose && !known && ((await systems.all().catch(() => null))?.on[svc] || []).length));
      if (site && !card) {
        if (kind !== 'disconnect' && !(personBrowsers && agent === 'main') && !hasBrowserHere(agent, task, by)) {
          if (!rest.url && !known) throw refusal(`Find the address ${system || 'the site'} signs in at and give it as url (${SIGN_IN_URL.most}). Nothing was done.`);
          return askForBrowser(task, { system, ...rest, url: rest.url || known.url }, by, agent);
        }
        return connectSite(task, { system, kind, ...rest }, by, agent);
      }
      if (how === 'lookups' && kind === 'connect') {
        // Only some systems have that link, and only where the server has them switched on.
        const links = cards ? ((await systems.all().catch(() => null))?.offered || []).filter((x) => !SYSTEMS[x].fills) : [];
        if (!svc || !links.includes(svc)) throw refusal(`${svc ? SYSTEMS[svc].name : system} has no separate look-up link here. ${links.length ? `Here only ${words(links.map((x) => SYSTEMS[x].name))} can be connected that way.` : 'Nothing here can be connected that way.'} ${hasGate && browsers.has(agent) ? 'Its website can be: call this again without how, giving url.' : 'If it gives out a key, use key_request with the steps for getting it.'} Nothing was asked.`);
      }
      if (!card) throw refusal(kind === 'who' ? `Everyone whose work uses this browser can use a website it is signed in to${hasGate ? ` (${peopleOf(agent)})` : ''}. An owner chooses which workspaces have the browser in Admin settings, Connections. Nothing was changed.` : `${system} can’t be connected this way here. If it gives out a key, use key_request with the steps for getting it. Nothing was asked.`);
      const c = await cards.ask({ task, svc, kind, who, by });
      cardAsked(task, c);
      return { ...cards.forAgent(c, !by || cards.owners().some((p) => p.id === by)), next: 'The card is on the task and the task shows it needs a person. Send only a summary with task_update (no status, needs, context, options or action). In your reply say in a line or two what the card will take them through and that you’re here if they get stuck, then end your turn.' };
    },
  };
  // Each connection is tested through the day. One its system refuses three hours running gets a task with the card for
  // a new login on it, once, so nobody finds out from a look-up that failed. No answer at all isn't a refusal.
  const defaultBrand = () => db.prepare('SELECT id FROM brands WHERE archived_at IS NULL ORDER BY id').get();
  const refusals = new Map();
  const tested = new Map();
  const watchConnections = async (now = Date.now()) => {
    const has = await systems.all().catch(() => null);
    for (const [svc, on] of Object.entries(has?.on || {})) {
      const n = refusals.get(svc) || 0;
      if (!n && now - (tested.get(svc) || 0) < 6 * 3600_000) continue;
      const r = await systems.run(on[0], 'check', svc).then(() => 'ok', (e) => (e.status === 502 ? 'silent' : 'refused'));
      if (r === 'silent') continue;
      tested.set(svc, now);
      const told = `connection_refused:${svc}`;
      if (r === 'ok') {
        refusals.delete(svc);
        if (getMeta(db, told)) setMeta(db, told, '');
        continue;
      }
      refusals.set(svc, n + 1);
      if (n + 1 < 3 || getMeta(db, told)) continue;
      setMeta(db, told, String(now));
      const given = chosenNow(db, svc, on);
      const first = choicesFor(db, on).find((c) => c.value[0] === 'w' && given.includes(c.value));
      const name = SYSTEMS[svc].name;
      const title = `${name} has stopped letting the assistant in`;
      const t = getTask(db, (await tasks.create({ brand: brandTag(db, first ? Number(first.value.slice(1)) : defaultBrand().id).name, title, brief: `${name} turned down the login three times in a row, an hour apart. The card on this task takes them through a new one.`, start: false, owner: String(accountOwnerId(db)), ...(teamsOn(db) && !first ? { isPrivate: true } : {}) })).ref);
      cardAsked(t, await cards.ask({ task: t, svc, kind: 'login', by: accountOwnerId(db) }));
    }
  };
  if (cards && !db.memory) setInterval(() => watchConnections().catch((e) => log.error(`connection check: ${e.message}`)), 3600_000).unref?.();
  // Something came of a connection: every card about it goes, and the assistant hears on each task it was asked on, once
  // it has it. Its server restarts it with the change only when nobody's work is running, which can take minutes, and
  // told sooner it would look for a tool it doesn't have yet.
  let telling = null;
  const tellCard = (c, t) => {
    if (!cards.told(c.id) || !t) return;
    Promise.resolve(tasks.note(t.ref, c.said, { source: 'Connections', act: true })).catch((e) => log.error(`connection note: ${e.message}`));
    tasks.hub?.emit('any', { type: 'task', ref: t.ref });
  };
  const tellCards = async () => {
    const wait = cards.untold();
    if (!wait.length) return;
    const has = await systems.all().catch(() => null);
    if (!has) return;
    for (const c of wait) {
      const t = getTaskById(db, c.taskId);
      const agent = t && workerOf(db, t).type === 'agent' ? workerOf(db, t).id : null;
      const key = agent == null || agent === mainAgent(db)?.id ? 'main' : listAgents(db).find((a) => a.id === agent)?.key;
      if (!has.settling.includes(key)) tellCard(c, t);
    }
  };
  const tellSoon = () => {
    if (telling || !cards.untold().length) return;
    telling = setTimeout(async () => {
      await tellCards().catch((e) => log.error(`connection note: ${e.message}`));
      telling = null;
      tellSoon();
    }, 4000);
    telling.unref?.();
  };
  if (cards) tellSoon();
  const cardsSettled = (svc, what, by, only = null, browser = null) => {
    const name = SYSTEMS[svc].name;
    const who = by ? person(db, by)?.label || 'Someone' : names.owner;
    let ref = null;
    for (const c of cards.openAll().filter((x) => x.svc === svc && (only == null || x.id === only) && (browser == null || x.place[0] === browser))) {
      const t = getTaskById(db, c.taskId);
      cards.finish(c.id, {
        connected: !SYSTEMS[svc].fills && t && !worksOn(svc, t) ? `${who} finished the card. ${name} isn’t on for the people who can read this task, so you can’t use it here. Say only that, in a line. If the person this is for is a company owner, offer to do what needed it in a private task.` : `${who} finished the card and ${name} is connected.${SYSTEMS[svc].fills ? ' It isn’t a tool of yours: connection_request and browser_sign_in use it to sign your browser in to a website, unless an owner has switched that off, and it fills in logins while a person signs it in. Carry on.' : ''}`,
        given: `${who} saved who can use ${name}.`,
        disconnected: `${who} disconnected ${name}.${SYSTEMS[svc].fills ? '' : ' You can’t look things up in it any more.'}`,
        cancelled: `${who} pressed Not now on the ${name} card, so nothing was changed. Don’t ask for it again unless they bring it up. If the work can go on without it, carry on.`,
      }[what]);
      if (!t) continue;
      ref = t.ref;
      freeTask(t.id);
      if (what === 'cancelled') tellCard(cards.get(c.id), t);
      tasks.hub?.emit('any', { type: 'task', ref: t.ref });
    }
    tellCards().catch((e) => log.error(`connection note: ${e.message}`)).finally(tellSoon);
    return ref;
  };
  const skillFiles = files?.dir ? createSkillFiles({ db, dir: files.dir, files }) : null;
  // The way out for agents' own commands, and what waits in it (outgate.js).
  const out = createOut({ db, gates: outGate || [], keyAsks });
  const gate = createGate({ db, box: gBox, isOwner: gateOwner, person: (u) => person(db, u.id)?.label || u.email || '', secondStep: (u, s) => second.passed(u.id, s), ship: gateShip, still: out.still, before: out.before, log });
  const mainAccounts = aiAccounts || createAiAccounts({ command: null, log });
  // Each person's own Claude and ChatGPT (aipeople.js). Off: the accounts are the company's, and only owners see them.
  aiPeople = aiEach && auth && mainAccounts.configured() ? createAiPeople({ db, accounts: mainAccounts, log, tell: (id, name) => notifier?.tell?.({ ref: 'ai-account', title: `Sign in to ${name} again`, url: ownAiUrl(id) }, `Your ${name} account was signed out of ${names.assistant}. Your work carries on with a colleague's until you sign in again.`, [id], 'needs') }) : null;
  const ownAiUrl = (id) => (isAdmin(person(db, id)) ? '/admin/ai-accounts' : '/connections');
  if (aiPeople) {
    const look = () => aiPeople.look().catch((e) => log.error(`AI accounts: ${e.message}`));
    setTimeout(look, 60_000).unref();
    setInterval(look, 30 * 60_000).unref();
  }
  urgent = urgent || createUrgent({ db, notifier, log, changed: () => tasks.hub?.emit('any', { type: 'urgent' }), deliver: (task, text) => tasks.message(task.ref, text, { via: 'Urgent request', now: true }), report: (task, text) => tasks.note(task.ref, text, { source: 'Urgent action' }) });
  const app = express();
  app.disable('x-powered-by');
  // Search: one search over everything, answering as the owner types. Its index fills
  // itself a slice at a time soon after start-up.
  const searcher = createSearch({ db, log });
  setTimeout(() => db.open && searcher.warm(), 1500).unref?.();
  const searchIcons = (results) => {
    const icons = {};
    for (const r of results) if (r.brand && !icons[r.brand]) icons[r.brand] = workspaceIcon(r.brand);
    return icons;
  };
  // Workspace icons and colours for this request's pages.
  app.use((req, res, next) => { refreshLooks(db); next(); });
  // Every request's start and end, so a freeze is recorded with the page it happened during.
  if (stalls) app.use(stalls.middleware);
  // Pages asked for together are drawn one per pass of the event loop (turns.js).
  app.use(pageTurns({ watch: stalls }));
  // No page of the app may be framed by another site or another app on this host (SAMEORIGIN and the
  // CSP's frame-ancestors 'self' both count the port): only the app itself, which shows its own pages in
  // a frame under a voice call (public/call.js),
  // nothing is sniffed into another type, and links out carry no task URLs.
  // An error's own words can repeat what was sent (a task ref from the address), so routes answer them
  // as plain text, with Content-Type set by name: code scanning doesn't know Express's type('text') and
  // reports those replies as HTML.
  // Scripts run only from the app and its own nonce-marked inline script (csp.js); the microphone
  // only for the app, no camera, location, payments or USB, and no window shared with another site.
  app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    res.setHeader('Cross-Origin-Opener-Policy', OPENER_POLICY);
    cspMiddleware(req, res, next);
  });
  app.set('trust proxy', trustProxyOf(trustProxy));
  // A release restart. server.close() stops new connections, but in Node a connection that is
  // busy at that moment stays kept-alive afterwards and goes on answering whatever the proxy
  // sends down it, until the process exits: pages then got "up for an hour" from the old
  // process mid-restart and logged the restart's 502s as faults. So every answer
  // written once shutdown has begun, including one that was already in progress, closes its
  // connection, and the proxy finds the new process instead.
  app.use((req, res, next) => {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (appStopping() && !this.headersSent) this.setHeader('Connection', 'close');
      // Nothing between the app and the person may keep a page, whatever its address ends in. Only where the answer has
      // no rule of its own, and not no-store: a browser then loads a page again on Back instead of showing it at once.
      if (!this.headersSent && !this.hasHeader('Cache-Control')) this.setHeader('Cache-Control', 'private, no-cache');
      return writeHead.apply(this, args);
    };
    next();
  });
  // Pages and JSON go gzipped to browsers that take it: a task page is 200-400KB of HTML,
  // about a tenth of that compressed, which matters on a phone. Live streams (res.write) and
  // files (sendFile) are left as they are.
  app.use((req, res, next) => {
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
    const send = res.send.bind(res);
    // Compressed on libuv's thread pool: gzipSync here took ~100 ms of the app's only thread for
    // a long task page and was part of its 1-2 s freezes.
    let compressing = false;
    res.send = (body) => {
      if (compressing) return res;
      if (typeof body !== 'string' || body.length < 2048 || res.getHeader('Content-Encoding')) return send(body);
      if (!res.getHeader('Content-Type')) res.type('html');
      compressing = true;
      zlib.gzip(body, { level: 6 }, (err, gz) => {
        if (res.headersSent || res.writableEnded) return;
        if (err) return send(body);
        res.setHeader('Content-Encoding', 'gzip');
        res.vary('Accept-Encoding');
        send(gz);
      });
      return res;
    };
    next();
  });
  // Pages for the phone app carry its bridge and glue; a browser gets them as before (nativeapp.js).
  // After the gzip step, so it sees the page as text.
  app.use(appPages({ asset: v.asset }));
  // Shared list renders (see /live-list): the change count they are kept against. Any
  // change on the hub, and any owner request that can change data, makes the next list fresh, so
  // what the owner just did shows at once. This sits before every route, so no page's POST gets
  // past it. Agents' calls (/mcp, several a second, mostly reads) and browser error reports are
  // left out: an agent's change is announced on the hub like any other.
  let listGen = 0;
  // A run's steps (LIST_QUIET) are not a change to any list: no page asks for its list after one, and
  // counting them made the pages asking after a real change each draw their own while a run was going.
  tasks.hub.on('any', (m) => {
    if (!LIST_QUIET.has(m?.type)) listGen++;
  });
  const NOT_OWNER_CHANGE = /^\/(mcp|api\/errors)(\/|$)/;
  // Every response says where in that count it stands (X-TTU-Gen): a read, the count when
  // it was asked (what it shows is at least that new); an owner's change, a new count taken once its
  // change is made, as its answer goes out. A page then never lets a list or task view asked before
  // its own tap finished put back what the tap changed: on a busy inbox the list is fetched about once
  // a second, so one already on its way came back after an Approve and showed the card and its
  // button again, and the owner tapped a second time. GEN_BOOT tells a page the app restarted (the
  // count starts again from 0).
  const GEN_BOOT = Date.now().toString(36);
  app.use((req, res, next) => {
    const change = req.method !== 'GET' && req.method !== 'HEAD' && !NOT_OWNER_CHANGE.test(req.path);
    const asked = listGen;
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (!this.headersSent && !this.hasHeader('X-TTU-Gen')) this.setHeader('X-TTU-Gen', `${GEN_BOOT}.${change ? ++listGen : asked}`);
      return writeHead.apply(this, args);
    };
    if (change) res.on('finish', () => listGen++);
    next();
  });

  v.setTaskTitles((ref) => taskTitleByRef(db, ref));
  v.setEstimateOf((t) => tasks.estimates.view(t));
  v.setAssetVersion(version);
  // The big picture chat: the header's Call button rings about all the work through it.
  let bigChatRef = null;
  // The Group chat the Call about all your work rings: found (or made) once calls are on, including
  // when they are connected while the app runs. Before that the button only explains how to set calls
  // up, so it needs no chat (and none is made for it).
  let bigChatAsked = false;
  const callRefNow = () => {
    if (!voice?.on) return 'CHAT-0';
    if (!bigChatRef && !bigChatAsked) {
      bigChatAsked = true;
      Promise.resolve(tasks.ensureChat?.(null)).then((c) => (bigChatRef = c?.ref || null), () => (bigChatAsked = false));
    }
    return bigChatRef;
  };
  callRefNow();
  // Hold all work: its state for the sidebar switch, with the suggested end time.
  const holdNav = () => {
    const u = usage?.peek() || null;
    return { ...tasks.holdState(), suggest: nextReset(u) };
  };
  // Who is looking: a member sees only their own work, so the parts of the frame that are
  // about the whole account (hold, usage, calls, other workspaces) are an admin's.
  const member = () => viewer()?.role === 'member';
  const viewerId = () => viewer()?.id ?? null;
  const tagsFor = () => {
    const ws = visibleWorkspaces(db, viewer());
    const live = tagList(db).filter((t) => !t.archived_at);
    return ws ? live.filter((t) => t.kind === 'brand' && ws.has(t.brand_id)) : live;
  };
  // The quick setup's state (firstrun.js): the strip above an admin's pages until it is finished.
  const setupCfg = { dataDir: path.join(ROOT, 'data'), addressFixed: true, joinHelp: null, ...(setup || {}) };
  const SETUP_ORDER = ['agent', 'alerts', 'join'];
  const pushOn = () => !!db.prepare('SELECT 1 FROM push_subs LIMIT 1').get();
  const setupNow = () => setupState(db, { agentOn: connections.on(agentKey('main')), alertsOn: pushOn() || connections.on('telegram'), selfJoin: joinsItself(setupCfg.kind) });
  // ai: the agent has no AI account to work with (aiready.js), shown before the setup's own line
  // and kept until one is connected, even once the setup is finished or hidden.
  const aiOf = () => aiReady || tasks?.aiReady || null;
  // Added agents whose accounts the install's command connects too (AGENT_COMMANDS_FOR): key -> { accounts, ready }.
  const aiAdded = () => [...(aiAgents || new Map())].map(([key, x]) => ({ key, agent: listAgents(db).find((a) => a.key === key), ...x })).filter((x) => x.agent);
  const setupNav = () => {
    const s = setupNow();
    const steps = !(s.done || !s.left);
    const lacking = [aiOf()?.prompt?.() ? { name: mainAgent(db)?.name, key: 'main' } : null, ...aiAdded().filter((x) => x.ready?.prompt?.()).map((x) => ({ name: x.agent.name, key: x.key }))].filter(Boolean);
    const ai = lacking.length > 0;
    return steps || ai ? { ...s, steps, ai, aiFor: lacking[0] || null } : null;
  };
  // The agents' keys as they are now: an admin can replace either in Admin settings > Agents
  // (agentkeys.js), and the old one stops working at once.
  const mcpKey = agentKeys ? agentKeys.mcp : typeof mcpToken === 'function' ? mcpToken : () => mcpToken || '';
  const urgentKey = agentKeys ? agentKeys.urgent : typeof urgentToken === 'function' ? urgentToken : () => urgentToken || '';
  const joinHelpOf = (kind) => AGENT_CONNECTIONS[String(kind || setupCfg.kind || '').toLowerCase()]?.joinHelp || setupCfg.joinHelp || null;
  // It holds the agent's own key, so an admin who isn't a company owner is never given it.
  const joinText = () => (mcpKey() && !viewer()?.runsSettings ? joinInstruction({ baseUrl: names.baseUrl, token: mcpKey(), joinHelp: joinHelpOf(setupCfg.kind) }) : '');
  // Several agents: a Call about all your work per agent (the main agent's rings the Group chat,
  // another's its own all-work chat, made once calls are on).
  const agentCallRef = new Map();
  const agentCallAsked = new Set();
  const callsNow = () => {
    if (member() || !severalAgents(db)) return null;
    return listAgents(db).filter((a) => isMainAgent(a) || agentReady(db, a)).map((a) => {
      if (isMainAgent(a)) return { name: a.name, ref: callRefNow() };
      if (!voice?.on) return { name: a.name, ref: `ACHAT-${a.id}` };
      if (!agentCallRef.has(a.id) && !agentCallAsked.has(a.id)) {
        agentCallAsked.add(a.id);
        Promise.resolve(tasks.ensureAgentChat?.(a)).then((c) => c?.ref && agentCallRef.set(a.id, c.ref), () => agentCallAsked.delete(a.id));
      }
      return { name: a.name, ref: agentCallRef.get(a.id) || null };
    });
  };
  // The sidebar's projects, which workspaces are unfolded on this device, and whether this person may change them.
  const sideOf = (req) => (member() ? null : { projects: sideProjects(db), open: new Set(String((req && cookieOf(req, cookieName('ttu_open'))) || '').split('.').map(Number)), change: true });
  setupFirstSteps(db);
  // The person's own getting-started list. A code is asked of whoever may approve something set up here.
  const firstOf = () => {
    const u = viewer();
    if (!u || !auth) return null;
    const approves = Object.keys(GATED_KINDS).some((k) => gate.mayKind(u, k)) && gate.systems().length > 0;
    return firstSteps(db, u.id, { needsCode: approves ? !second.has(u.id) : null, repeatsOn: !!repeats?.on });
  };
  // How long ago this person signed in on this device, or 'all' when nobody else has an account (public/mine.js).
  const signedFor = () => !viewer()?.signedAt ? null : db.prepare('SELECT 1 FROM users WHERE id <> ? LIMIT 1').get(viewerId()) ? Math.max(0, Date.now() - viewer().signedAt) : 'all';
  const nav = (req = null) => ({ me: viewerId(), signed: signedFor(), side: sideOf(req), hold: member() ? null : holdNav(), callRef: member() ? null : callRefNow(), calls: callsNow(), urgent: v.urgentHtml(openUrgent(db, Date.now(), viewerId()), Date.now(), { dock: true }), tags: tagsFor(), counts: needsCounts(db), projectReview: member() ? 0 : projectReviewCount(db), signedIn: !!auth, errors: !!errors && !member(), feedback: !!feedback?.enabled && !member() && !viewer()?.runsSettings, undo: !!heldYes && readPrefs(db, viewerId()).undo, help: help?.enabled ? { voice: !!voiceTyped(), private: !!help.private, unread: help.unread?.(viewerId()) || 0, past: !!help.any?.(viewerId()) } : null, usage: member() ? null : usage?.peek() || null, role: viewer()?.role || (auth ? 'admin' : null), runsSettings: !!viewer()?.runsSettings, setup: member() || !auth ? null : setupNav(), staffOverview: hasStaffOverview(db, viewer()), first: firstOf() });
  // Where a server error happened: the page or call, and the task it was about.
  const reqRef = (req) => decodeURIComponent((req.path.match(/^\/t\/([^/]+)/) || [])[1] || '') || null;
  const serverError = (req, e, kind = 'route', extra = {}) =>
    errors?.record({ source: 'server', kind, message: e.message || String(e), stack: e.stack, where: `${req.method} ${req.route?.path || req.path}`, route: `${req.method} ${req.path.startsWith('/reset/') ? logPath(req.originalUrl) : req.originalUrl}`.slice(0, 500), ref: reqRef(req), ...extra });

  // Access that was refused, and a machine caller with a wrong key: one line in the log.
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode !== 403 && !(res.statusCode === 401 && /^\/(mcp$|login$|api\/|files\/)/.test(req.path))) return;
      log.log(`refused ${res.statusCode} ${req.method} ${logPath(req.originalUrl)}${req.user ? ` person ${req.user.id}` : ''} from ${req.ip}`);
    });
    next();
  });

  // Any answer of 500 or more is an error, whatever produced it.
  if (errors) {
    app.use((req, res, next) => {
      res.on('finish', () => {
        if (res.statusCode >= 500 && !res.locals.errorRecorded && req.path !== '/mcp') {
          serverError(req, { message: `${req.method} ${req.route?.path || req.path} answered ${res.statusCode}` }, 'http', { detail: { status: res.statusCode } });
        }
      });
      next();
    });
  }
  const page = (res, opts) => res.type('html').send(v.layout({ nav: opts.setupPage ? { ...nav(res.req), setup: null } : nav(res.req), ...opts }));
  // A deleted task: its page offers to put it back, and nothing else reaches it.
  app.param('ref', (req, res, next, ref) => {
    const t = deletedTask(db, ref);
    if (!t) return next();
    // Someone who may not see it is answered as for any task that isn't theirs (below), never told its title.
    if (req.user && !canSee(db, req.user, getTask(db, ref))) return next();
    if (req.method === 'GET' && req.accepts(['html', 'json']) === 'html' && req.path === `/t/${req.params.ref}`) return page(res, { title: t.title, page: 'wide', wide: deletedTaskPage(t) });
    return res.status(410).json({ error: 'That task was deleted.' });
  });
  // What a member may reach: their tasks (each checked by app.param('ref')), the files on
  // them, search over them, the Ask box, notifications and their urgent requests. Everything else
  // (the routines, processes, usage, runs, settings, people) is an admin's. Staff have an Overview of
  // their own workspaces (staffoverview.js); people from outside the company don't.
  const MEMBER_ROUTES = [
    ['GET', /^\/knows$/],
    ['GET', /^\/knows\/told$/],
    ['POST', /^\/knows\/told\/\d+$/],
    ['POST', /^\/knows\/\d+\/remove$/],
    ['POST', /^\/knows\/file\/[^/]+\/remove$/],
    ['POST', /^\/knows\/said\/[^/]+\/remove$/],
    ['GET', /^\/$/], ['GET', /^\/inbox$/], ['GET', /^\/queue$/], ['GET', /^\/live-list$/], ['GET', /^\/events$/], ['GET', /^\/api\/tab$/],
    ['GET', /^\/t\/[^/]+(\/(pane|partial|live|files|\d+|\d+\/partial|calls\/[^/]+|\d+\/calls\/[^/]+))?$/],
    ['POST', /^\/t\/[^/]+\/(message|approve|snooze|question|people|status|private|open|repeat\/\d+\/\w+)$/], ['POST', /^\/t\/[^/]+\/queued\/\d+\/\w+$/],
    ['PUT', /^\/t\/[^/]+\/upload$/], ['DELETE', /^\/uploads\/[^/]+$/],
    ['GET', /^\/files\/(meta|[^/]+(\/(thumb|pages|page\/\d+|still\/\d+))?)$/],
    ['GET', /^\/manage$/], ['POST', /^\/manage(\/undo)?$/], ['GET', /^\/archive$/], ['POST', /^\/done\/read$/], ['GET', /^\/search$/], ['GET', /^\/api\/search$/],
    ['GET', /^\/urgent$/], ['POST', /^\/u\/\d+\/answer$/],
    // Whether they may approve it is asked in gated.js, every time.
    ['GET', /^\/approve\/\d+$/], ['POST', /^\/approve\/\d+$/], ['GET', /^\/skill-check\/\d+(\/file\/sk[a-f0-9]{18})?$/], ['POST', /^\/skill-check\/\d+$/], ['GET', /^\/second-step$/], ['GET', /^\/approvals$/], ['GET', /^\/assistant-browser(\/ok)?$/], ['POST', /^\/assistant-browser(\/(done|saved|not-now|whose))?$/], ['POST', /^\/second-step$/],
    ['GET', /^\/connections$/], ['POST', /^\/connections\/(new|remove)$/], ['POST', /^\/connections\/ai\/(connect|remove|signin\/[^/]+\/(code|cancel))$/], ['GET', /^\/connections\/ai\/signin\/[^/]+$/], ['GET', /^\/connect\/\d+$/], ['POST', /^\/connect\/\d+$/], ['POST', /^\/connect\/card\/\d+\/(step|cancel)$/],
    ['GET', /^\/keys\/\d+$/], ['POST', /^\/keys\/\d+(\/cancel)?$/],
    ['POST', /^\/first-steps\/hide$/], ['GET', /^\/push\/(key|open)$/], ['POST', /^\/push\/(subscribe|unsubscribe|shown)$/],
    ['POST', /^\/api\/errors$/], ['POST', /^\/logout$/],
    // Help & feedback: anyone signed in can tell the TechTeamUp team (src/help.js).
    ['GET', /^\/api\/help\/\d+(\/picture)?$/], ['POST', /^\/api\/help(\/\d+\/(retry|reply))?$/], ['GET', /^\/feedback(\/\d+)?$/],
    // My settings: every person's own.
    ['GET', /^\/settings$/], ['POST', /^\/settings(\/test-alert)?$/], ['GET', /^\/settings\/delete-account$/], ['POST', /^\/settings\/delete-account$/],
    // Their own WhatsApp (whatsapp.js).
    ['GET', /^\/settings\/whatsapp(\/\w+\/state)?$/], ['POST', /^\/settings\/whatsapp\/\w+\/(link|chats|remove)$/],
    // The phone app hands over its device token for notifications (nativeapp.js).
    ['POST', /^\/api\/native\/push-token$/],
    // Send later: each person's own (checked in the routes, and again when it goes).
    ['GET', /^\/later$/], ['POST', /^\/later(\/[\w-]+\/\w+)?$/],
    ['GET', /^\/share(\/tasks)?$/], ['POST', /^\/share$/], ['POST', /^\/ask$/], ['PUT', /^\/ask\/upload$/], ['GET', /^\/ask\/[^/]+$/], ['POST', /^\/ask\/[^/]+\/cancel$/], ['GET', /^\/asks(\/[^/]+)?$/],
  ];
  const memberMay = (method, p) => MEMBER_ROUTES.some(([m, re]) => m === method && re.test(p)) || (method === 'GET' && p === '/overview' && hasStaffOverview(db, viewer()));
  // The agents for Admin settings, each with whether a member's runs with it rest on its rules.
  // How many open tasks each agent works (the main agent: every task with no worker set, too).
  const OPEN = "status IN ('needs_you', 'review', 'working', 'waiting')";
  const openWorkedBy = (a) => db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE worker = ? AND ${OPEN}`).get(`agent:${a.id}`).n + (isMainAgent(a) ? db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${OPEN} AND worker IS NULL`).get().n : 0);
  const agentsShown = () => listAgents(db).map((a) => ({ ...a, ruleLimited: limitedByRules(a.kind), main: isMainAgent(a), reach: agentWorkspaces(db, a) ? [...agentWorkspaces(db, a)] : null, connected: agentConnected(db, a), open: openWorkedBy(a) }));
  const agentsHub = setup?.agentsHub || null;
  const wantsJsonOf = (req) => req.is('json') || req.accepts(['html', 'json']) === 'json';
  function refuse(req, res, why, status = 403) {
    if (req.method === 'GET' && !wantsJsonOf(req)) return res.status(status).type('html').send(v.layout({ nav: nav(), title: 'Not for you', page: 'wide', wide: v.notFound(why, 'Not for you') }));
    return res.status(status).json({ error: why });
  }
  // The task's owner, or an admin: answers its questions, approves it, snoozes or pauses it.
  const ownsOrAdmin = (req, task) => !req.user || isAdmin(req.user) || (task && ownerIdOf(db, task) === req.user.id);
  // A link to a task that is gone and one to a task this person can't see say the same, so neither tells which.
  const NO_TASK_HERE = "This task has gone, or it's in a workspace you're not in.";
  const missing = (res, what) => res.status(404).type('html').send(v.layout({ nav: nav(), title: 'Not found', page: 'wide', wide: v.notFound(what) }));
  // The tag filter from ?tags=a,b (slugs or names); unknown ones (an old link) are dropped, and so is
  // one the person can't see, or naming it back would confirm that it exists.
  const knowsTag = (t) => {
    const ws = visibleWorkspaces(db, viewer());
    if (!ws || (t.brand_id && ws.has(t.brand_id))) return true;
    const s = scopeFor(db, viewer());
    return !!db.prepare(`SELECT 1 FROM task_tags x JOIN tasks t ON t.id = x.task_id WHERE x.tag_id = ?${s ? ` AND ${s.sql}` : ''} LIMIT 1`).get(t.id, ...(s?.args || []));
  };
  const activeTags = (raw) => {
    const out = [];
    for (const s of String(raw || '').split(',')) {
      const b = s.trim() && !findTag(db, s) && plainBrand(db, s);
      const t = b ? brandTag(db, b.id) : s.trim() && findTag(db, s);
      if (t && knowsTag(t) && !out.some((x) => x.id === t.id)) out.push(t);
    }
    return out;
  };
  const slugsOf = (active) => active.map((t) => t.slug);
  // Live "Now:" line for anything the assistant is running, including a Done task the owner just picked up again.
  // Where each task waiting for a run slot stands in the line, read once per render.
  const linePlaces = () => {
    const line = new Map((tasks.slots?.queue() || []).map((w) => [w.taskId, w]));
    return (t) => line.get(t.id) || null;
  };
  // Routine runs waiting in the same line; with tags chosen, only those routines.
  const lineRoutines = (active = [], rows = null) => {
    if (member()) return []; // the account's, never a member's
    const ws = (tasks.slots?.queue() || []).filter((w) => w.routine);
    if (!active.length || !ws.length) return ws;
    const ids = new Set((rows || routineRows(active)).map((t) => t.id));
    return ws.filter((w) => ids.has(w.routine.typeId));
  };
  // Every task waiting in line, whatever its status (a Done or Review task the owner wrote
  // to waits as Done until its turn starts), within the tags chosen: the In line lists draw from the
  // line itself, so no place in it is counted but not shown.
  const lineTasks = (active = []) => {
    const ids = (tasks.slots?.queue() || []).filter((w) => !w.routine).map((w) => w.taskId).filter(Number.isFinite);
    return ids.length ? listTasks(db, { tags: slugsOf(active), ids, limit: ids.length }) : [];
  };
  // going: the ids of tasks with a turn going, read once for a whole list (runningTaskIds) rather than
  // once or twice per row; without it, each task is looked up.
  const nowOf = (t, going = null) => {
    if (t.global_held_since) return null;
    const run = going ? going.has(t.id) : !!tasks.activeRun(t.id);
    return t.status === 'working' || run ? tasks.currentStep(t.id) || (run ? 'getting started' : null) : null;
  };
  const runningTaskIds = () => new Set(db.prepare("SELECT task_id FROM task_runs WHERE status = 'running'").all().map((r) => r.task_id));

  // Voice calls: the voice service's own API (its key, loopback).
  // A request about one task names the agent that works it (names.assistant): the Message box, the
  // Call button, the thread, and the voice service's call about it.
  app.param('ref', (req, res, next, ref) => {
    const t = names.several ? getTask(db, ref) : null;
    const w = t ? workerOf(db, t) : null;
    return w?.type === 'agent' ? withAgentName(w.name, next) : next();
  });
  voice?.routes(app);

  // Test tasks show only to a browser that opted in (an automated check's own login).
  app.use((req, res, next) => withTests(cookieOf(req, cookieName(TESTS_COOKIE)) === '1', next));

  // Everything needs a login except the MCP endpoint, the version check and what the
  // login page and installed app need to load.
  if (auth) {
    app.use(auth.middleware);
    // A button on the phone app's alert, pressed without opening the app (alertactions.js). It goes on as the request
    // the same button on the page makes, before anything below looks at who is asking or for what, so the same checks
    // decide it.
    app.post('/api/native/action', express.json({ limit: '8kb' }), (req, res, next) => {
      let go;
      try {
        go = pressAlert(db, req.body, { userId: req.user?.id ?? null, sessionHash: auth.session(req)?.token_hash || null });
      } catch (e) {
        if (!e.status) throw e;
        log.log(`alert button not carried out: ${e.message}`);
        return res.status(e.status).json({ error: e.message });
      }
      if (go.done) return res.json({ ok: true });
      res.on('finish', () => go.finish(res.statusCode < 400));
      log.log(`alert button: ${req.body.action} -> ${go.url}`);
      req.url = go.url;
      req.body = go.body;
      next();
    });
    // With teams on, an admin who isn't a company owner runs the settings, and everywhere else sees what
    // any person in their teams sees.
    app.use((req, res, next) => {
      if (req.user?.role === 'admin' && teamsOn(db) && !companyOwner(db, req.user.id)) {
        req.user = { ...req.user, runsSettings: true, role: /^\/(admin|people|setup)(\/|$)/i.test(req.path) ? 'admin' : 'member' };
      }
      next();
    });
    // Settings that would let whoever runs the app reach what a team keeps to itself (the agents and their
    // keys, the app's own email, which carries sign-in links) are a company owner's to change.
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.user?.runsSettings && /^\/(admin\/(agents|keys|ai-accounts|approvals|connections|teams)|setup)(\/|$)/i.test(req.path)) return refuse(req, res, 'Only a company owner can change this.');
      if (req.user && teamsOn(db)) {
        const who = req.user;
        req.user = { ...who, teams: { ask: () => askTeam(db, who), choices: () => askTeams(db, who) } };
      }
      next();
    });
    // Something kept on a device for one person (public/shareout.js) and sent once another has signed in there.
    app.use((req, res, next) => {
      const by = req.get('x-for-person');
      if (by && req.user && by !== String(req.user.id)) return res.status(409).json({ error: 'Someone else is signed in on this device.', otherPerson: true });
      next();
    });
    // Who is looking, for every list, count and badge in this request (viewer.js).
    // Somebody's own browser takes up to a minute to make, so it is made while they look round, not when they need it.
    if (personBrowsers) app.use((req, res, next) => {
      if (req.user?.id && req.method === 'GET' && String(req.headers.accept || '').includes('text/html')) personBrowsers.ready(keyOfPerson(req.user.id), systems?.makeBrowser, systems?.dropBrowser).catch((e) => log.error(`browser for ${keyOfPerson(req.user.id)}: ${e.message}`));
      next();
    });
    if (knows) app.use((req, res, next) => { knows.settle?.(db); next(); });
    app.use((req, res, next) => withViewer(req.user && (knows?.on() || knows?.sinceOf?.(db)) ? { ...req.user, knows: true } : req.user || null, next, req.user ? auth?.session?.(req)?.token_hash : null));
    // A member who may use one agent of several: the app names that agent for them (the Ask box goes to it).
    app.use((req, res, next) => {
      if (req.user?.role !== 'member' || !severalAgents(db)) return next();
      const mine = readyAgents(db, req.user);
      return mine.length === 1 ? withAgentName(mine[0].name, next, { only: true }) : next();
    });
    // A member reaches only their tasks and what working on them needs; the rest is an admin's.
    app.use((req, res, next) => {
      if (req.user?.role !== 'member') return next();
      const m = req.method === 'HEAD' ? 'GET' : req.method;
      if (memberMay(m, req.path)) return next();
      return refuse(req, res, 'Only an admin can open this.');
    });
    // Any task by its ref: a member sees only the ones they may (people.js canSee).
    app.param('ref', (req, res, next, ref) => {
      if (req.user?.role !== 'member' && !(req.user && teamsOn(db))) return next();
      const t = getTask(db, ref);
      if (t && canSee(db, req.user, t)) return next();
      // A company owner may open someone's private task by giving a reason (the page asks for it).
      if (t && req.user && teamsOn(db) && mayOpenPrivate(db, req.user.id, t.id) && ((req.method === 'POST' && /\/open$/.test(req.path)) || (req.method === 'GET' && req.path === `/t/${req.params.ref}` && req.accepts(['html', 'json']) === 'html'))) {
        req.lockedTask = t;
        return next();
      }
      if (req.method === 'GET' && req.accepts(['html', 'json']) === 'html') return missing(res, NO_TASK_HERE);
      return res.status(404).json({ error: `No task ${ref}.` });
    });
    app.get('/tests/view', (req, res) => {
      const on = String(req.query.on || '') === '1';
      res.append('Set-Cookie', `${cookieName(TESTS_COOKIE)}=${on ? '1' : ''}; Path=/; Max-Age=${on ? 86400 : 0}; SameSite=Lax`);
      res.set('Cache-Control', 'no-store').json({ tests: on });
    });
    app.get('/login', (req, res) => {
      if (auth.session(req)) return res.redirect(303, safeNext(req.query.next));
      res.type('html').send(v.loginPage({ next: safeNext(req.query.next), noOwner: !auth.hasOwner(), plain: plainHttpFromOutside(req), mailOn: !!mailer?.on }));
    });
    app.post('/login', express.urlencoded({ extended: false }), async (req, res) => {
      if (typeof req.body?.email !== 'string' || typeof req.body?.password !== 'string') return res.status(400).type('text').send('Email and password are required.');
      const r = await auth.login(req, res, req.body.email, req.body.password);
      if (r.ok) return res.redirect(303, safeNext(req.body.next));
      res.status(r.status).type('html').send(v.loginPage({ error: r.error, next: safeNext(req.body.next), email: req.body.email, noOwner: !auth.hasOwner(), plain: plainHttpFromOutside(req), mailOn: !!mailer?.on }));
    });
    app.post('/logout', (req, res) => {
      // Signing out on a phone stops that phone's notifications.
      forgetSession(db, relay, auth.session(req)?.token_hash);
      auth.logout(req, res);
      res.redirect(303, '/login');
    });
    // Forgot password and links that set a password (invites): only with Email connected. The answer
    // to a Forgot password never says whether the email has a login.
    const mailOn = () => !!mailer?.on;
    app.get('/forgot', (req, res) => {
      res.type('html').send(v.forgotPage({ mailOn: mailOn(), plain: plainHttpFromOutside(req) }));
    });
    app.post('/forgot', express.urlencoded({ extended: false }), async (req, res) => {
      if (!mailOn()) return res.status(400).type('html').send(v.forgotPage({ mailOn: false }));
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || !auth.forgotAllowed(req, email)) return res.status(email ? 429 : 400).type('html').send(v.forgotPage({ mailOn: true, email, error: email ? 'Too many requests. Try again in 15 minutes.' : 'Give the email you sign in with.' }));
      const user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
      // Sent after the answer, so how long it takes doesn't say whether the email has a login.
      if (user) setImmediate(() => sendLinkTo(user.id, 'reset').catch((e) => log.error(`reset link: ${e.message}`)));
      res.type('html').send(v.forgotPage({ mailOn: true, sent: email }));
    });
    app.get('/reset/:token', (req, res) => {
      const link = linkOf(db, req.params.token);
      res.status(link ? 200 : 400).type('html').send(v.resetPage({ token: req.params.token, email: link?.email || '', invite: link?.kind === 'invite', expired: !link }));
    });
    app.post('/reset/:token', express.urlencoded({ extended: false }), async (req, res) => {
      const link = linkOf(db, req.params.token);
      if (String(req.body?.password || '') !== String(req.body?.again || '')) return res.status(400).type('html').send(v.resetPage({ token: req.params.token, email: link?.email || '', invite: link?.kind === 'invite', expired: !link, error: 'The two passwords are not the same.' }));
      const r = await auth.useLink(req, res, req.params.token, req.body?.password);
      if (r.ok && link) second.passwordFromOthers(link.user_id); // an invite too: whoever reads that mailbox could have opened it
      if (r.ok) return res.redirect(303, '/');
      res.status(r.status).type('html').send(v.resetPage({ token: req.params.token, email: link?.email || '', invite: link?.kind === 'invite', expired: !linkOf(db, req.params.token), error: r.error }));
    });
  }

  // The app's own scripts and stylesheet load from /static/v/<build>/ (views.asset), so every
  // relative import a module makes stays inside that build: a newer page can never pair with an
  // older cached module. A build's files never change, so they cache for good; a page
  // still open from an earlier build gets the current files, marked not to be kept.
  const staticFiles = express.static(path.join(ROOT, 'public'), { maxAge: 0, cacheControl: false });
  app.use('/static/v/:build', (req, res, next) => {
    res.set('Cache-Control', req.params.build === version && version !== 'dev' ? 'public, max-age=31536000, immutable' : 'no-cache');
    staticFiles(req, res, next);
  });
  app.use('/static', express.static(path.join(ROOT, 'public'), { maxAge: 0 }));
  // The install's own logo (branding.js), on every page and before signing in.
  loadBrand(db);
  app.get('/logo/:file', (req, res, next) => {
    const png = logoPng(String(req.params.file).replace(/\.png$/, ''));
    if (!png) return next();
    res.set({ 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }).type('png').send(png);
  });
  app.use('/fonts/geist', express.static(path.join(ROOT, 'node_modules', '@fontsource-variable', 'geist', 'files'), { maxAge: '30d', immutable: true }));
  app.use('/fonts/geist-mono', express.static(path.join(ROOT, 'node_modules', '@fontsource-variable', 'geist-mono', 'files'), { maxAge: '30d', immutable: true }));
  // Installable app: opens straight to the inbox.
  app.get('/manifest.webmanifest', (req, res) =>
    res.type('application/manifest+json').send(JSON.stringify({
      name: 'TechTeamUp',
      short_name: 'TechTeamUp',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#0e0f10',
      theme_color: '#0e0f10',
      icons: [
        { src: '/static/brand/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/static/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/static/brand/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
      // In the phone's share menu: text, links and files go to a task or a new ask.
      share_target: SHARE_TARGET,
    })));
  // The service worker carries the build and the list of the app's files, so each release is a new
  // worker that pre-caches exactly that build (for opening offline) and drops the one before.
  const swScript = serviceWorkerScript(version);
  app.get('/sw.js', (req, res) => res.type('application/javascript').set('Cache-Control', 'no-cache').send(swScript));
  app.get('/favicon.ico', (req, res) => sendFrom(res, path.join(ROOT, 'public', 'brand', 'icon-192.png')));
  // The first time the agent comes in with the token, the setup's Join step shows it has joined.
  const mcpSeen = { done: false };
  // Assistants call from their own machines and send no Origin. A browser names the website it is on, and only the
  // app's own pages may call this from one.
  app.use('/mcp', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.headers.origin || !auth || auth.sameOrigin(req)) return next();
    res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: "This address isn't open to other websites." }, id: null });
  });
  app.all('/mcp', express.json({ limit: '2mb' }), (req, res, next) => {
    if (!mcpSeen.done && mcpKey()) {
      const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      const want = Buffer.from(String(mcpKey()));
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) {
        markJoined(db);
        mcpSeen.done = true;
      }
    }
    next();
  }, mcpHandler({ db, tasks, workers, urgent, keyAsks, notAKey: systems?.notAKey, connect: cardTools || null, gate, signIns, out, whatsapp, newWorkspace: (w) => notifier?.whoSees?.(w, whoHref(w.id))?.catch?.((e) => log.error(`workspace ${w.id}: ${e.message}`)), hasBrowser: (k) => browsers.has(k), skillFiles, repeats, adapter, knows, token: mcpKey, agentOfKey: (t) => agentOfKey(db, t), errors, log }));
  // The agent whose key a call carries, or null.
  const agentCalling = (req) => {
    const key = (String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i) || [])[1] || '';
    if (!key) return null;
    const got = Buffer.from(key);
    const want = Buffer.from(String((typeof mcpKey === 'function' ? mcpKey() : mcpKey) || ''));
    const id = got.length === want.length && crypto.timingSafeEqual(got, want) ? mainAgent(db)?.id : agentOfKey(db, key);
    return id == null ? null : agentById(db, id);
  };
  // The guard in an agent asks before each use of a connected account (teamuse.js mayUse), with the key it
  // already has for the tools above. Anything but a clear yes is a no there.
  app.post('/api/agent/may', express.json({ limit: '16kb' }), (req, res) => {
    const agent = agentCalling(req);
    if (!agent) return res.status(401).json({ ok: false, why: 'Unknown key.' });
    const b = req.body || {};
    if (Array.isArray(b.seen)) sawConnections(db, agent.id, b.seen.slice(0, 100));
    if (Array.isArray(b.forgotten)) forgotten(db, agent, b.forgotten);
    if (Array.isArray(b.filed)) filed(db, agent, b.filed);
    if (b.ai === true) return res.json({ ok: true, accounts: aiPeople && isMainAgent(agent) ? aiPeople.order(b.session) : null });
    if (typeof b.ai_order === 'string') {
      if (aiPeople && b.ai_order !== 'on') log.error(`AI accounts: people's own accounts are not being used first, because the agent's Hermes has changed (${b.ai_order.slice(0, 200)})`);
      return res.json({ ok: true });
    }
    if (b.memory) return res.json({ ok: true, memory: memoryFor(db, agent, b.session) });
    if (b.learn) return res.json(mayLearn(db, agent, b.session));
    if (b.review) {
      const r = mayReview(db, agent, b.session);
      return res.json({ ok: r.ok, ...(r.work ? { run: issueLessonKey(db, r.work, agent.id) } : {}) });
    }
    if (b.out === true) return res.json({ ...out.pass(agent, b.session), ...(knows?.on() ? { cut: true } : {}) });
    if (b.name == null) return res.json({ ok: true });
    // An individual browser opens only for private work. Company logins still require the workspace's browser
    // permission, as well as permission for everyone who can read what this turn produces.
    if (b.browser === true && ['web-browser', 'web-held'].includes(b.name) && personBrowsers && isMainAgent(agent)) {
      const s = personBrowsers.step(b.session, typeof b.url === 'string' ? b.url : null);
      if (!s.ok) return res.json(s);
      personBrowsers.ready(s.browser, systems?.makeBrowser, systems?.dropBrowser).catch((e) => log.error(`browser for ${s.browser}: ${e.message}`));
      return res.json({ ok: true, browser: s.browser, pass: s.pass, ...(knows?.on() ? { cut: true } : {}) });
    }
    const r = { ...mayUse(db, agent, b.session, String(b.name)), ...(knows?.on() ? { cut: true } : {}) };
    if (!r.ok) log.log?.(`connection ${String(b.name).slice(0, 64)} refused for a conversation of agent ${agent.id}`);
    res.json(r);
  });

  // What a connected system answered, cut to what everyone reading that conversation's work may have (records.js).
  // The key is looked at before anything of the answer is read.
  app.post('/api/agent/cut', (req, res, next) => { req.cutAgent = agentCalling(req); if (req.cutAgent) next(); else res.status(401).json({ ok: false }); }, express.json({ limit: '4mb' }), async (req, res) => {
    if (!knows) return res.json({ ok: true, whole: true });
    try { res.json(await knows.cut(req.cutAgent, req.body?.session, { tool: String(req.body?.tool || ''), text: String(req.body?.text ?? ''), args: req.body?.args && typeof req.body.args === 'object' ? req.body.args : {}, page: req.body?.page === true, command: req.body?.command === true })); } catch (e) { log.error?.(`cutting an answer: ${e.message}`); res.status(500).json({ ok: false }); }
  });

  // Files for an agent whose commands run in a box with no network (scripts/hermes-task-files): its add-on
  // carries a task's files in and what was made back out. Which task it is comes from the conversation the
  // agent is in (teamuse.js workOf), never from anything the model says, and only that task's files pass.
  // Every call passes two limits before any of its work is looked up: wrong keys in the last minute by address
  // (looked at before the key is), then each agent's own calls. The second is express-rate-limit, which code
  // scanning knows, so a route here that loses its limit is reported and one that has it isn't.
  const boxWrong = new Map();
  const boxAgent = (req, res, next) => {
    const now = Date.now();
    if (boxWrong.size > 5000) boxWrong.clear();
    let w = boxWrong.get(req.ip);
    if (w && now - w.at > 60_000) w = null;
    if (w?.n >= BOX_WRONG_MAX) return res.status(429).json({ error: 'Too many tries. Wait a minute.' });
    req.boxAgent = files ? agentCalling(req) : null;
    if (req.boxAgent) return next();
    boxWrong.set(req.ip, { at: w?.at ?? now, n: (w?.n || 0) + 1 });
    res.status(401).json({ error: 'Unknown key.' });
  };
  const boxCalls = rateLimit({
    windowMs: 60_000,
    limit: BOX_CALLS_MAX,
    keyGenerator: (req) => `agent ${req.boxAgent.id}`,
    message: { error: 'Too many files at once. Wait a minute.' },
    standardHeaders: false,
    legacyHeaders: false,
  });
  app.use('/api/agent/files', boxAgent, boxCalls);
  const boxWork = (req, res) => {
    const agent = req.boxAgent;
    const sid = String(req.query.session || '');
    const w = workOf(db, agent, sid);
    const askId = w && typeof w.at === 'number' ? null : db.prepare('SELECT id FROM asks WHERE session_id = ? ORDER BY started DESC LIMIT 1').get(sid)?.id ?? null;
    if (!w || (typeof w.at !== 'number' && askId == null)) return void res.status(404).json({ error: 'This conversation has no task, so it has no files.' });
    return { agent, uid: w.uid, at: w.at, taskId: typeof w.at === 'number' ? w.at : null, askId };
  };
  const boxFiles = (w) => boxAll(w).filter((f) => !knows || (!knows.sickFile?.(db, f.id) && (!knows.on() || (w.taskId != null ? knows.readersOfTask(db, w.taskId) : [w.uid]).every((u) => knows.mayFile(db, u, f.id)))));
  const boxAll = (w) => (w.taskId != null
    ? db.prepare("SELECT * FROM files WHERE source = 'upload' AND task_id = ? ORDER BY created_at, rowid").all(w.taskId)
    : filesOfAsk(w.askId).map((id) => files.row(id)).filter((f) => f?.source === 'upload'));
  // Its team skills' files come first, so a name both have means the task's own.
  const boxSkills = (w) => skillFiles?.readable({ uid: w.uid, at: w.at, agent: null }) || [];
  app.get('/api/agent/files', (req, res) => {
    const w = boxWork(req, res);
    if (w) res.set('Cache-Control', 'no-store').json({ files: [...boxSkills(w).map((f) => ({ id: f.id, name: f.name, size: f.size, skill: f.skill })), ...boxFiles(w).map((f) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime }))] });
  });
  app.get('/api/agent/files/:id', (req, res) => {
    const w = boxWork(req, res);
    if (!w) return;
    const k = boxSkills(w).find((x) => x.id === req.params.id);
    const kept = k && skillFiles.read(k);
    if (kept) return res.type('application/octet-stream').set('Cache-Control', 'no-store').send(kept);
    const f = boxFiles(w).find((x) => x.id === req.params.id);
    if (!f) return res.status(404).json({ error: 'No such file on this task.' });
    sendFrom(res.type('application/octet-stream').set('Cache-Control', 'no-store'), f.cached || f.path, { cacheControl: false });
  });
  app.put('/api/agent/files', async (req, res) => {
    const w = boxWork(req, res);
    if (!w) return;
    if (w.taskId == null) return res.status(409).json({ error: 'This request has no task yet: file it first, then hand the file over there.' });
    const cap = Math.min(uploadMaxBytes || AGENT_FILE_MAX, AGENT_FILE_MAX);
    const used = db.prepare("SELECT COALESCE(SUM(size), 0) n FROM files WHERE source = 'upload' AND sent_with = 'agent' AND task_id = ?").get(w.taskId).n;
    try {
      if (!kindOfName(req.query.name)) throw Object.assign(new Error('Only documents, pictures, video, audio, text and zip files can be handed over.'), { status: 415 });
      const f = await files.saveUpload({ name: req.query.name, mime: '', stream: req, taskId: w.taskId, by: null, maxBytes: cap, room: AGENT_TASK_MAX - used, length: req.headers['content-length'] });
      db.prepare("UPDATE files SET sent_with = 'agent' WHERE id = ?").run(f.id);
      res.json({ id: f.id, name: f.name, size: f.size, link: `/files/${f.id}` });
    } catch (e) {
      refuseUpload(req, res, e);
    }
  });

  app.get('/api/version', (req, res) => res.json({ version, started: STARTED_AT }));
  // Model usage left on the account the assistant runs on now (signed in only; no tokens).
  app.get('/api/usage', async (req, res) => {
    const u = usage ? await usage.get() : null;
    res.set('Cache-Control', 'no-store').json({ usage: u, html: v.usageBadge(u), left: v.usageLeft(u) });
  });
  // The browser tab title's figures: tasks needing the owner (the sidebar Inbox count)
  // and the usage left (the sidebar figure). Cheap, never waits on the usage host: a background
  // tab asks every 30 seconds.
  app.get('/api/tab', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ me: req.user?.id ?? null, needs: needsCounts(db).total, left: v.usageLeft(usage?.peek() || null) });
  });
  // up: seconds since this process started, so a page can tell a release restart from a fault.
  // While shutting down the old process still answers on connections the proxy kept open, with
  // its long uptime, so a page checking after a 502 read "up and settled" and logged the restart
  // as a fault. From the first moment of shutdown it says it is stopping instead (503),
  // which the page reads as a restart.
  app.get('/healthz', (req, res) => {
    const up = Math.round(process.uptime());
    res.set('Cache-Control', 'no-store');
    if (appStopping()) {
      res.locals.errorRecorded = true; // the right answer while stopping, not a fault
      return res.status(503).json({ ok: false, stopping: true, up });
    }
    // disk_copy: with the database in memory, whether everything is on disk too (walsync.js). A release waits for it.
    const copy = diskCopy?.();
    res.json({ ok: true, up, ...(copy ? { disk_copy: copy } : {}) });
  });

  // Inbox: one tab per status (Needs you, Review, Working, Waiting, Done) with counts; only the
  // chosen tab's tasks show. The chosen tab lives in a cookie so it is remembered and the
  // live refresh renders the same tab. Done lists every done task, newest first.
  const tabOf = (req) => {
    const t = String(req.query.tab || cookieOf(req, cookieName(TAB_COOKIE)) || '');
    return v.INBOX_TABS.includes(t) ? t : 'needs_you';
  };
  // Something read once and kept until anything changes, for every page that shows it (listGen), and
  // never longer than LIST_FRESH_MS, as its times move on. exact: also read again after any write to the
  // database, announced or not: what a page being opened asks for.
  const dbWrites = db.prepare('SELECT total_changes() AS n');
  const keptReads = new Map();
  function onceAChange(what, read, { exact = true } = {}) {
    const key = JSON.stringify([what, showTests(), viewerId()]);
    const hit = keptReads.get(key);
    if (hit && hit.gen === listGen && Date.now() - hit.at < LIST_FRESH_MS && (!exact || hit.writes === dbWrites.get().n)) return hit.value;
    const at = { gen: listGen, at: Date.now() };
    const value = read();
    keptReads.delete(key);
    keptReads.set(key, { ...at, writes: dbWrites.get().n, value });
    if (keptReads.size > 32) keptReads.delete(keptReads.keys().next().value);
    return value;
  }
  const scheduledTaskIds = () => new Set([...db.prepare("SELECT DISTINCT task_id FROM workers WHERE kind = 'cron_job' AND status IN ('scheduled', 'running')").all().map((r) => r.task_id), ...taskIdsWithJobs(db)]);
  // A member has no Upcoming tab, so nothing of theirs leaves Working for it.
  const parkedNow = (t, going, scheduled, placeOf) => (member() || t.at_work || t.global_held_since || going.has(t.id) || !scheduled.has(t.id) || placeOf(t) ? null : parkedOn(db, t.id));
  // What the Tasks tabs list, counted (views.js inboxHtml), for all work or one workspace: the Overview's
  // Working figure and the number on a workspace's Tasks tab are these, so they agree with the lists.
  // A task parked on its own scheduled job is under Upcoming and one the owner paused is not waiting.
  const openFigures = (active = []) => onceAChange(['open', slugsOf(active)], () => readOpenFigures(active));
  function readOpenFigures(active) {
    const tags = slugsOf(active);
    const placeOf = linePlaces();
    const going = runningTaskIds();
    const scheduled = scheduledTaskIds();
    const c = statusCounts(db, tags, undefined, { done: false });
    const rows = c.working ? listTasks(db, { tags, status: 'working', snoozed: false }) : [];
    const parked = rows.filter((t) => parkedNow(t, going, scheduled, placeOf)).length;
    const extra = lineTasks(active).filter((t) => !t.global_held_since && placeOf(t) && !placeOf(t).allHeld && !rows.some((r) => r.id === t.id)).length;
    const routines = lineRoutines(active).filter((w) => !w.allHeld).length;
    const working = Math.max(0, c.working - parked) + extra + routines;
    return { working, inLine: rows.filter((t) => placeOf(t)).length + extra + routines, needs: c.needs_you + c.review, waiting: c.waiting, open: c.needs_you + c.review + working + c.waiting };
  }
  // The same count for every workspace at once (slug -> how far its open figure is from its statuses alone):
  // less what is parked on its own scheduled job, plus what only waits in the run line.
  const openShift = () => onceAChange(['shift'], readOpenShift);
  function readOpenShift() {
    const placeOf = linePlaces();
    const going = runningTaskIds();
    const scheduled = scheduledTaskIds();
    const by = new Map();
    let all = 0;
    const add = (tags, n) => {
      all += n;
      for (const t of tags || []) if (t.kind === 'brand') by.set(t.slug, (by.get(t.slug) || 0) + n);
    };
    const rows = listTasks(db, { status: 'working', snoozed: false, limit: 2000 });
    for (const t of rows) if (parkedNow(t, going, scheduled, placeOf)) add(t.tags, -1);
    for (const t of lineTasks()) if (!t.global_held_since && placeOf(t) && !placeOf(t).allHeld && !rows.some((r) => r.id === t.id)) add(t.tags, 1);
    const inLine = lineRoutines().filter((w) => !w.allHeld);
    if (inLine.length) {
      const types = new Map(typesWithLast('').map((x) => [x.id, x]));
      for (const w of inLine) add(types.get(w.routine.typeId)?.tags, 1);
    }
    return { by, all };
  }
  const opened = (list) => {
    const { by, all } = openShift();
    for (const w of list) if (w) w.open = Math.max(0, w.open + (w.group ? all : by.get(w.slug) || 0));
  };
  // A workspace's Tasks open on the first list with something in it, whatever tab the whole list was left on.
  const landTab = (active) => {
    const f = openFigures(active);
    return f.needs ? 'needs_you' : f.working ? 'working' : f.waiting ? 'waiting' : 'needs_you';
  };
  const tabFor = (req, active) => (!v.INBOX_TABS.includes(String(req.query.tab)) && placeOfFilter(active) ? landTab(active) : tabOf(req));
  // What the inbox shows, read once per change for every page that shows it: the pages differ only in
  // the tab open and the task selected (views.js inboxHtml, shared).
  function inbox(selected = '', active = [], tab = 'needs_you', opts) {
    const kept = onceAChange(['inbox', slugsOf(active)], () => ({ data: inboxData(active), shared: {} }), opts);
    return v.inboxHtml({ ...kept.data, tab, selected, active, shared: kept.shared });
  }
  function inboxData(active) {
    const tags = slugsOf(active);
    // Needs you and Ready for review are what waits on the person looking: the tasks they own.
    const me = viewer();
    const groups = Object.fromEntries([...v.TABS, 'review'].map((s) => [s, listTasks(db, { tags, status: s, listed: true, ...(s !== 'done' ? { snoozed: false } : {}), ...(me && (s === 'needs_you' || s === 'review') ? { mine: me } : {}) })]));
    // Paused, delayed or snoozed by the owner: their own section on the Waiting tab, never mixed in with
    // the real waits (a task held by the owner is not waiting on anyone).
    groups.held = listTasks(db, { tags, snoozed: true }).sort(byListed);
    // Waiting on someone else's answer or review: on the person's Waiting tab, not lost.
    const theirs = me ? ['needs_you', 'review'].flatMap((s) => listTasks(db, { tags, status: s, listed: true, snoozed: false, mine: { ...me, not: true } })) : [];
    if (theirs.length) groups.waiting = [...theirs, ...(groups.waiting || [])];
    const counts = countsForMe(db, tags);
    const placeOf = linePlaces();
    const going = runningTaskIds();
    const rowNow = (t) => nowOf(t, going);
    // Only a task with a scheduled check attached, or a job on the timetable, can be parked on one (parkedOn): the rest
    // skip its half-dozen lookups each.
    const scheduled = scheduledTaskIds();
    // Parked on our own scheduled job: out of Working, into Upcoming at the time it picks up.
    const parked = [];
    groups.working = (groups.working || []).filter((t) => {
      const p = parkedNow(t, going, scheduled, placeOf);
      if (p) parked.push({ ...t, parked: p });
      return !p;
    });
    counts.working = Math.max(0, (counts.working || 0) - parked.length);
    // A member's inbox: their tasks only, none of the account's routines or runs.
    const both = { urgent: openUrgent(db, Date.now(), viewerId()), groups, counts, unread: unreadDoneCount(db, tags), optionsOf: taskOptions, nowOf: rowNow, placeOf, lineTasks: lineTasks(active), parked };
    const connect = active.length || !systems?.on || !me ? [] : asksOpen(db, me.id).filter((a) => !cards?.openAll().some((c) => c.svc === a.svc && getTaskById(db, c.taskId)?.owner_id === me.id)).map((a) => ({ ...a, name: SYSTEMS[a.svc]?.name, by: person(db, a.by_user)?.label || 'An owner' }));
    const forOwner = active.length || !cards || !me || !gateOwner(me) ? [] : cards.openAll().filter((c) => c.by && c.by !== me.id && !cards.owners().some((p) => p.id === c.by)).map((c) => ({ ...c, title: cardTitle(c), asker: person(db, c.by)?.label || 'Someone' }));
    if (member()) return { ...both, asks: askCards(connect) + ownerCards(forOwner), askCount: connect.length + forOwner.length, tabsShown: v.TABS, lineRoutines: [], routines: 0, upcoming: [] };
    // The routines with the tags chosen, read once for everything here that asks.
    const rows = active.length ? routineRows(active) : null;
    return { ...both, asks: active.length ? '' : askCards(connect) + ownerCards(forOwner) + whoCards(db, viewer()), askCount: active.length ? 0 : connect.length + forOwner.length + needsAsking(db, viewer()).length, lineRoutines: lineRoutines(active, rows), routines: rows?.length || 0, upcoming: [...upcomingRoutines(rows), ...upcomingRepeats(active)], placed: !!placeOfFilter(active) };
  }
  // Whose held messages (Send later) a page shows: the person looking.
  const holder = () => (viewer() ? { id: viewerId(), account: accountOwnerId(db) } : null);
  // Jobs that repeat on the tasks this person sees, at their next run.
  const upcomingRepeats = (active) => (repeats?.upcoming() || []).map((r) => ({ r, t: getTaskById(db, r.task_id) })).filter(({ t }) => t && !t.deleted_at && !t.test && canSee(db, viewer(), t) && active.every((g) => t.tags?.some((x) => x.id === g.id))).map(({ r, t }) => ({ task: { ...t, parked: { next: r.next, line: `${r.when}: ${r.what}`, why: r.fixed_by } }, name: t.title, next: r.next, repeat: r.id }));
  // The period on Runs and limits (Today / 7 days), remembered so live refreshes keep it.
  const periodOf = (p) => (p === '7d' ? '7d' : 'today');
  const periodFrom = (req) => periodOf(String(req.query.period || cookieOf(req, cookieName(PERIOD_COOKIE)) || ''));
  const inboxColumn = (selected, active = [], tab, opts) => {
    const place = placeOfFilter(active);
    return `${place ? placeHeadOf(active, 'tasks') : ''}<div class="find-row">${place ? '' : '<h1 class="headline">Tasks</h1>'}${v.searchBox()}${v.filterLink(!visibleWorkspaces(db, viewer()) && tagsInUse(db), active)}${place || member() ? '' : v.runsCog()}</div>${inbox(selected, active, tab, opts)}`;
  };

  // Runs and limits (/runs): what is running now on every agent, and what used what in the period.
  const typeName = db.prepare('SELECT id, name, agent, link_code FROM task_types WHERE id = ?');
  const agentName = (a) => (a && !isSelfAgent(a) ? displayAgent(a) : '');
  // What naming an owner needs from its task (title, ref, status, routine, project), read for every
  // owner in one go: a full task read each (tags, counts, cost, questions, standing approvals) was
  // half of every task list render on a busy day.
  function ownerHeads(owners) {
    const ids = [...new Set(owners.filter((o) => o.owner_kind === 'task').map((o) => o.owner_id))];
    if (!ids.length) return new Map();
    const rows = db.prepare(`SELECT t.id, t.ref, t.title, t.status, t.task_type_id, tt.name AS type_name, tt.link_code AS type_code, pj.name AS project_name, pj.slug AS project_slug
      FROM tasks t LEFT JOIN task_types tt ON tt.id = t.task_type_id LEFT JOIN task_projects tpj ON tpj.task_id = t.id LEFT JOIN projects pj ON pj.id = tpj.project_id
      WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    return new Map(rows.map((r) => [r.id, r]));
  }
  function ownerInfo(o, heads = ownerHeads([o])) {
    if (o.owner_kind === 'task') {
      const t = heads.get(o.owner_id);
      if (t?.status === 'chat' && processIdOfChat(t)) {
        const p = getProcess(db, processIdOfChat(t));
        return { title: p ? p.name : t.title, href: p ? processHref(p, { chat: true }) : '/processes', kind: 'Process chat' };
      }
      if (t?.status === 'chat' && t.task_type_id) return { title: t.type_name || t.title, href: routineHref({ id: t.task_type_id, link_code: t.type_code, name: t.type_name }, { chat: true }), kind: 'Routine chat' };
      if (t?.status === 'chat') {
        const slug = t.project_slug || t.project?.slug;
        const name = t.project_name || t.project?.name;
        if (slug) return { title: name, href: `/projects/${slug}/chat`, kind: 'Project chat' };
        const w = workspaceById(db, workspaceIdOfChat(t) ?? 0);
        return w ? { title: w.group ? 'Group chat' : `${w.name} chat`, href: `/w/${w.slug}/chat`, kind: 'Workspace chat' } : { title: 'Group chat', href: '/w/group/chat', kind: 'Workspace chat' };
      }
      return t ? { title: t.title, href: `/t/${t.ref}`, kind: 'Task' } : null;
    }
    if (o.owner_kind === 'routine') {
      const t = typeName.get(o.owner_id);
      return t ? { title: t.name, href: routineHref(t), kind: 'Routine', agent: agentName(t.agent) } : null;
    }
    if (o.owner_kind === 'ask') return { title: 'Ask box', href: '/runs/ask', kind: 'Quick asks' };
    const key = String(o.owner_key || '').replace(/^none:/, '');
    return { title: groupTitle(key), href: runGroupHref(o.owner_key), kind: 'Not tied to a task', agent: '' };
  }
  function runsData(period = 'today') {
    const nowSec = Date.now() / 1000;
    // Running now: tasks with a turn or a worker going (the app's own record), then routine runs
    // the scheduler has running and other sessions active in the last few minutes, one row per owner.
    const waitingJobs = new Set((tasks.slots?.queue() || []).filter(w => w.routine).map(w => w.routine.jobId));
    const live = new Map();
    // Tasks with a turn or a (non scheduled-check) worker going, read through the two small indexes of
    // what is running, not one lookup per open task (two per task on every list render).
    const goingIds = db
      .prepare(`SELECT task_id FROM task_runs WHERE status = 'running'${workers ? " UNION SELECT task_id FROM workers WHERE status = 'running' AND kind != 'cron_job'" : ''}`)
      .all()
      .map((r) => r.task_id);
    const openGoing = goingIds.length ? db.prepare(`SELECT id FROM tasks WHERE status != 'done' AND id IN (${goingIds.map(() => '?').join(',')}) ORDER BY id`).all(...goingIds) : [];
    for (const t of openGoing) {
      live.set(`task:${t.id}`, { owner_kind: 'task', owner_id: t.id, owner_key: `task:${t.id}`, n: 0, started: null, cost: 0 });
    }
    for (const r of liveRuns(db, nowSec)) {
      if (!r.owner_key) continue;
      // Scheduler processes waiting for admission have not started an agent. They are
      // already shown in the slot queue, not Running now (including during global hold).
      if (r.source === 'cron' && waitingJobs.has(r.job_id)) continue;
      if (r.owner_kind === 'task' && tasks.holding(r.owner_id) && !tasks.activeRun(r.owner_id)) continue;
      const o = live.get(r.owner_key) || { owner_kind: r.owner_kind, owner_id: r.owner_id, owner_key: r.owner_key, n: 0, started: null, cost: 0, agent: r.agent };
      o.n += 1;
      o.started = o.started == null ? r.started_at : Math.min(o.started, r.started_at);
      o.cost += r.cost || 0;
      live.set(r.owner_key, o);
    }
    const usedOwners = usageByOwner(db, period);
    const heads = ownerHeads([...live.values(), ...usedOwners]);
    const liveRows = [...live.values()]
      .map((o) => {
        const info = ownerInfo(o, heads);
        if (!info) return null;
        const firstWorker = o.owner_kind === 'task' ? db.prepare("SELECT MIN(started_at) AS s FROM workers WHERE task_id = ? AND status = 'running'").get(o.owner_id)?.s : null;
        const started = o.started ?? (o.owner_kind === 'task' ? (tasks.activeRun(o.owner_id)?.created_at || firstWorker || Date.now()) / 1000 : nowSec);
        const cost = o.owner_kind === 'task' ? taskUsage(db, o.owner_id).cost : o.cost;
        return { ...info, agent: info.agent || agentName(o.agent), n: o.n, started, cost };
      })
      .filter(Boolean)
      .sort((a, b) => b.started - a.started);
    const used = usedOwners
      .map((o) => {
        const info = ownerInfo(o, heads);
        return info ? { ...info, runs: o.runs, tokens: o.tokens, cost: o.cost } : null;
      })
      .filter(Boolean);
    const accounts = usageByAccount(db, period);
    const total = { cost: used.reduce((s, o) => s + o.cost, 0), tokens: used.reduce((s, o) => s + o.tokens, 0) };
    const st = runSync?.status?.() || null;
    // Task slots: in use, the limit, the Claude allowance and the line, each waiting task
    // with what it has used so far.
    const ss = tasks.slots?.status() || null;
    const slots = ss && {
      ...ss,
      waiting: ss.waiting
        .map((w) => {
          // A routine run waiting before its agent starts: the routine's name and page.
          if (w.routine) return { ...w, kind: 'routine', title: w.routine.title, href: w.routine.href, priorityLabel: PRIORITY_LABELS[w.priority] || 'Normal', cost: 0, runNow: `/runs/routine/${encodeURIComponent(w.routine.sessionId)}/run-now`, line: `/runs/routine/${encodeURIComponent(w.routine.sessionId)}/line` };
          const t = getTaskById(db, w.taskId);
          return t ? { ...w, kind: 'task', title: t.title, href: `/t/${t.ref}`, priorityLabel: tasks.priorityLabel(t), cost: taskUsage(db, t.id).cost, runNow: `/t/${t.ref}/run-now`, line: `/t/${t.ref}/line` } : null;
        })
        .filter(Boolean),
    };
    return { period, slots, host: runSync?.health?.() || null, live: liveRows, used, accounts, total, stale: !!st?.failing, syncedAt: st?.at || null, agentErrors: st?.agentErrors || [] };
  }

  app.get('/', (req, res) => {
    // Runs was a tab here: its old address opens the page it became.
    if (req.query.tab === 'runs' && !member()) return res.redirect(302, `/runs${req.query.period ? `?period=${periodOf(String(req.query.period))}` : ''}`);
    const active = activeTags(req.query.tags);
    const tab = tabFor(req, active);
    if (req.query.tab && !placeOfFilter(active) && v.INBOX_TABS.includes(String(req.query.tab))) res.append('Set-Cookie', `${cookieName(TAB_COOKIE)}=${tab}; Path=/; Max-Age=31536000; SameSite=Lax`);
    page(res, { title: active.length ? active.map((t) => t.name).join(' + ') : 'Tasks', page: 'home', active: 'inbox', place: placeSlug(active), chips: true, filter: { active, base: '/' }, list: inboxColumn('', active, tab) });
  });
  // Everything running now, the line for a slot, the limits, and what used what.
  app.get('/runs', (req, res) => {
    if (req.query.period) res.append('Set-Cookie', `${cookieName(PERIOD_COOKIE)}=${periodOf(String(req.query.period))}; Path=/; Max-Age=31536000; SameSite=Lax`);
    page(res, { title: 'Runs and limits', page: 'wide', active: 'inbox', wide: v.runsPage(runsData(periodFrom(req))) });
  });

  // A live stream is checked when it opens and then stays open for hours, so it is checked again as it
  // goes: once after any change (someone taken out of a workspace, removed, signed out everywhere), and at
  // least every few seconds while it has something to say. It ends the moment its person may no longer
  // have it; the page asking again is refused like any other.
  const STREAM_CHECK_MS = 2000;
  const stillFor = (req, res, taskId = null) => {
    if (!auth || !req.user) return () => true;
    let gen = listGen;
    let at = Date.now();
    let ok = true;
    return () => {
      if (!ok) return false;
      if (gen === listGen && Date.now() - at < STREAM_CHECK_MS) return true;
      gen = listGen;
      at = Date.now();
      const who = auth.session(req) && person(db, req.user.id);
      ok = !!who && (taskId == null || canSee(db, who, getTaskById(db, taskId)));
      // The page empties itself of what its person may no longer read, then goes to their own list.
      if (!ok && taskId != null) res.write('data: {"type":"gone"}\n\n');
      if (!ok) res.end();
      return ok;
    };
  };

  // Every page listens here and refreshes its list and counts when anything changes.
  app.get('/events', (req, res) => {
    const still = stillFor(req, res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('data: {"type":"hello"}\n\n');
    const send = (msg) => {
      if (LIST_QUIET.has(msg.type) || !still()) return;
      res.write(`data: ${JSON.stringify({ type: msg.type, ...(msg.jobs ? { jobs: msg.jobs } : {}) })}\n\n`);
    };
    tasks.hub.on('any', send);
    const ping = setInterval(() => still() && res.write('event: heartbeat\ndata: {}\n\n'), 20_000);
    res.on('error', (e) => serverError(req, e, 'sse'));
    req.on('close', () => {
      clearInterval(ping);
      tasks.hub.off('any', send);
    });
  });

  // The list column for a page, plus the counts, for live refresh.
  // One render per list per change, shared by every page that asks. Every change makes
  // every open page ask for its list again, and a list is ~500 KB of HTML that takes ~0.2 s of the
  // app's only thread to render: a few open tabs and phones asking after the same change added up
  // to second-long freezes. A list is rendered again only once something changed since (anything
  // on the hub, or any request that can change data), and never kept longer than LIST_FRESH_MS, so
  // its times stay current. A page sends the version it has (v): an unchanged list is not sent.
  const LIST_FRESH_MS = 3000;
  const listCache = new Map();
  function sharedList(key, build) {
    const hit = listCache.get(key);
    if (hit && hit.gen === listGen && Date.now() - hit.at < LIST_FRESH_MS) return hit.body;
    const gen = listGen;
    const list = build();
    const body = { list, counts: needsCounts(db), v: list == null ? null : crypto.createHash('sha1').update(list).digest('base64url').slice(0, 16) };
    listCache.delete(key);
    listCache.set(key, { gen, at: Date.now(), body });
    if (listCache.size > 64) listCache.delete(listCache.keys().next().value);
    return body;
  }
  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  app.get('/live-list', (req, res) => {
    let u;
    try {
      u = new URL(String(req.query.path || '/'), 'http://x');
    } catch {
      return res.status(400).json({ error: 'Not a page.' });
    }
    const m = u.pathname.match(/^\/t\/([^/]+)$/);
    // The list of a page the person may open, by the same rules as the page itself: a member's
    // inbox, or a task they can see; an admin's views (overview, workspaces, projects, routines) are
    // an admin's.
    if (req.user?.role === 'member') {
      if (!memberMay('GET', u.pathname)) return refuse(req, res, 'Only an admin can open this.');
      if (m && !canSee(db, req.user, getTask(db, safeDecode(m[1])))) return res.status(404).json({ error: 'Not found.' });
    }
    const pm = u.pathname.match(/^\/projects\/([^/]+)(\/chat)?$/);
    const rm = u.pathname.match(/^\/type\/(\d+)(\/chat)?$/) || u.pathname.match(/^\/routines\/([^/]+)(?:\/[^/]+)?(\/chat)?$/);
    const tags = u.searchParams.get('tags') || '';
    const tab = tabFor(req, activeTags(tags));
    const period = u.pathname === '/runs' ? periodFrom(req) : '';
    const body = sharedList(JSON.stringify([u.pathname, tags, tab, period, showTests(), viewerId()]), () => {
      if (rm) {
        const id = /^\d+$/.test(rm[1]) ? rm[1] : routineIdOfCode(rm[1]);
        const view = id ? routineView(id) : null;
        return view ? v.routineColumn({ ...view, chat: !!rm[2] || /\/chat$/.test(u.pathname) }) : null;
      }
      const wm = u.pathname.match(/^\/w\/([^/]+)(\/chat)?$/);
      const cm = u.pathname.match(/^\/chats(?:\/(group|w\/[^/]+|p\/[^/]+))?$/);
      if (cm) return chatsColumnOf(cm[1] ? decodeURIComponent(cm[1]) : '');
      return u.pathname === '/' || m ? inboxColumn(m ? decodeURIComponent(m[1]) : '', activeTags(tags), tab, { exact: false })
        : u.pathname === '/runs' ? v.runsHtml(runsData(period))
        : u.pathname === '/overview' ? dashboardHtml()
          : wm ? workspaceListOf(findWorkspace(db, decodeURIComponent(wm[1])), 'chat')
            : pm ? projectList(decodeURIComponent(pm[1])) : null;
    });
    if (body.v && req.query.v === body.v) return res.json({ list: null, counts: body.counts, v: body.v });
    res.json(body);
  });
  // Done: Mark all as read (the Done tasks within the current tag filter).
  app.post('/done/read', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const slugs = slugsOf(activeTags(req.body?.tags));
    const marked = markDoneRead(db, slugs);
    tasks.hub.emit('any', { type: 'seen' });
    if (req.is('json') || req.accepts(['html', 'json']) === 'json') return res.json({ ok: true, marked });
    const q = v.tagQuery(slugs);
    res.redirect(303, `/${q ? `${q}&` : '?'}tab=done`);
  });
  app.get('/inbox', (req, res) => res.type('html').send(inbox(String(req.query.sel || ''), activeTags(req.query.tags), tabOf(req))));

  // Brands and projects became tags: their old links open the same work as a filter.
  app.get('/b', (req, res) => res.redirect('/'));
  app.get('/b/:key', (req, res) => {
    const brand = findBrand(db, req.params.key);
    const tag = brand && db.prepare('SELECT slug FROM tags WHERE brand_id = ?').get(brand.id);
    res.redirect(301, tag ? `/w/${tag.slug}` : '/overview');
  });
  app.get('/p/:id', (req, res) => {
    const slugs = /^\d+$/.test(req.params.id)
      ? db.prepare("SELECT tg.slug FROM project_link_tags l JOIN tags tg ON tg.id = l.tag_id WHERE l.project_id = ? ORDER BY CASE tg.kind WHEN 'brand' THEN 0 WHEN 'work' THEN 1 ELSE 2 END, tg.name").all(Number(req.params.id)).map((r) => r.slug)
      : [];
    res.redirect(301, `/${v.tagQuery(slugs)}`);
  });

  // A job's own last run comes first: some runs end before waking the agent and leave no session.
  // Its brand is its first brand tag.
  // Each routine's use in the last 7 days, and the average of its last 10 runs (helpers included):
  // refreshed off the list render, a few routines at a time (runs.js createRoutineCost).
  const routineCost = createRoutineCost(db, { log });
  const brandOrder = () => new Map(brandTags(db).map((t, i) => [t.slug, { i, key: t.brand_key, name: t.name, slug: t.slug }]));
  // When it last ran: the start, as its list of runs has it. The job's own figure is when that run ended, or
  // a later quick check that made no run.
  const ranAt = (t) => {
    const ended = Date.parse(t.last_run_at || '') || 0;
    return t.last_cron && ended - t.last_cron < 3 * 3600_000 ? t.last_cron : ended || t.last_cron || 0;
  };
  const typesWithLast = (where, ...args) => {
    const order = brandOrder();
    return db.prepare(`SELECT tt.*, ${TYPE_TAGS_SQL} AS tags_json, pj.name AS project_name, pj.slug AS project_slug,
      (SELECT MAX(started_at) * 1000 FROM cron_runs c WHERE c.cron_job_id = tt.cron_job_id) AS last_cron,
      (SELECT MAX(created_at) FROM tasks t WHERE t.task_type_id = tt.id) AS last_task
      FROM task_types tt LEFT JOIN type_projects ypj ON ypj.type_id = tt.id LEFT JOIN projects pj ON pj.id = ypj.project_id ${where}`).all(...args)
      .map((t) => {
        const tags = parseTags(t.tags_json);
        const home = order.get(tags.find((x) => x.kind === 'brand')?.slug) || { i: 1e9, key: '', name: 'No workspace', slug: '' };
        const cost = routineCost.get(t.id);
        const oc = t.cron_job_id ? routineCost.outcomes?.get(t.cron_job_id) : null;
        return { ...t, tags, project: t.project_slug ? { name: t.project_name, slug: t.project_slug } : null, brand: home, last: Math.max(ranAt(t), t.last_task || 0) || null,
          agent_name: t.agent && !isSelfAgent(t.agent) ? displayAgent(t.agent) : '', week_cost: cost?.week || 0, per_run: cost?.per_run || 0, week_outcomes: oc || null };
      })
      .sort((a, b) => a.brand.i - b.brand.i || a.name.localeCompare(b.name));
  };
  const routineRows = (active) => {
    const f = withAllTags('tt.id', 'type', active.map((t) => t.id));
    return f ? typesWithLast(`WHERE ${f.sql}`, ...f.args) : typesWithLast('');
  };

  // Upcoming: every scheduled routine (running, not paused or removed) at its next run, as
  // the job's own schedule last reported it (the cron sync keeps next_run_at live), soonest first.
  // rows: the routines to look in, when they are already read (a tag filter); else every scheduled one.
  const upcomingRoutines = (rows = null) =>
    (rows || typesWithLast("WHERE tt.enabled = 1 AND tt.cron_job_id IS NOT NULL AND tt.next_run_at > ''"))
      .filter((t) => t.cron_job_id && t.enabled === 1 && t.last_status !== 'removed' && Date.parse(t.next_run_at || ''))
      .map((t) => ({ ...t, next: Date.parse(t.next_run_at) }))
      .sort((a, b) => a.next - b.next || a.name.localeCompare(b.name));

  // Usage: where the assistant's model allowance goes, by the work it was for (tokens.js).
  const usageReport = createUsageReporter({ db, log });
  app.get('/usage', async (req, res) => {
    const days = PERIODS.map(([d]) => d).includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    if (!tokens) createTokenUse({ db }); // its tables, as before
    const report = await usageReport({ days, brandKey: String(req.query.brand || ''), cat: String(req.query.cat || '') });
    page(res, { title: 'Usage', page: 'wide', active: 'usage', wide: tokenUsagePage(report, { syncedAt: tokens?.syncedAt?.(), ledgerStart: tokens?.ledgerStart?.(), enabled: !!tokens?.enabled }) });
  });
  app.get('/routines', (req, res) => {
    const active = activeTags(req.query.tags);
    const groups = [];
    for (const t of routineRows(active)) {
      let g = groups[groups.length - 1];
      if (!g || g.brand.slug !== t.brand.slug) groups.push((g = { brand: t.brand, types: [] }));
      g.types.push(t);
    }
    // Jobs that repeat inside a task (repeats.js), each once under its task's workspace: only those on tasks this person may see.
    const order = brandOrder();
    for (const r of repeats?.listed() || []) {
      const t = getTaskById(db, r.task_id);
      if (!t || t.deleted_at || t.test || !canSee(db, viewer(), t) || !active.every((g) => t.tags?.some((x) => x.id === g.id))) continue;
      const slug = brandTag(db, t.brand_id).slug;
      const brand = order.get(slug) || { i: 1e9, key: '', name: 'No workspace', slug: '' };
      let g = groups.find((x) => x.brand.slug === brand.slug);
      if (!g) groups.push((g = { brand, types: [] }));
      (g.jobs ||= []).push({ task: t, on: r.status === 'on', html: (id) => repeatRows(t, [r], { ...repeatRights(t), id, noRefs: v.noRefs }) });
    }
    groups.sort((a, b) => a.brand.i - b.brand.i);
    page(res, { title: 'Routines', page: 'wide', active: 'routines', place: placeSlug(active), chips: true, filter: { active, base: '/routines' }, wide: v.routinesPage({ head: placeHeadOf(active, 'routines'), groups, tags: tagsFor(), active, status: String(req.query.status || '') }) });
  });

  // Processes: the standard processes (areas > processes > sub-processes > steps), each drawn once
  // with where every project it runs on stands. Workspace tags pick whose: only those workspaces'
  // projects are counted, and only the processes they run are shown.
  const brandIdsOf = (active) => {
    const ids = active.filter((t) => t.kind === 'brand' && t.brand_id).map((t) => t.brand_id);
    return ids.length ? ids : null;
  };
  app.get('/processes', (req, res) => {
    const active = activeTags(req.query.tags);
    const map = processMap(db, { brandIds: brandIdsOf(active) });
    page(res, { title: 'Processes', page: 'wide', active: 'processes', place: placeSlug(active), chips: true, filter: { active, base: '/processes' }, wide: v.processesPage({ head: placeHeadOf(active, 'processes'), map, tags: tagsFor(), active, tab: String(req.query.tab || '') }) });
  });
  // A process: its map with where each project stands; its chat beside it on a computer (on a
  // phone, from the Chat row).
  async function processChatPane(p) {
    try {
      const chat = await tasks.ensureProcessChat(p);
      tasks.markSeen(chat.id);
      return v.taskDetail({ ...(await taskView(chat, [], { patience: OPEN_WAIT_MS })), top: v.processChatTop({ p }), chat: true });
    } catch (e) {
      errors?.record({ source: 'server', kind: 'hermes', message: `Process chat not opened: ${e.message}`, stack: e.stack, where: 'process page' });
      return v.chatSplit(`<div class="task pane-empty"><p>The chat for this process can't open while ${v.esc(names.assistant)} is out of reach.</p><a class="btn secondary" href="">Try again</a></div>`);
    }
  }
  async function processPage(req, res, { chatOpen }) {
    const active = activeTags(req.query.tags);
    const p = getProcess(db, String(req.params.slug || ''), { brandIds: brandIdsOf(active) });
    if (!p) return missing(res, 'No such process.');
    if (chatOpen) return page(res, { title: `Chat: ${p.name}`, page: 'task', active: 'processes', list: v.processColumn({ p, chat: true, active }), detail: await processChatPane(p) });
    page(res, { title: p.name, page: 'wide', active: 'processes', place: placeSlug(active), chips: true, filter: { active, base: `/processes/${p.slug}` }, wide: v.processPage({ p, active, place: placeOfFilter(active) }) });
  }
  app.get('/processes/:slug', (req, res) => processPage(req, res, { chatOpen: false }));
  app.get('/processes/:slug/chat', (req, res) => processPage(req, res, { chatOpen: true }));
  // One project on a process: where it is, step by step.
  app.get('/processes/:slug/on/:project', (req, res) => {
    const r = processOnProject(db, String(req.params.slug || ''), String(req.params.project || ''));
    if (!r) return missing(res, 'No such process or project.');
    page(res, { title: `${r.process.name}: ${r.project.name}`, page: 'wide', active: 'processes', wide: v.processOnProjectPage(r) });
  });

  // Overview: every workspace's projects (one line each), and what's coming up. Desktop: a
  // project opens beside the list, as a task does in the Inbox.
  // The Overview is a dashboard; each workspace has its own page with its chat beside it.
  // Every project with what it holds. A task that only waits for its own scheduled job to pick it up is under
  // Upcoming, not open, here as on the Tasks tabs, so a workspace's projects add up to its Tasks.
  const ovNow = () => {
    const ov = overview(db, { line: tasks.slots?.queue() || [] });
    const [placeOf, going, scheduled] = [linePlaces(), runningTaskIds(), scheduledTaskIds()];
    if (!scheduled.size) return ov;
    const rows = listTasks(db, { status: 'working', snoozed: false, limit: 2000 }).filter((t) => t.project && parkedNow(t, going, scheduled, placeOf));
    const bySlug = new Map([...ov.byId.values()].map((p) => [p.slug, p]));
    for (const t of rows) {
      const p = bySlug.get(t.project.slug);
      if (p?.open) p.open -= 1;
    }
    return ov;
  };
  const withOpen = (d) => {
    opened([d.group, ...d.workspaces]);
    return { ...d, ...openFigures() };
  };
  const placeData = (w) => {
    const d = workspaceData(db, w, { ov: ovNow() });
    // In the sidebar's order, the ones that need the owner first.
    const place = new Map((sideProjects(db).get(w.id) || []).map((p, i) => [p.id, i]));
    d.projects?.sort((a, b) => (b.needs > 0) - (a.needs > 0) || (place.get(a.id) ?? 1e9) - (place.get(b.id) ?? 1e9));
    opened([d]);
    return d;
  };
  // The same figures as the Tasks tabs show them, for all their work and for each workspace.
  const staffFigures = (active = []) => {
    const c = countsForMe(db, slugsOf(active));
    const f = openFigures(active);
    return { needs: c.needs_you + c.review, review: c.review, working: f.working, inLine: f.inLine, waiting: c.waiting, open: c.needs_you + c.review + f.working + c.waiting };
  };
  const staffHtml = () => {
    const d = staffOverview(db, viewer());
    const f = staffFigures();
    f.needs += openUrgent(db, Date.now(), viewerId()).length;
    return v.staffOverviewHtml({ ...d, ...f, workspaces: d.workspaces.map((w) => ({ ...w, ...staffFigures([findTag(db, w.slug)]) })) });
  };
  const dashboardHtml = () => member() ? staffHtml() : v.dashboardHtml(withOpen(dashboardData(db, { ov: ovNow(), usage: usage?.peek() || null })));
  const workspaceListOf = (w, selected = '') => (w ? v.workspaceColumn(placeData(w), { selected }) : null);
  // A project's page is its own, with its chat beside it.
  const projectList = (slug) => {
    const row = getProjectBySlug(db, slug);
    return row ? v.projectColumn(projectData(row)) : null;
  };
  // The workspace a filter is just that workspace of (nothing else ticked): its Tasks, Processes and
  // Routines keep its name and tabs on top, and the sidebar shows it as where you are.
  const placeOfFilter = (active) => {
    if (active.length !== 1 || active[0].kind !== 'brand' || viewer()?.role === 'member') return null;
    const w = findWorkspace(db, active[0].slug);
    return w && !w.group ? w : null;
  };
  const placeHeadOf = (active, on) => { const w = placeOfFilter(active); return w ? v.workspaceHead({ ...w, open: openFigures(active).open }, on) : ''; };
  const placeSlug = (active) => { const w = placeOfFilter(active); return w ? `ws:${w.slug}` : ''; };
  const workspaceChat = (w) => (w.group ? tasks.ensureChat(null) : tasks.ensureWorkspaceChat(w));
  // What a project's chat header shows: the project with its tasks, routines and dates.
  function projectData(row) {
    const p = { ...row, ...ovNow().byId.get(row.id) };
    // Only the tasks the header shows are read in full: picked from the indexes first (a project
    // can hold thousands of Done tasks; reading each to keep five froze the app).
    const lineIds = (tasks.slots?.queue() || []).filter((w) => !w.routine).map((w) => w.taskId);
    // A routine's runs show once under Finished, the newest, so a daily one doesn't fill the list: picked
    // from a few columns, and only the ones shown are read in full.
    const heads = db.prepare(`SELECT t.id, t.status, t.task_type_id, t.updated_at, t.done_at FROM tasks t WHERE t.id IN (SELECT value FROM json_each(?)) AND ${notTest()}`).all(JSON.stringify(projectTaskIds(db, row.id, { lineIds, done: 25 })));
    const seenRoutine = new Set();
    const newest = new Set(heads.filter((t) => t.status === 'done').sort(byListed)
      .filter((t) => !t.task_type_id || (!seenRoutine.has(t.task_type_id) && seenRoutine.add(t.task_type_id))).slice(0, 5).map((t) => t.id));
    const all = getTasksByIds(db, heads.filter((t) => t.status !== 'done' || newest.has(t.id) || lineIds.includes(t.id)).map((t) => t.id));
    const rank = { needs_you: 0, review: 1, working: 2, waiting: 3 };
    const rankOf = (t) => (t.at_work ? rank.working : rank[t.status]);
    const open = all.filter((t) => t.status in rank).sort((a, b) => rankOf(a) - rankOf(b) || byListed(a, b));
    const done = all.filter((t) => newest.has(t.id)).sort(byListed);
    const routines = typesWithLast('WHERE ypj.project_id = ? AND tt.enabled = 1 AND COALESCE(tt.last_status, \'\') != \'removed\'', row.id)
      .sort((a, b) => (Date.parse(a.next_run_at || '') || Infinity) - (Date.parse(b.next_run_at || '') || Infinity));
    const placeOf = linePlaces();
    const [going, scheduled] = [runningTaskIds(), scheduledTaskIds()];
    for (const t of open) if (t.status === 'working') t.parked = parkedNow(t, going, scheduled, placeOf);
    // A task waiting in line goes in the In line section whatever its status.
    const lineTasks = all.filter((t) => placeOf(t));
    const processes = projectProcesses(db, row.id);
    return { p, open, done: done.filter((t) => !placeOf(t)), routines, processes, strategy: getStrategy(db, row.brand_id), addTo: row.status === 'finished' || row.archived_at ? null : addToOf(row), placeOf, lineRoutines: lineRoutines(), lineTasks };
  }
  // Who a task typed into a project goes to: its workspace's usual worker, and everyone it could be.
  const addToOf = (row) => {
    const r = workspaceRule(db, row.brand_id) || {};
    const usual = r.default_worker || (r.assign_to === 'person' ? `user:${r.default_owner_id || accountOwnerId(db)}` : `agent:${mainAgent(db)?.id}`);
    return { people: listPeople(db), agents: listAgents(db), usual };
  };
  // The header of a chat: its project at a glance, or the big picture.
  const chatTop = (chat) => {
    if (processIdOfChat(chat)) {
      const p = getProcess(db, processIdOfChat(chat));
      return p ? v.processChatTop({ p }) : '';
    }
    if (chat.task_type_id) {
      const type = typesWithLast('WHERE tt.id = ?', chat.task_type_id)[0];
      return type ? v.routineChatTop({ type }) : '';
    }
    if (!chat.project) {
      const w = workspaceById(db, workspaceIdOfChat(chat) ?? 0);
      return w ? v.workspaceChatTop({ w: placeData(w) }) : '';
    }
    const row = getProjectBySlug(db, chat.project.slug);
    if (!row) return '';
    const p = { ...row, ...ovNow().byId.get(row.id) };
    return v.projectChatTop({ p, needs: p.needs || 0 });
  };
  async function chatDetail(chat, { seen = true } = {}) {
    if (seen) tasks.markSeen(chat.id);
    return v.chatSplit(v.taskDetail({ ...(await taskView(chat, [], { patience: OPEN_WAIT_MS })), top: chatTop(chat), chat: true }));
  }
  // Overview: every workspace's projects (one line each) and what's coming up. On a computer the big
  // picture chat sits beside the list; a project opens its chat there instead.
  app.get('/overview', (req, res) => {
    page(res, { title: 'Overview', page: 'wide', active: 'overview', wide: `<div data-live-list>${dashboardHtml()}</div>` });
  });
  // The big picture chat became the Group's chat: its history stays there.
  app.get('/overview/chat', (req, res) => res.redirect(301, '/w/group/chat'));
  // A workspace's page: its overview, with its chat beside it on a computer; on a phone the chat is
  // a tap away (/w/<workspace>/chat).
  async function workspacePage(req, res, { chatOpen }) {
    const w = findWorkspace(db, req.params.slug);
    if (!w) return missing(res, 'No such workspace.');
    if (w.slug !== req.params.slug) return res.redirect(301, `/w/${w.slug}${chatOpen ? '/chat' : ''}`);
    page(res, { title: chatOpen ? `${w.name} chat` : w.name, page: chatOpen ? 'task' : 'overview', active: `ws:${w.slug}`, own: true, list: workspaceListOf(w, 'chat'), detail: await workspaceChatPane(w) });
  }
  // Its chat is made on first use; while the assistant is out of reach the page still opens.
  async function workspaceChatPane(w) {
    try {
      return await chatDetail(await workspaceChat(w));
    } catch (e) {
      errors?.record({ source: 'server', kind: 'hermes', message: `Workspace chat not opened: ${e.message}`, stack: e.stack, where: 'workspace page' });
      return v.chatSplit(`<div class="task pane-empty"><p>The chat for ${v.esc(w.name)} can't open while ${v.esc(names.assistant)} is out of reach.</p><a class="btn secondary" href="">Try again</a></div>`);
    }
  }
  // Chats (sidebar): the Group, workspaces and projects in one list, each opening its chat beside the
  // list (chatcards.js chatsList, views.js chatsColumn). The chat is the same one its page holds.
  const chatsColumnOf = (selected = '') => v.chatsColumn(chatsList(db), selected);
  app.get('/chats', (req, res) => {
    page(res, { title: 'Chats', page: 'home', active: 'chats', list: chatsColumnOf(), detail: `<div class="pane-empty"><p>Pick a chat to open it here.</p></div>` });
  });
  // /pane: the chat alone, for a computer moving from one chat to another (public/app.js openChat).
  // ?peek=1 is the page fetching a chat ahead (pointer resting on its row): not yet seen, never made.
  async function chatsPage(req, res, key, ref, chat, title) {
    const pane = /\/pane$/.test(req.path);
    const peek = pane && !!req.query.peek;
    if (peek && !getTask(db, ref)) return res.status(204).end();
    let detail;
    try {
      detail = await chatDetail(await chat(), { seen: !peek });
    } catch (e) {
      // While the assistant can't be reached the list still opens and says the chat can't yet.
      errors?.record({ source: 'server', kind: 'hermes', message: `Chat not opened: ${e.message}`, stack: e.stack, where: 'chats page' });
      detail = `<div class="pane-empty"><p>${v.esc(title)} can't open while ${v.esc(names.assistant)} is out of reach.</p><a class="btn secondary" href="">Try again</a></div>`;
    }
    if (pane) return res.json({ title: `${title} · TechTeamUp`, html: detail });
    page(res, { title, page: 'task', active: 'chats', list: chatsColumnOf(key), detail });
  }
  app.get(['/chats/group', '/chats/group/pane'], (req, res) => chatsPage(req, res, 'group', 'CHAT-0', () => tasks.ensureChat(null), 'Group chat'));
  app.get(['/chats/w/:slug', '/chats/w/:slug/pane'], (req, res) => {
    const w = findWorkspace(db, req.params.slug);
    if (!w || w.group) return w ? res.redirect(302, '/chats/group') : missing(res, 'No such workspace.');
    return chatsPage(req, res, `w/${w.slug}`, `WCHAT-${w.id}`, () => workspaceChat(w), `${w.name} chat`);
  });
  app.get(['/chats/p/:slug', '/chats/p/:slug/pane'], (req, res) => {
    const row = getProjectBySlug(db, req.params.slug);
    if (!row) return missing(res, 'No such project.');
    return chatsPage(req, res, `p/${row.slug}`, `CHAT-${row.id}`, () => tasks.ensureChat(row), row.name);
  });
  app.get('/w', (req, res) => res.redirect(302, '/overview'));
  app.get('/w/:slug', (req, res) => workspacePage(req, res, { chatOpen: false }));
  app.get('/w/:slug/chat', (req, res) => workspacePage(req, res, { chatOpen: true }));
  app.get('/projects', (req, res) => res.redirect('/overview'));
  // A project's page: the project from the top, its chat beside it on a computer; on a phone the chat
  // is a tap away (/projects/<project>/chat). Every way into a project lands here.
  async function projectPage(req, res, { chatOpen }) {
    const row = getProjectBySlug(db, req.params.slug);
    if (!row) return missing(res, 'No such project.');
    if (row.slug !== req.params.slug) return res.redirect(302, `/projects/${row.slug}${chatOpen ? '/chat' : ''}`);
    // While the assistant is out of reach the page still opens, with everything but the chat.
    let detail;
    try {
      detail = await chatDetail(await tasks.ensureChat(row));
    } catch (e) {
      errors?.record({ source: 'server', kind: 'hermes', message: `Project chat not opened: ${e.message}`, stack: e.stack, where: 'project page' });
      detail = v.chatSplit(`<div class="task"><header class="task-top">${chatTop({ project: row, status: 'chat' })}</header><div class="pane-empty"><p>The chat can't open while ${v.esc(names.assistant)} is out of reach.</p><a class="btn secondary" href="">Try again</a></div></div>`);
    }
    page(res, { title: chatOpen ? `${row.name} chat` : row.name, page: chatOpen ? 'task' : 'overview', active: row.brand_slug ? `ws:${row.brand_slug}` : 'overview', own: true, project: row.slug, list: projectList(row.slug), detail });
  }
  app.get('/projects/:slug', (req, res) => projectPage(req, res, { chatOpen: false }));
  app.get('/projects/:slug/chat', (req, res) => projectPage(req, res, { chatOpen: true }));
  // The owner's answers on a project ready for review: Approve (Finished) or Not finished / Reopen.
  const projectAnswer = (fn) => (req, res) => {
    const row = getProjectBySlug(db, req.params.slug);
    if (!row) return missing(res, 'No such project.');
    fn(db, row.id, cardOf(req));
    tasks.broadcast?.('projects');
    res.redirect(303, `/projects/${row.slug}`);
  };
  app.post('/projects/:slug/approve', express.urlencoded({ extended: false, limit: '4kb' }), projectAnswer(approveProject));
  app.post('/projects/:slug/reopen', projectAnswer(reopenProject));

  // Managing things where they are seen (manage.js): the menu for one thing, a change, its Undo.
  const manage = createManage({ db, tasks });
  const manages = (fn) => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store').json(await fn(req));
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  };
  app.get('/manage', manages((req) => manage.menu(req.user, req.query.m)));
  app.post('/manage', express.json({ limit: '32kb' }), manages((req) => manage.act(req.user, req.body || {})));
  app.post('/manage/undo', express.json({ limit: '4kb' }), manages((req) => (heldYes?.row(req.body?.id) ? undoYes(req) : manage.undo(req.user, req.body?.id))));
  // A yes in its few seconds of Undo (heldyes.js). Only the person who said it takes it back, and whether they
  // were in time is the server's to say, once and for good.
  const waitsForUndo = (req) => !!heldYes && !!req.body?.undo && readPrefs(db, req.user?.id ?? null).undo;
  function undoYes(req) {
    if (heldYes.row(req.body.id).user_id !== (req.user?.id ?? null)) throw Object.assign(new Error('That can no longer be undone.'), { status: 404 });
    const { undone, text } = heldYes.undo(req.body.id);
    if (!undone) throw Object.assign(new Error(text), { status: 409 });
    return { ok: true, text };
  }
  // The answer to the tap: the line to show, with this yes's own Undo for as long as it stands.
  const yesSaid = (req, h, name, text, ref = '') => ({ yes: h, ...(h.status === 'pending' && heldYes.row(h.id).user_id === (req.user?.id ?? null) ? { said: { text, name, ...(ref ? { ref } : {}), undo: h.id, ms: h.left_ms } } : {}) });
  v.setWaitsFor((t) => waitsFor(db, t));
  v.setHeldYes((taskId) => heldYes?.on(`t${taskId}`) || null);
  app.get('/archive', (req, res) => page(res, { title: 'Archived and deleted', page: 'wide', active: 'archive', wide: putAwayPage(putAway(db, req.user), { when: v.when, days: DELETED_DAYS }) }));

  // Every tag, behind Filter on the lists.
  app.get('/tags', (req, res) => {
    const active = activeTags(req.query.tags);
    const from = String(req.query.from || '');
    const base = ['/routines', '/search', '/processes'].includes(from) || /^\/processes\/[a-z0-9-]+$/.test(from) ? from : '/';
    const openNow = openTagCounts(db);
    page(res, { title: 'Filter by tag', page: 'wide', active: base === '/routines' ? 'routines' : base.startsWith('/processes') ? 'processes' : 'inbox', filter: { active, base }, wide: v.tagsPage({ tags: tagsFor().map((t) => ({ ...t, open_tasks: openNow.get(t.id) || 0 })), active, base }) });
  });

  const DRIVE_KIND = { 'application/vnd.google-apps.document': 'gdoc', 'application/vnd.google-apps.spreadsheet': 'gsheet', 'application/vnd.google-apps.presentation': 'gslides', 'application/vnd.google-apps.form': 'gform', 'application/pdf': 'pdflink' };
  // A Google file or YouTube link with its file's own name, once known; one none of our
  // Google logins can read is marked so its chip says so instead of guessing.
  const namedLink = (f, taskId) => {
    const n = linkNames?.peek(f, taskId);
    // A Drive file link (drive.google.com/file/...) takes its file's real type for its icon: a Doc,
    // Sheet, Slides, Form or PDF kept in Drive shows as one, a folder or anything else as Drive.
    if (n?.status === 'ok' && n.name) return { ...f, title: n.name, named: true, kind: f.kind === 'gdrive' ? DRIVE_KIND[n.mime] || 'gdrive' : f.kind };
    if (n?.status === 'no_access') return { ...f, unreadable: true };
    return f;
  };
  // The links a task's page shows, so their names can be fetched before it renders.
  // The steps already carry the files each one names (`files`), so those are gathered rather than
  // read again; a raw transcript (messages) is read one reply at a time, the owner's fields too.
  const linksIn = (task, items = [], messages = null) => {
    const out = [];
    const walk = (x, depth = 0) => {
      if (!x || typeof x !== 'object' || depth > 6) return;
      if (Array.isArray(x)) return x.forEach((y) => walk(y, depth + 1));
      if (Array.isArray(x.files)) for (const f of x.files) if (f?.type === 'link') out.push(f);
      for (const k of ['items', 'calls', 'steps', 'children']) if (x[k]) walk(x[k], depth + 1);
    };
    walk(items);
    for (const m of messages || []) if (m?.role === 'assistant' && typeof m.content === 'string' && m.content.includes('google.com')) out.push(...extractFiles(m.content).filter((f) => f.type === 'link'));
    for (const text of [task.request, task.needs, task.summary, task.context, task.result, task.purpose]) if (text) out.push(...extractFiles(text).filter((f) => f.type === 'link'));
    return out;
  };
  // Lets the event loop turn: a long task's page is built in a few stretches (its list, its history,
  // its html), each short, rather than one that held every other request and live update. A timer,
  // not setImmediate: from a request's callback an immediate runs in the same pass of the loop, so
  // timers (the freeze watchdog's among them) and other requests waited for the whole page anyway.
  const turn = () => new Promise((r) => setTimeout(r, 0));
  // Turns a detected file reference into what the page shows (or nothing when it isn't available).
  // Made for one page and let go with it. What is the same for every file on the page (who works the
  // task, whether the person looking may open files on a given task) is read once, and a file named in
  // several places is looked up once: a page naming hundreds of files read the whole task again, at
  // least twice, for each of them. Anything that outlives a page (a live stream) asks for a new one.
  const resolver = (taskId) => {
    const ref = taskId != null ? db.prepare('SELECT ref FROM tasks WHERE id = ?').get(taskId)?.ref : null;
    let limited = null;
    const opens = new Map();
    const once = {
      limited: () => (limited ??= byLimited(taskId)),
      // mayOpenFile looks at a file's task, and at who sent it when it is an upload: nothing else of it.
      mayOpen: (r) => {
        const key = `${r.task_id}|${r.source}|${r.source === 'upload' ? r.uploaded_by : ''}`;
        if (!opens.has(key)) opens.set(key, mayOpenFile({ user: viewer() }, r));
        return opens.get(key);
      },
    };
    const found = new Map();
    const answer = (f, people) => {
      if (f.type !== 'path' && f.type !== 'upload') return resolveFile(f, taskId, ref, { people, once });
      const key = JSON.stringify([f.type, f.path ?? f.id, people, f.from, !!f.looked, f.elsewhere]);
      if (!found.has(key)) found.set(key, resolveFile(f, taskId, ref, { people, once }));
      return found.get(key);
    };
    const fn = (f) => answer(f, false);
    // For people's words (the owner's and other people's messages, requests, answers).
    fn.people = (f) => answer(f, true);
    return fn;
  };
  const resolveFile = (f, taskId, ref, { people = false, once }) => {
    // What a call that only looked printed is not this task's: left out wherever only a
    // tool's output named it, and never recorded as this task's file. Its own folder is the exception.
    if (f.looked && !(f.type === 'path' && ownFolder(f.path, ref))) return { other: true, looked: true };
    // Made by one of its helpers for another task: that task's, not this one's.
    if (f.elsewhere) return { other: true, elsewhere: f.elsewhere };
    // In another task's scratch folder: that task's (otherFolderTask). Left out where only a tool
    // named it; shown where the owner or the assistant named it, without recording it as this task's.
    const theirs = f.type === 'path' && !!ref && !ownFolder(f.path, ref) && !!otherFolderTask(db, f.path, ref);
    if (theirs && f.from === 'call') return { other: true };
    if (f.type === 'link') return namedLink(f, taskId);
    if (!files) return null;
    if (f.type === 'upload') {
      const r = files.row(f.id);
      if (!r || r.status !== 'ok') return null;
      // A member's view names (and plays, with its words) only a file they may open.
      if (!once.mayOpen(r)) return null;
      // other: not recorded as this task's file, left out where only a tool's output named it.
      const other = taskId != null && r.task_id !== taskId;
      return r.kind === 'audio' ? { id: r.id, kind: r.kind, name: r.name, duration: r.duration, transcript: r.transcript, tstatus: r.transcript_status, other } : { id: r.id, kind: r.kind, name: r.name, other };
    }
    // A host path in people's words (theirs, or the owner's in the agent's session) never makes a file
    // the app fetches: it shows only a file already this task's (one the agent named in its own
    // session), and to a member only in the task's own folder.
    if (f.type === 'path' && files.enabled && (people || f.from === 'owner')) {
      const r = files.pathRow(f.path);
      if (!r || taskId == null || r.task_id !== taskId || unavailable(r.status)) return null;
      if (!isAdmin(viewer()) && !ownFolder(f.path, ref)) return null;
      return { id: r.id, kind: r.kind, name: r.name, other: false };
    }
    // The app reads files from the main agent's machine only: a path a limited agent names is words.
    if (f.type === 'path' && once.limited()) return null;
    if (f.type === 'path' && files.enabled) {
      const r = files.forPath(f.path, theirs ? null : taskId);
      if (!once.mayOpen(r)) return null;
      // other: first seen in another task, left out where only a tool's output named it.
      return unavailable(r.status) ? null : { id: r.id, kind: r.kind, name: r.name, other: !theirs && taskId != null && r.task_id != null && r.task_id !== taskId };
    }
    return null;
  };
  v.setFileResolver((taskId) => resolver(taskId));


  // Image/video thumbnails for a routine run's files (from its stored history).
  const runThumbs = (r) => {
    if (!files?.enabled || !r?.files_json) return [];
    let list;
    try {
      list = JSON.parse(r.files_json);
    } catch {
      return [];
    }
    const out = [];
    for (const f of list) {
      if (f.type !== 'path') continue;
      const row = files.forPath(f.path);
      if (['image', 'video'].includes(row.kind) && !unavailable(row.status)) out.push(row.id);
      if (out.length >= 3) break;
    }
    return out;
  };

  // Steps with the best labels so far; asks the assistant to word any steps that have none yet.
  // The history's first parse (a long task opened after a restart) goes in slices (grownTranscriptSoon).
  async function steps(sessionId, messages, opts, context, canLabel, loader) {
    const entries = await grownTranscriptSoon(messages, opts);
    const labels = labeller ? labeller.stored(sessionId) : [];
    const { items, pending } = groupSteps(entries, { labels });
    const todo = pending.some((c) => c.result != null);
    const labelling = !!(labeller && canLabel && todo && labeller.request(sessionId, context, opts, loader));
    return { items, labelling };
  }

  // A task's stored history only changes while a run goes, and every run start and end marks
  // the task updated. So between runs the copy fetched last is still exact, and opening the
  // task again doesn't wait on the assistant. While a run goes, the page shows that run's steps
  // from the live stream and takes only what came before it from here: a copy fetched after the
  // run started holds all of that, so the open task refreshing on every change (and a row
  // fetched ahead on hover) doesn't download the whole history again each time.
  // A few dozen are kept; each for at most 5 minutes.
  const transcripts = new Map();
  // Why a task's or run's steps could not be read from Hermes, worded for the owner, and whether the
  // open page should simply try again. Hermes restarting (unreachable, 502-504, timeout)
  // is expected and short: the page retries on its own and nothing is logged as an app error. A
  // session Hermes no longer has will not come back, so the page says so instead of retrying, and
  // as a known state it is not an app error either (it was recorded on every view).
  function stepsFailure(e, what, { ref, where, id = null }) {
    if (isUnreachable(e)) {
      // An update is going on: expected, short, and said calmly. calm: not drawn as a fault.
      if (tasks.updating?.()) return { error: (id && tasks.updateLine?.(id)) || 'TechTeamUp is updating. The steps show here again by themselves in about a minute.', retry: true, calm: true };
      return { error: `${names.assistant} is restarting, so the steps can't be read for a moment. They will show here on their own.`, retry: true };
    }
    if (isSessionGone(e)) return { error: `These steps are no longer in ${names.assistant}'s history (the conversation was deleted).`, retry: false };
    errors?.record({ source: 'server', kind: 'hermes', message: `${what} steps not loaded: ${e.message}`, stack: e.stack, where, ref });
    if (e.status === 404) return { error: `These steps are no longer in ${names.assistant}'s history (the conversation was deleted).`, retry: false };
    return { error: `Could not load the steps from ${names.assistant} just now (${e.message.slice(0, 120)}). Trying again.`, retry: true };
  }

  // Long enough for a history held or quick to read, so most pages come whole; short enough that a
  // page never feels stuck.
  const OPEN_WAIT_MS = 400;
  const inTime = (p, ms) => {
    let timer;
    return Promise.race([p, new Promise((r) => (timer = setTimeout(r, ms, null)))]).finally(() => clearTimeout(timer));
  };

  async function transcript(task, running) {
    // Filed a moment ago and its session is still being made: nothing has happened in it yet.
    if (task.session_pending) return [];
    const hit = transcripts.get(task.session_id);
    const live = running && tasks.liveEvents(task.id);
    // A run shown from its transcript (its live events gone) needs a copy taken since it last moved on.
    const since = live?.partial ? Math.max(live.startedAt || 0, live.progressAt || 0) : live?.startedAt;
    const fresh = hit && Date.now() - hit.at < 5 * 60_000 && (running ? !!live?.startedAt && hit.at >= since : hit.at > task.updated_at);
    if (fresh) return hit.messages;
    // Not going: the copy held shows at once and is brought up to date behind it; the open page
    // hears when it changed and refreshes (each open waited on Hermes for the whole
    // history, 5-50 s while it was busy). A going run still waits, for its boundary to be exact.
    // A copy taken before the task's last run ended lacks that run: it waits (one short read).
    if (hit && !running && hit.at > (runEnded.get(task.id) || 0)) {
      readTranscript(task).catch(() => {});
      return hit.messages;
    }
    return readTranscript(task);
  }

  const chatSessions = new Set(); // the sessions of the chats in the Chats list (warmWaiting)

  // Reads a task's history from Hermes into the copy held; tells the open task page when it changed.
  async function readTranscript(task) {
    const sid = task.session_id;
    const before = transcripts.get(sid);
    const at = Date.now();
    const messages = await adapter.messages(sid);
    const now = transcripts.get(sid);
    if (now && now.at > at) return now.messages; // a later read already landed
    transcripts.delete(sid);
    transcripts.set(sid, { at, messages });
    // The chats' own histories are never the ones let go: nothing would bring them back but the owner waiting.
    if (transcripts.size > 150) for (const k of transcripts.keys()) if (!chatSessions.has(k)) { transcripts.delete(k); break; }
    // The linked files' names are fetched now too, so the page that opens next shows them.
    if (linkNames) for (const f of linksIn(task, [], messages)) linkNames.peek(f, task.id);
    const tip = (m) => (m.length ? `${m.length}:${m[m.length - 1].id ?? m[m.length - 1].timestamp}:${String(m[m.length - 1].content || '').length}` : '0');
    if (before && tip(before.messages) !== tip(messages)) tasks.hub.emit(`task:${task.id}`, { type: 'history' });
    return messages;
  }

  // Tasks waiting on the owner (Needs you, Ready for review) keep their history read, so opening the
  // next one in a run through them never waits on Hermes. One at a time, only what changed. So do the
  // chats in the Chats list, after them: a chat's history changes only when it is used, so one read holds.
  let warming = false;
  async function warmWaiting() {
    if (warming || !adapter?.messages) return;
    warming = true;
    try {
      const rows = db.prepare("SELECT id FROM tasks WHERE status IN ('needs_you', 'review') AND session_id IS NOT NULL AND COALESCE(session_pending, 0) = 0 ORDER BY updated_at DESC LIMIT 60").all().map((r) => r.id);
      const chats = chatsList(db).flatMap((r) => [r, ...(r.projects || [])]).map((r) => r.chat).filter(Boolean);
      for (const id of [...rows, ...chats]) {
        const task = getTaskById(db, id);
        if (!task?.session_id || task.session_pending) continue;
        const chat = task.status === 'chat';
        if (chat) chatSessions.add(task.session_id);
        if (tasks.activeRun(task.id)) continue;
        const hit = transcripts.get(task.session_id);
        if (hit && hit.at > task.updated_at && hit.at > (runEnded.get(task.id) || 0) && (chat || Date.now() - hit.at < 30 * 60_000)) continue;
        await readTranscript(task).catch(() => {});
      }
    } finally {
      warming = false;
    }
  }
  // A run ending or a task changing re-reads the waiting tasks soon after; a minute tick catches the rest.
  let warmTimer = null;
  const warmSoon = (ms = 1500) => {
    if (warmTimer) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      warmWaiting().catch(() => {});
    }, ms);
    warmTimer.unref?.();
  };
  // When each task's last run ended; its history is read at once so the page that opens next has it.
  const runEnded = new Map();
  tasks?.hub?.on('any', (m) => {
    if (m?.type === 'run_end' && m.taskId) {
      runEnded.set(m.taskId, Date.now());
      if (runEnded.size > 500) runEnded.delete(runEnded.keys().next().value);
      const t = getTaskById(db, m.taskId);
      if (t?.session_id && !t.session_pending && adapter?.messages) readTranscript(t).catch(() => {});
    }
    if (m?.type === 'run_end' || m?.type === 'task') warmSoon();
  });
  setInterval(() => warmWaiting().catch(() => {}), 60_000).unref?.();
  warmSoon(5000);

  // Who owns, works and watches a task, and what the person looking may change. Shown only
  // once the account has more than one person or the task has watchers, so a one-person setup reads
  // as before.
  function peopleView(task) {
    if (task.status === 'chat') return null;
    const p = taskPeople(db, task);
    const all = listPeople(db);
    if (all.length < 2 && !p.watchers.length && !severalAgents(db) && !(viewer() && teamsOn(db))) return null;
    const me = viewer();
    const myId = me?.id ?? accountOwnerId(db);
    return {
      ...p,
      me: myId,
      sees: seesBit(db, task, me),
      canChange: !me || isAdmin(me) || p.owner?.id === me.id,
      watching: p.watchers.some((w) => w.id === myId),
      isOwner: p.owner?.id === myId,
      isWorker: p.worker.type === 'person' && p.worker.id === myId,
      people: all,
      // Who may be given it: ready agents the person may use, and whoever works it now.
      agents: listAgents(db).filter((a) => (agentReady(db, a) && (!me || mayUseAgent(db, me, a.id))) || `agent:${a.id}` === p.worker.key),
    };
  }

  // A task's steps as its page shows them (taskView), and what kept them from showing. strip: also
  // bring its card strip up to date from the history read (the page does; a step read does not).
  // patience: how long a page being opened waits for a history not held yet. Past it the page opens
  // without it (reading), says it is on its way, and asks for it itself (public/task.js): a busy
  // agent can take many seconds over a long one, and the owner looked at the page before all that time.
  async function taskItems(task, { strip = false, patience = 0 } = {}) {
    const running = !!tasks.activeRun(task.id);
    let items = [];
    let labelling = false;
    let error = null;
    let retry = false;
    let calm = false;
    let going = 0;
    let reading = false;
    // A routine run's task shows the run's own steps until the owner writes in it; from
    // then its own session (forked from the run's) holds them. Another agent keeps its runs' steps.
    const runOnly = !!task.run_key && (!task.session_id || task.session_pending);
    const ownSteps = !task.run_key || isSelfAgent(task.run_agent) || !runOnly;
    const view = runOnly ? { ...task, session_id: task.run_session, session_pending: 0 } : task;
    const opts = { brief: task.status !== 'chat' && !task.run_key, cron: !!task.run_key };
    // A task a person works that no agent ever ran has no session to read: its brief shows instead.
    const personOnly = workerOf(db, task).type === 'person' && !db.prepare('SELECT 1 FROM task_runs WHERE task_id = ? LIMIT 1').get(task.id);
    if (!ownSteps) error = `${displayAgent(task.run_agent)} keeps the steps of its own runs; what this run reported is above.`;
    else if (view.session_id && !personOnly) {
      try {
        const history = transcript(view, running);
        let messages = patience ? await inTime(history, patience) : await history;
        if (!messages) {
          history.catch(() => {}); // the page's own ask, a moment later, hears why
          return { running, items, labelling, error, retry, going, personOnly, reading: true };
        }
        // While a run is going its steps come from the live stream, so leave them out here. When
        // Hermes no longer has its live events (partial), the stored ones show in their place.
        const live = running && tasks.liveEvents(task.id);
        if (live?.partial) going = live.startedAt || 0;
        else if (live?.startedAt) messages = beforeRun(messages, live.startedAt);
        if (strip && !runOnly) updateStrip({ db, adapter, files, workers, changed: tasks.changed }, task, messages).catch(() => {});
        // A chat has no brief: its first message is the owner's, shown as theirs. A run's first
        // message is its job's instructions.
        ({ items, labelling } = await steps(view.session_id, messages, opts, task.status === 'chat' ? `Chat "${task.title}"` : task.run_key ? `Scheduled job "${task.type_name || task.title}"` : `Task "${task.title}": ${task.brief}`, !running));
      } catch (e) {
        // A routine run's task carried on in a fork of the run's session: if that fork is gone
        // from Hermes, the run's own steps are still there, so show those rather than an error.
        const fallback = e.status === 404 && task.run_key && task.run_session && view.session_id !== task.run_session;
        if (fallback) {
          try {
            ({ items, labelling } = await steps(task.run_session, await adapter.messages(task.run_session), { ...opts, cron: true }, `Scheduled job "${task.type_name || task.title}"`, true));
          } catch (e2) {
            ({ error, retry, calm } = stepsFailure(e2, 'Task', { ref: task.ref, id: task.id, where: 'task view' }));
          }
        } else ({ error, retry, calm } = stepsFailure(e, 'Task', { ref: task.ref, id: task.id, where: 'task view' }));
      }
    }
    return { running, items, labelling, error, retry, calm, going, personOnly, reading };
  }

  async function taskView(task, active = [], { patience = 0 } = {}) {
    const queued = tasks.queuedFor(task.id);
    const { running, items, labelling, error, retry, calm, going, personOnly, reading } = await taskItems(task, { strip: true, patience });
    await turn();
    // How each owner message got here: sent into the going run, started a new run, or scheduled.
    labelSends(items, sendsFor(db, task.id));
    // Where the page reads a step's long input or result when it is opened (see /t/:ref/calls).
    const callsAt = items.length ? `/t/${encodeURIComponent(task.ref)}/calls` : '';
    const ws = workers ? workers.list(task.id) : [];
    const cron = ws.filter((w) => w.kind === 'cron_job');
    // Each attached check's newest runs, and a pointer to its own page for earlier ones.
    const cronRuns = cron.map((w) => ({ w, ...checkRuns(db, w) }));
    const checks = cron.length
      ? [
          ...v.checkEntries(cronRuns.flatMap((c) => c.runs).sort((a, b) => a.started_at - b.started_at), (r) => runPathFor(db, r.session_id)),
          ...cronRuns.filter((c) => c.earlier).map((c) => v.earlierChecksEntry(task.ref, c.w, c.runs[0].started_at * 1000 - 1)),
        ]
      : [];
    if (linkNames) await linkNames.ensure(linksIn(task, items), 3000, task.id).catch(() => {});
    const resolve = resolver(task.id);
    const hasFiles = items.some((it) => (it.files || []).some((f) => resolve(f))) || !!db.prepare("SELECT 1 FROM files WHERE source = 'upload' AND task_id = ?").get(task.id);
    const runId = running ? tasks.liveEvents(task.id)?.runId || tasks.activeRun(task.id)?.run_id || null : null;
    const requestFiles = files ? files.requestFiles(task.id) : [];
    const calls = (voice?.callsFor(task.id) || []).map((c) => ({ ts: c.started_at, html: v.callLogHtml(c) }));
    // Notes kept on a Done / Ready for review task without a turn.
    const kept = (tasks.keptNotes?.(task.id) || []).map((n) => ({ ts: n.created_at, html: v.keptNoteHtml(n, resolve) }));
    // What people said on it while a person worked it, in time order with the rest.
    const said = taskMessages(db, task.id).map((m) => ({ ts: m.created_at, html: v.personMessageHtml(m, resolve, viewerId()) }));
    kept.push(...said);
    // What the page showed and later replaced (cards with how each ended, earlier notes and results),
    // each at the time it ended, next to what replaced it: nothing the owner read disappears.
    const shown = shownHistory(db, task.id);
    kept.push(...v.pastEntries(endedCards(db, task.id), shown, resolve));
    // A project's or workspace's chat: that work's cards in its conversation (chatcards.js).
    if (task.status === 'chat') kept.push(...v.chatEntries(chatCards(db, chatScope(db, task)), taskOptions));
    if (task.sorting) kept.push({ ts: Date.now(), html: v.sortingHtml(tasks.currentStep(task.id)) });
    // The agent's own software is broken and the app is waiting it out: said where its broken turn ended.
    const fault = tasks.faultLine?.(task.id);
    if (fault) kept.push({ ts: Date.now(), html: v.sortingHtml(fault) });
    // An update has the agent away for a moment: said where the answer will come. When the steps can't be
    // read either, the line in their place already says it (stepsFailure).
    const update = !task.sorting && !error && tasks.updateLine?.(task.id);
    if (update) kept.push({ ts: Date.now(), html: v.sortingHtml(update) });
    if (personOnly && task.brief) kept.push({ ts: task.created_at, html: v.personBriefHtml(task, resolve) });
    task.gated = gate.waiting(task.id).map((r) => {
      if (!r.system.startsWith(OUT)) return r;
      const me = viewer();
      // The button itself where this person, on this device, could say yes on the next page with one press.
      return { ...r, tap: !!me && !gate.whyNot(me, r.id) && second.passed(me.id, viewerSession()) };
    });
    // With a card for somebody's own account or the company's, a tap says it is the other one.
    const account = (a) => (personBrowsers && (a.agent === 'main' || personOfKey(a.agent) != null) ? { mine: personOfKey(a.agent) != null, seen: listPeople(db).some((p) => p.role !== 'system' && p.id !== viewer()?.id && canSee(db, p, task)), flip: !!viewer() && maySignAs(a, viewer()) } : null);
    const stops = (a) => !!viewer() && mayStopAsk(a, task, viewer());
    task.signIns = signIns.openOn(task.id).map((a) => {
      if (!a.allow) return { ...a, account: account(a), mayStop: stops(a), first: ownersFirst(a), can: !viewer() || maySign(a, viewer()), others: viewer() ? othersOn(a.agent, viewer().id) : '', who: orWords(maySignIn(a).map((p) => p.label)) };
      const place = placeOfWork(a.allow);
      return { ...a, mayStop: stops(a), mine: !!viewer() && gateOwner(viewer()), place: place.name, people: words(place.people.map((p) => p.name)), open: words(sites.on(a.agent).map((x) => x.name)), owners: words(listPeople(db).filter(gateOwner).map((p) => p.label)) };
    });
    // One for somebody's own browser has its button for them alone, and needs no right to approve.
    task.signIns = task.signIns.map((a) => (personOfKey(a.agent) == null ? a : personOfKey(a.agent) === viewer()?.id ? { ...a, can: true } : { ...a, mayStop: stops(a), waitsFor: someone(personOfKey(a.agent)) }));
    if (cards) {
      const me = viewer();
      const looks = { user: me, passed: !!me && !!viewerSession() && second.passed(me.id, viewerSession()), hasStep: !!me && second.has(me.id) };
      task.connect = cards.openOn(task.id).map((c) => cards.shown(c, looks));
      task.connected = cards.untold(task.id);
      for (const c of task.connect) if (c.s.prepare && ['owner', 'colleague'].includes(c.as)) c.certificate = await systems.run(c.on[0] || 'main', 'prepare', c.svc).catch(() => null);
    }
    task.skillDrafts = skillFiles?.toCheck(viewer(), task.id) || [];
    task.repeats_html = repeatsHtml(task);
    // Just answered, in its seconds of Undo: its page says that, not that other work is going on.
    task.at_work = atWork(db).has(task.id) && !['pending', 'sending'].includes(heldYes?.on(`t${task.id}`)?.status);
    task.key_asks = keyAsks.openFor(task.id).map((k) => ({ id: k.id, name: k.name, label: k.label, why: k.why, steps: JSON.parse(k.steps || '[]') }));
    for (const html of v.stepCards(task)) kept.push({ ts: Date.now() + 1000, html });
    const view = { task, reading, people: peopleView(task), running, runId, going, slot: tasks.slots?.placeOf(task.id) || null, options: taskOptions(task), queued, mayChange: mayChangeQueued(task.id), held: voiceSends?.forTask(task.id) || [], later: later ? later.forTask(task.id, holder()) : [], items, labelling, error, retry, calm, workers: ws, checks: [...checks, ...calls, ...kept].sort((a, b) => a.ts - b.ts), resolve, requestFiles, hasFiles, calls: callsAt, usage: taskUsage(db, task.id), shown, member: member(), back: `/${v.tagQuery(slugsOf(active))}` };
    // Its conversation is drawn here, in slices, so every page that shows it puts the rest round it at once.
    await turn();
    view.thread = await v.taskThread(view);
    return view;
  }

  app.get('/t/:ref', async (req, res) => {
    if (req.lockedTask) return page(res, { title: 'Private task', page: 'wide', active: 'tasks', wide: lockedPage(db, req.lockedTask) });
    const task = getTask(db, req.params.ref);
    if (!task) return missing(res, NO_TASK_HERE);
    const active = activeTags(req.query.tags);
    if (task.status === 'chat' && processIdOfChat(task)) {
      const p = getProcess(db, processIdOfChat(task));
      return res.redirect(302, p ? processHref(p, { chat: true }) : '/processes');
    }
    if (task.status === 'chat' && !/^ACHAT-\d+$/.test(task.ref)) return res.redirect(302, task.task_type_id ? routineHref({ id: task.task_type_id, link_code: task.type_code, name: task.type_name }, { chat: true }) : task.project ? `/projects/${task.project.slug}/chat` : `/w/${workspaceById(db, workspaceIdOfChat(task) ?? 0)?.slug || 'group'}/chat`);
    if (task.ref !== req.params.ref) return res.redirect(301, `/t/${task.ref}${v.tagQuery(slugsOf(active))}`);
    tasks.markSeen(task.id);
    // The list beside it is the one /live-list keeps for this page (same key), on the person's own
    // tab: built fresh only when something changed, and the page's first list refresh then finds it.
    const tags = String(req.query.tags || '');
    const tab = tabFor(req, active);
    const list = sharedList(JSON.stringify([`/t/${task.ref}`, tags, tab, '', showTests(), viewerId()]), () => inboxColumn(task.ref, activeTags(tags), tab, { exact: false })).list;
    await turn();
    const view = await taskView(task, active, { patience: OPEN_WAIT_MS });
    await turn();
    page(res, { title: task.title, page: 'task', active: 'inbox', place: placeSlug(active), filter: { active, base: '/' }, list, detail: v.taskDetail(view) });
  });

  // The open task alone, for the desktop pane.
  app.get('/t/:ref/pane', async (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return res.status(404).json({ error: 'not found' });
    // ?peek=1 is the page fetching a task ahead (pointer resting on its row): not yet seen.
    if (!req.query.peek) tasks.markSeen(task.id);
    const view = await taskView(task, [], { patience: OPEN_WAIT_MS });
    await turn();
    res.json({ title: `${task.title} · TechTeamUp`, html: v.taskDetail(view) });
  });

  // Fresh top card + thread after a run ends or the task changes.
  app.get('/t/:ref/partial', async (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return res.status(404).json({ error: 'not found' });
    tasks.markSeen(task.id);
    const view = await taskView(task);
    await turn();
    res.json({ top: task.status === 'chat' ? chatTop(task) : v.taskTop(task, view), thread: view.thread, queue: v.queueHtml(view.queued, { running: view.running, resolve: view.resolve, held: view.held, mayChange: view.mayChange }), later: v.laterHtml(view.later), running: view.running, runId: view.runId, labelling: view.labelling, error: view.error, retry: view.retry, calm: view.calm });
  });

  // A step's folded detail, or one call's whole input or result, read when its box is opened on
  // the page (views.js stepHtml, longPart): a long task's page carries only the start of each.
  // Found by its call's id in the steps the page itself is built from.
  const partOf = (req) => (['input', 'step'].includes(req.query.part) ? req.query.part : 'result');
  const findCall = (items, id) => {
    for (const it of items) {
      const c = it.kind === 'step' ? it.calls.find((x) => x.id === id) : null;
      if (c) return { step: it, call: c };
    }
    return null;
  };
  async function sendCall(req, res, calls, read) {
    try {
      const { items = [], error = null } = (await read()) || {};
      const found = findCall(items, req.params.id);
      if (!found) return res.status(error ? 502 : 404).json({ error: error || 'This step is no longer in the history. Reload the page.' });
      const part = partOf(req);
      res.set('Cache-Control', 'private, no-store');
      if (part === 'step') return res.json({ html: v.stepDetail(found.step, calls) });
      if (part === 'input') return res.json({ text: shownCall(found.call).args || '{}' });
      return res.json({ text: shownCall(found.call).result ?? '' });
    } catch (e) {
      res.status(502).json({ error: `Could not read it just now (${String(e.message).slice(0, 120)}). Close it and open it again to retry.` });
    }
  }
  app.get('/t/:ref/calls/:id', (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return res.status(404).json({ error: 'not found' });
    return sendCall(req, res, `/t/${encodeURIComponent(task.ref)}/calls`, () => taskItems(task));
  });
  app.get('/t/:ref/:n/calls/:id', (req, res) => sendCall(req, res, `/t/${encodeURIComponent(req.params.ref)}/${req.params.n}/calls`, () => workerView(req.params.ref, req.params.n, { detail: false })));
  app.get('/run/:sid/calls/:id', (req, res) => sendCall(req, res, `/run/${encodeURIComponent(req.params.sid)}/calls`, () => runView(req.params.sid, { draw: false })));

  app.get('/t/:ref/live', (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return res.status(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    // The owner's message that started the run, and any pushed into it, go with their html: their
    // words and the files sent with them as previews, as the thread shows them once the run ends.
    const body = (text) => v.ownerBody(String(text || '').replace(/^\[Relayed from [^\]]+\] /, ''), resolver(task.id));
    // With how it got here: read by the going run at a time, or started this run.
    const note = (text, ts, isSteer) => sendNote({ text: String(text || '').replace(/^\[Relayed from [^\]]+\] /, ''), ts, steer: isSteer }, sendsFor(db, task.id))?.text || null;
    const steer = (ev) => (ev?.event === 'owner.steer' ? { ...ev, html: body(ev.text), sent: note(ev.text, ev.at, true) } : ev);
    // A member's live steps name other tasks only by the titles they may see.
    const scope = req.user && !isAdmin(req.user) ? scopeFor(db, req.user) : null;
    const scoped = (ev) => {
      if (!ev || typeof ev !== 'object') return ev;
      let out = ev;
      if (ev.rawPreview != null) out = { ...out, preview: scope ? refsToTitles(ev.rawPreview, (ref) => taskTitleByRef(db, ref, scope)) : ev.preview, rawPreview: undefined };
      if (ev.rawResult != null) out = { ...out, result: scope ? refsToTitles(ev.rawResult, (ref) => taskTitleByRef(db, ref, scope)) : ev.result, rawResult: undefined };
      return out;
    };
    const withHtml = (msg) => {
      let out = msg;
      if (Array.isArray(out.events)) out = { ...out, events: out.events.map(scoped) };
      if (out.type === 'event' && out.ev) out = { ...out, ev: scoped(out.ev) };
      if (msg.kind === 'message' && msg.input && (msg.type === 'replay' || msg.type === 'run_start')) out = { ...out, html: body(msg.input), sent: note(msg.input, msg.startedAt || Date.now(), false) };
      if (Array.isArray(out.events) && out.events.some((e) => e?.event === 'owner.steer')) out = { ...out, events: out.events.map(steer) };
      if (out.type === 'event' && out.ev?.event === 'owner.steer') out = { ...out, ev: steer(out.ev) };
      return out;
    };
    const still = stillFor(req, res, task.id);
    const send = (msg) => still() && res.write(`data: ${JSON.stringify(withHtml(msg))}\n\n`);
    // Filed or put into another task before this page was listening: it goes there now.
    if (task.ref.toUpperCase() !== String(req.params.ref).trim().toUpperCase()) send({ type: 'moved', ref: task.ref, title: task.title, other: true });
    const live = tasks.liveEvents(task.id);
    // A run shown from its transcript (partial) is in the thread already: the live area only says it goes.
    if (live?.partial) send({ type: 'replay', runId: live.runId, partial: true, startedAt: live.startedAt || null, events: [] });
    else send({ type: 'replay', runId: live?.runId || null, kind: live?.kind, input: live?.input, note: live?.note, startedAt: live?.startedAt || null, events: live?.events || [] });
    const key = `task:${task.id}`;
    tasks.hub.on(key, send);
    // A chat with cards: a change to any task in its work refreshes the chat, so a card shows,
    // settles or comes back as finished while the owner is in it (once per burst of changes).
    const cardScope = chatScope(db, task);
    let cardsTimer = null;
    const onAny = cardScope
      ? (m) => {
          if (m?.type !== 'task' || m.taskId === task.id || cardsTimer || !inScope(db, cardScope, m.taskId)) return;
          cardsTimer = setTimeout(() => {
            cardsTimer = null;
            send({ type: 'cards' });
          }, 300);
        }
      : null;
    if (onAny) tasks.hub.on('any', onAny);
    const ping = setInterval(() => still() && res.write('event: heartbeat\ndata: {}\n\n'), 20_000);
    res.on('error', (e) => serverError(req, e, 'sse'));
    req.on('close', () => {
      clearInterval(ping);
      clearTimeout(cardsTimer);
      if (onAny) tasks.hub.off('any', onAny);
      tasks.hub.off(key, send);
    });
  });

  // A worker's page (sub-task REF/n) and its live refresh.
  // detail: a background process's own output and the runs it started (not needed to find a step).
  async function workerView(ref, n, { detail = true } = {}) {
    if (!workers || !/^\d+$/.test(n)) return null;
    const task = getTask(db, ref);
    const w = task && workers.get(task.ref, n);
    if (!w) return null;
    let items = [];
    let labelling = false;
    let error = null;
    let runs = [];
    let proc = null;
    let started = [];
    if (w.kind === 'cron_job') {
      runs = withRunHrefs(db.prepare('SELECT session_id, started_at, final_text FROM cron_runs WHERE cron_job_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT 100').all(w.source_id, w.started_at / 1000));
    } else {
      try {
        const src = await workers.source(w);
        // Steps are labelled per Hermes session (a hermes -z process's own run session included).
        const key = w.kind.startsWith('hermes') ? w.source_id : w.kind === 'process' && w.run_session ? w.run_session : `${w.kind}:${w.source_id}`;
        ({ items, labelling } = await steps(key, src.msgs, { brief: true }, `Worker for task "${task.title}": ${w.title}`, w.status !== 'running', async () => (await workers.source(w)).msgs));
        if (src.meta.missing) error = 'Could not find this worker\'s log on this server.';
      } catch (e) {
        error = `Could not load this worker's steps just now (${e.message.slice(0, 120)}). Reload to try again.`;
        errors?.record({ source: 'server', kind: 'hermes', message: `Worker steps not loaded: ${e.message}`, stack: e.stack, where: `worker view ${w.kind}`, ref: task.ref });
      }
      // A background process: what it is, its output, what it is running now and the Hermes runs it
      // started (each with its own steps), from the agent's host.
      if (w.kind === 'process' && detail) {
        ({ proc, started } = await processDetail(task, w));
        started = (started || []).map((x) => (x?.run?.session_id ? { ...x, href: runPathFor(db, x.run.session_id) } : x));
      }
    }
    const view = { task, w, items, runs, labelling, error, proc, started, resolve: resolver(task.id) };
    if (detail) await v.workerThreads(view);
    return view;
  }

  // The newest few Hermes runs a background process started show their steps on its page; any
  // older ones are listed with a link to their own page.
  const STARTED_INLINE = 4;
  async function processDetail(task, w) {
    let proc;
    try {
      proc = await workers.show(w);
    } catch (e) {
      proc = { error: `Could not read this run from the agent's host just now (${String(e.message).slice(0, 120)}). It will show on the next refresh.` };
    }
    const list = (proc?.runs || []).filter((r) => r.session_id && r.session_id !== w.run_session);
    const started = await Promise.all(
      list.map(async (r, i) => {
        const rec = db.prepare('SELECT title, started_at, ended_at, last_active FROM runs WHERE session_id = ?').get(r.session_id);
        const run = { session_id: r.session_id, started_at: rec?.started_at || r.started_at, ended_at: rec?.ended_at ?? null, last_active: rec?.last_active || null, title: rec?.title || '' };
        if (i < list.length - STARTED_INLINE) return { run, items: null };
        try {
          const msgs = await adapter.messages(r.session_id);
          const last = msgs.length ? Date.parse(msgs[msgs.length - 1].timestamp) || 0 : 0;
          // The host says whether the run's own process is still going; older records can't, so
          // then it is done once it has ended or gone quiet for 30 minutes.
          const done = r.alive === false || run.ended_at != null || (r.alive == null && last && Date.now() - last > 30 * 60_000);
          const { items } = await steps(r.session_id, msgs, { brief: true }, `Run started by "${w.title}" for task "${task.title}"`, done);
          return { run: { ...run, running: !done }, items };
        } catch (e) {
          return { run, items: null, error: e.status === 404 ? 'Starting…' : null };
        }
      }),
    );
    return { proc, started };
  }

  app.get('/t/:ref/:n/partial', async (req, res) => {
    const view = await workerView(req.params.ref, req.params.n);
    if (!view) return res.status(404).json({ error: 'not found' });
    res.json({ html: v.workerPage(view), live: view.w.status === 'running' || view.labelling || view.started?.some((x) => x.run.running) });
  });

  app.get('/t/:ref/:n', async (req, res, next) => {
    const view = await workerView(req.params.ref, req.params.n);
    if (!view) return next();
    page(res, { title: refsToTitles(view.w.title, (ref) => taskTitleByRef(db, ref)), page: 'run', active: 'inbox', wide: v.workerPage(view) });
  });

  // The card a page had up when something was pressed or written on it (cards.js); null from a page that doesn't say.
  const cardOf = (req) => (typeof req.body?.card === 'string' ? req.body.card.slice(0, 40) : null);
  if (knows) knowsRoutes(app, { db, knows, express, page, adminShell: v.adminShell, adminOnly: (q, r) => adminOnly(q, r) });
  const waitingFiles = (req) => ownUploads(req, Array.isArray(req.body.files) ? req.body.files.filter((x) => typeof x === 'string').slice(0, 20) : []).map((id) => files?.row(id)).filter(Boolean).map((f) => ({ id: f.id, name: f.name, kind: f.kind }));
  app.post('/t/:ref/message', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    const up = getTask(db, req.params.ref) ? cardKey(getTask(db, req.params.ref)) : null; // the card on it as this arrived
    try {
      const ids = ownUploads(req, Array.isArray(req.body.files) ? req.body.files.filter((x) => typeof x === 'string').slice(0, 20) : []);
      let task = getTask(db, req.params.ref);
      // A card's answers are its owner's; another person writes, they don't answer for them.
      const answering = req.body.tap === true || req.body.tap === 1 || req.body.tap === '1' || (req.body.q != null && req.body.q !== '');
      if (task && answering && !ownsOrAdmin(req, task)) return refuse(req, res, `Only ${person(db, ownerIdOf(db, task))?.label || 'its owner'} answers this task's questions.`);
      // On a finished task that is its workspace's own agent now, whoever did it before.
      if (task && ownTakesTask(db, task.id)) task = getTask(db, task.ref);
      // Writing to a task an agent works is using that agent: a member needs it allowed.
      if (task && req.user && workerOf(db, task).type === 'agent' && !mayUseAgent(db, req.user, workerOf(db, task).id)) return refuse(req, res, `You can't use ${workerOf(db, task).name}: an admin can allow it on the People page.`);
      if (task && files) files.claim(ids, task.id);
      // q: the question an answer button (or the box, while questions are open) was answering.
      const device = deviceName(req.headers['user-agent']);
      // An answer to an open question is saved at once, not after Whisper types up a voice note
      // sent with it (the card sat on the question for the 20s that took, the note gone).
      const asking = !!(task && task.status === 'needs_you' && openSet(db, task.id));
      // A message begun before the questions came: it reaches the task as one, never as an answer.
      const beside = asking && !!req.body.beside;
      // The page's own id for this send: a retry after a dropped connection is the same message.
      const receipt = typeof req.body.receipt === 'string' && /^[\w-]{8,64}$/.test(req.body.receipt) ? `web-${req.body.receipt}` : null;
      // A voice note still being typed up (or an earlier message to the task still waiting for
      // one): written down now and the page answered at once; it goes to the task when the words
      // are ready, surviving restarts (the phone waited open for Whisper and lost it).
      // The same send again (the phone never heard back): already held, or sent from here.
      if (task && receipt && voiceSends?.row(receipt)) {
        tasks.markSeen(task.id);
        if (wantsJson) return res.json({ ref: task.ref, held: true, queue: queueFor(task.id) });
        return res.redirect(303, `/t/${task.ref}`);
      }
      if (task && later?.waiting(receipt, req.user?.id ?? null, task.id)) return res.json({ ref: task.ref, waits: true, later: v.laterHtml(later.forTask(task.id, holder())) });
      // Held voice notes go later without a sender, so only the owner's are held.
      if (task && voiceSends && !asking && ownerIdOf(db, task) === (req.user?.id ?? ownerIdOf(db, task)) && voiceSends.holds(task.id, ids)) {
        voiceSends.hold({ id: receipt || `srv-${crypto.randomUUID()}`, taskId: task.id, text: req.body.text, ids, device, card: cardOf(req) ?? cardKey(task) });
        tasks.markSeen(task.id);
        if (wantsJson) return res.json({ ref: task.ref, held: true, queue: queueFor(task.id) });
        return res.redirect(303, `/t/${task.ref}`);
      }
      const tap = req.body.tap === true || req.body.tap === 1 || req.body.tap === '1';
      // A tapped answer that would start the assistant waits a few seconds, with Undo (heldyes.js).
      const said = { q: req.body.q ?? null, qs: req.body.qs ?? null, card: cardOf(req) };
      const yesId = `t${task?.id}-${receipt || crypto.randomUUID()}`;
      const starts = answering && !beside && !ids.length && waitsForUndo(req) ? tasks.startsWork(req.params.ref, req.body.text, said) : null;
      if (task && (starts || heldYes?.row(yesId))) {
        const h = heldYes.hold({ id: yesId, about: `t${task.id}`, taskId: task.id, userId: req.user?.id ?? null, label: starts, body: { text: req.body.text, on: { ...said, device } } });
        if (h.status === 'refused') throw Object.assign(new Error(h.error), { status: 409 });
        tasks.markSeen(task.id);
        return res.json({ ref: task.ref, ...yesSaid(req, h, task.title, task.action ? 'Approved' : `Answered “${h.label}”`, task.ref) });
      }
      const r = await tasks.message(req.params.ref, req.body.text, { files: files ? await attachmentsFor(ids, { wait: !asking || beside }) : null, q: req.body.q ?? null, qs: req.body.qs ?? null, card: cardOf(req), device, receipt, tap, ...(beside ? { aside: true, via: 'the message box' } : {}), user: req.user || null, bystander: !!task && !ownsOrAdmin(req, task) });
      if (r.answered) console.log(`answer ${r.ref}${req.body.q != null ? ` q${req.body.q}` : ''}${r.repeat ? ' (repeat)' : ''} from ${device || 'unknown device'}: ${String(req.body.text || '').replace(/\s+/g, ' ').slice(0, 60)}`);
      const t = getTask(db, r.ref);
      if (t) tasks.markSeen(t.id);
      // A queued message comes back with the queue as it now stands, so the page swaps its
      // sending bubble for the queued one in one step (nothing blinks out in between).
      if (wantsJson) return res.json(r.queued && t ? { ...r, queue: queueFor(t.id) } : r);
      res.redirect(303, `/t/${r.ref}`);
    } catch (e) {
      // The agent is away and the words couldn't be checked (Who gets what): held for their writer alone, and sent when
      // it is back. An answer to a question isn't held: the question is still up, and may have changed by then.
      const t = e.away && later && wantsJson && !(req.body.tap || req.body.beside || (req.body.q != null && req.body.q !== '')) ? getTask(db, req.params.ref) : null;
      if (t) {
        const id = typeof req.body.receipt === 'string' && /^[\w-]{8,64}$/.test(req.body.receipt) ? `web-${req.body.receipt}` : undefined;
        later.add({ kind: 'message', ref: t.ref, text: req.body.text, files: waitingFiles(req), userId: req.user?.id ?? null, card: cardOf(req) ?? up, waits: true, id });
        tasks.markSeen(t.id);
        return res.json({ ref: t.ref, waits: true, later: v.laterHtml(later.forTask(t.id, holder())) });
      }
      const code = e.status === 409 ? 409 : 400;
      // A refused stale answer is the protection working, not a fault: noted, not an error.
      if (code === 409) console.log(`answer refused ${req.params.ref}${req.body.q != null ? ` q${req.body.q}` : ''}${req.body.tap ? ` tap "${String(req.body.text || '').slice(0, 60)}"` : ''} from ${deviceName(req.headers['user-agent']) || 'unknown device'}: ${e.message}`);
      else log.error(`message ${req.params.ref}: ${e.message}`);
      if (wantsJson) return res.status(code).json({ error: e.message });
      res.status(code).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // A message with a voice note that could not be sent after its tries: Try again.
  app.post('/t/:ref/voice-send/:id/retry', express.json(), (req, res) => {
    const t = getTask(db, req.params.ref);
    const r = t && voiceSends?.row(req.params.id);
    if (!r || r.task_id !== t.id) return res.status(404).json({ error: 'not found' });
    voiceSends.retry(r.id);
    res.json({ ok: true, queue: queueFor(t.id) });
  });

  // A queued message: Edit (new words), Cancel (never sent) or Send now (into the going run).
  // Each answers with the queue as it now stands; 409 when the assistant already has it.
  app.post('/t/:ref/queued/:id/:act', express.json(), async (req, res, next) => {
    const { ref, id, act } = req.params;
    if (!['edit', 'cancel', 'now'].includes(act)) return next();
    // A queued message is its author's: only they, the task's owner or an admin change, withdraw or
    // push it, and pushing it into the run is using the agent, so a member needs leave for that too.
    const qt = getTask(db, ref);
    if (qt && req.user && !isAdmin(req.user)) {
      const row = db.prepare('SELECT author_id FROM queued WHERE id = ? AND task_id = ?').get(Number(id), qt.id);
      if (row && row.author_id !== req.user.id && !ownsOrAdmin(req, qt)) return refuse(req, res, 'Only who wrote this message, or the task\'s owner, can change it.');
      if (act === 'now' && workerOf(db, qt).type === 'agent' && !mayUseAgent(db, req.user, workerOf(db, qt).id)) return refuse(req, res, `You can't use ${workerOf(db, qt).name}: an admin can allow it on the People page.`);
    }
    try {
      const r = act === 'edit' ? tasks.editQueued(ref, id, req.body?.text, req.user?.id ?? null) : act === 'cancel' ? tasks.cancelQueued(ref, id) : await tasks.sendQueuedNow(ref, id);
      const t = getTask(db, r.ref);
      tasks.markSeen(t.id);
      console.log(`queued ${act} ${r.ref} #${r.id}${act === 'now' ? (r.steered ? ' (into the going run)' : ' (as the next run)') : ''}`);
      res.json({ ...r, queue: queueFor(t.id) });
    } catch (e) {
      const code = [400, 404, 409].includes(e.status) ? e.status : 500;
      if (code === 500) log.error(`queued ${req.params.act} ${req.params.ref}: ${e.message}`);
      const t = getTask(db, req.params.ref);
      res.status(code).json({ error: e.message, sent: !!e.sent, ...(t ? { queue: queueFor(t.id) } : {}) });
    }
  });

  // Answering one after another: everything waiting on the owner, in the Needs you tab's order
  // (questions, then work ready for review), plus where the given task now stands.
  app.get('/queue', (req, res) => {
    const tags = slugsOf(activeTags(req.query.tags));
    const refs = ['needs_you', 'review'].flatMap((s) => listTasks(db, { tags, status: s, listed: true, snoozed: false, ...(viewer() ? { mine: viewer() } : {}) }).map((t) => t.ref));
    const asked = req.query.cur ? getTask(db, String(req.query.cur)) : null;
    const cur = asked && canSee(db, viewer(), asked) ? asked : null;
    res.json({ refs, status: cur?.status || null, card: cur ? cardKey(cur) : null, snoozed: isSnoozed(cur) || isPaused(cur) });
  });

  // Stop a standing approval: the next ask for that action comes to the owner again.
  app.post('/t/:ref/grant/:id/stop', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    try {
      const r = tasks.stopGrant(req.params.ref, req.params.id);
      if (wantsJson) return res.json(r);
      res.redirect(303, `/t/${r.ref}`);
    } catch (e) {
      if (wantsJson) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // Jobs that repeat on a task (repeats.js). They act with its owner's access, so only its owner starts,
  // runs or changes one; whoever may answer for the task can stop one.
  const repeatRights = (task) => ({ mine: !viewer() || ownerIdOf(db, task) === viewerId(), mayStop: !viewer() || isAdmin(viewer()) || ownerIdOf(db, task) === viewerId(), blocked: repeatBlock(db, task, viewer() ? viewerId() : null)?.why || '' });
  const repeatsHtml = (task) => (repeats?.on ? repeatRows(task, repeats.forTask(task.id), { ...repeatRights(task), noRefs: v.noRefs }) : '');
  // (What to do has no length limit, so its form takes as much as an agent's call does.)
  app.post('/t/:ref/repeat/:id/:act', express.urlencoded({ extended: false, limit: '2mb' }), express.json({ limit: '2mb' }), (req, res, next) => {
    const { ref, id, act } = req.params;
    if (!repeats?.on || !['edit', 'stop', 'start', 'now'].includes(act)) return next();
    const task = getTask(db, ref);
    if (!task) return res.status(404).json({ error: `No task ${ref}.` });
    const owns = !req.user || ownerIdOf(db, task) === req.user.id;
    if (!(owns || (act === 'stop' && ownsOrAdmin(req, task)))) return refuse(req, res, act === 'stop' ? 'Only its owner stops this.' : `This runs with ${person(db, ownerIdOf(db, task))?.label || 'its owner'}'s access, so only they can ${act === 'edit' ? 'change' : act === 'now' ? 'run' : 'start'} it.`);
    const uid = req.user ? req.user.id : ownerIdOf(db, task);
    try {
      const b = req.body || {};
      if (act === 'stop') repeats.stop(task, id, `stopped by ${req.user ? person(db, req.user.id)?.label : names.owner}`);
      else if (act === 'edit') repeats.edit(task, uid, id, { what: b.what, every: b.every, time: b.time, days: b.days, day: b.day, hours: b.hours, date: b.date });
      else repeats[act === 'now' ? 'runNow' : 'start'](task, uid, id);
      if (wantsJsonOf(req)) return res.json({ ok: true });
      res.redirect(303, `/t/${task.ref}`);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  });

  // Ready for review: the owner approves it and the task is Done. ("Not done" is a message.)
  app.post('/t/:ref/approve', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    if (!ownsOrAdmin(req, getTask(db, req.params.ref))) return refuse(req, res, 'Only its owner approves a task.');
    try {
      let back = null;
      const r = tasks.approve(req.params.ref, { card: cardOf(req), undoable: (f) => (back = f) });
      if (wantsJson) return res.json({ ...r, ...(back ? { said: manage.offer(req.user, r.ref, 'Approved', back) } : r.words_first ? { said: { text: r.words_first, name: r.title, ref: r.ref } } : {}) });
      res.redirect(303, `/t/${r.ref}`);
    } catch (e) {
      const code = e.status === 409 ? 409 : 400;
      if (wantsJson) return res.status(code).json({ error: e.message });
      res.status(code).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // Snooze a task waiting on the owner until tomorrow morning; snooze=off ends it early.
  app.post('/t/:ref/snooze', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    if (!ownsOrAdmin(req, getTask(db, req.params.ref))) return refuse(req, res, 'Only its owner snoozes a task.');
    try {
      const r = tasks.snooze(req.params.ref, String(req.body?.snooze || 'on') !== 'off');
      if (wantsJson) return res.json(r);
      res.redirect(303, `/t/${r.ref}`);
    } catch (e) {
      if (wantsJson) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // Task slots: a task's priority, letting a waiting task through now, and the limit.
  const slotAnswer = (fn) => (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    try {
      const r = fn(req);
      if (wantsJson) return res.json(r);
      res.redirect(303, req.get('Referer') || '/runs');
    } catch (e) {
      if (wantsJson) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  };
  app.post('/t/:ref/priority', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => tasks.setPriority(req.params.ref, req.body?.priority)));
  app.post('/t/:ref/model', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    if (!['usual', 'strong'].includes(req.body?.model)) throw new Error('model must be usual or strong.');
    return tasks.setStrong(req.params.ref, req.body.model === 'strong', { person: true, by: req.user?.id ?? null });
  }));
  app.post('/t/:ref/line', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => tasks.moveInLine(req.params.ref, req.body?.move)));
  app.post('/t/:ref/run-now', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => tasks.runNow(req.params.ref)));
  // A routine's priority: where its runs wait in the line.
  app.post('/type/:id/priority', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => setRoutinePriority(Number(req.params.id), req.body?.priority)));
  function setRoutinePriority(id, priority) {
    if (!PRIORITIES.includes(priority)) throw new Error('priority must be high, normal or low.');
    if (!db.prepare('UPDATE task_types SET priority = ? WHERE id = ?').run(priority, id).changes) throw new Error('There is no such routine.');
    tasks.slots?.routineReprioritise(id, priority);
    tasks.hub.emit('any', { type: 'slots' });
    return { id, priority };
  }
  // The owner moved a waiting routine run up or down the line, exactly like a task.
  app.post('/runs/routine/:sid/line', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    const d = String(req.body?.move || '').toLowerCase();
    if (d !== 'up' && d !== 'down') throw new Error('move must be up or down.');
    const key = routineKey(req.params.sid);
    if (!tasks.slots?.placeOf(key)) throw new Error('That routine run is not waiting for a slot.');
    const place = tasks.slots.moveInLine(key, d);
    tasks.hub.emit('any', { type: 'slots' });
    return { session_id: req.params.sid, moved: !!place, position: place?.position || null, priority: place?.priority || null };
  }));
  app.post('/runs/routine/:sid/run-now', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    // Let through by hand: during Hold all work it is not stopped at its next beat either.
    if (tasks.slots?.placeOf(routineKey(req.params.sid))) tasks.letRoutineThrough(req.params.sid);
    const ok = tasks.slots?.runNow(routineKey(req.params.sid));
    if (!ok) throw new Error('That routine run is not waiting for a slot.');
    tasks.hub.emit('any', { type: 'slots' });
    return { ok };
  }));

  // Routine runs and the line. Hermes' scheduler asks here, through the ttu_run_slots
  // plugin, before a routine run's agent starts: the run waits in the same line as tasks and holds
  // a slot until it ends. Bearer = the MCP token. POST /api/slots/routine {session_id, job_id,
  // name, wait_s} answers within wait_s (at most 25s) with admitted true or the run's place in
  // line, and the plugin asks again until admitted; /beat while it runs; /release when it ends.
  // Run slots switched off (RUN_SLOTS=off) admit every run at once.
  const bearerOk = (req) => {
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const got = Buffer.from(token);
    const want = Buffer.from(String(mcpKey() || ''));
    return (want.length > 0 && got.length === want.length && crypto.timingSafeEqual(got, want)) || !!agentOfKey(db, token);
  };
  // A run's session id: the job comes with the ask, or the agent can tell it from the session id
  // (Hermes' older cron_<job>_<date>_<time>; its newer local-<hash> ids carry none).
  const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{3,199}$/;
  const JOB_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
  const routineMeta = (b) => {
    const sessionId = String(b?.session_id || '');
    if (!SESSION_RE.test(sessionId)) throw Object.assign(new Error('session_id must be the routine run\'s session id.'), { status: 400 });
    const jobId = String(b?.job_id || adapter.jobOfSession?.(sessionId) || '');
    if (!JOB_RE.test(jobId)) throw Object.assign(new Error('job_id is required with this session id.'), { status: 400 });
    const type = db.prepare('SELECT id, name, job_name, priority, link_code FROM task_types WHERE cron_job_id = ?').get(jobId);
    const title = type?.name || type?.job_name || String(b?.name || '').slice(0, 200) || 'Routine run';
    return { sessionId, jobId, typeId: type?.id ?? null, title, href: type ? routineHref(type) : '/routines', priority: PRIORITIES.includes(type?.priority) ? type.priority : 'normal' };
  };
  const routineApi = (fn) => async (req, res) => {
    if (!bearerOk(req)) return res.status(401).json({ error: 'Not signed in.' });
    try {
      res.set('Cache-Control', 'no-store').json(await fn(req.body || {}, req));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  };
  app.post('/api/slots/routine', express.json(), routineApi(async (b, req) => {
    const meta = routineMeta(b);
    const slots = tasks.slots;
    if (!slots) return { admitted: true, off: true };
    const r = slots.routineAsk(meta);
    if (!r.admitted) {
      const waitMs = Math.min(Math.max(Number(b.wait_s) || 20, 0), 25) * 1000;
      let timer;
      // Waiting is idle: a freeze meanwhile is someone else's.
      const wait = Promise.race([r.wait, new Promise((ok) => (timer = setTimeout(ok, waitMs)))]);
      await (stalls ? stalls.idleWhile(req, wait) : wait);
      clearTimeout(timer);
    }
    const admitted = slots.routineHeld(r.key);
    const place = admitted ? null : slots.placeOf(r.key);
    const st = slots.status();
    return { admitted, position: place?.position ?? null, held: !!place?.held, used: st.used, limit: st.limit, routine_limit: st.routineLimit, routines_used: st.routinesUsed };
  }));
  app.post('/api/slots/routine/beat', express.json(), routineApi((b) => (tasks.slots ? tasks.slots.routineBeat(routineMeta(b)) : { admitted: true, off: true })));
  app.post('/api/slots/routine/release', express.json(), routineApi((b) => ({ released: tasks.slots ? tasks.slots.routineEnd(routineMeta(b).sessionId) : false })));

  // Helper agents. The agent's run-slots plugin asks here from delegate_task's pre-tool
  // hook before any helper starts: POST /api/slots/helpers {session_id (the agent session making the
  // call), n (helpers in the call), wait_s} answers within wait_s (at most 20 s, under Hermes' 30 s
  // hook limit) with granted true and a grant id, or granted false and why. Then /start as each
  // helper starts (its own session), /beat every 30 s with the helpers it has running, /release as
  // one ends. Bearer = the MCP token or an agent key; each agent's helpers are kept apart.
  // copy: which copy of the agent is asking, when it runs as several (agents/hermes/copies.js). Each
  // reports only its own helpers, so one copy's report must not end another's.
  const agentSource = (req) => {
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = agentOfKey(db, token);
    return a ? `agent:${a.id}` : 'main';
  };
  const helperSource = (req) => {
    const copy = String(req.body?.copy || '');
    return agentSource(req) + (/^[A-Za-z0-9_.-]{1,60}$/.test(copy) ? `#${copy}` : '');
  };
  // The task a delegate call belongs to: the task's own session, a helper of it (helpers start
  // helpers), a worker attached to the task (a hermes -z lane), or a later session of the task's
  // conversation. null: a chat or a routine run.
  // source: whose key asked. A limited agent's sessions belong only to tasks it works.
  const taskOfAgentSession = (sid, source = 'main') => {
    const id = taskOfSession(sid);
    const own = source.split('#')[0];
    const a = /^agent:/.test(own) ? agentById(db, own.slice(6)) : null;
    if (id == null || !isLimited(a)) return id;
    const t = getTaskById(db, id);
    return t && agentCanSee(db, a, t) && workerOf(db, t).key === own ? id : null;
  };
  const taskOfSession = (sid) => {
    if (!sid) return null;
    const t = db.prepare('SELECT id FROM tasks WHERE session_id = ?').get(sid);
    if (t) return t.id;
    const h = tasks.slots?.helperList().find((x) => x.sessionId === sid);
    if (h?.taskId != null) return h.taskId;
    const w = db.prepare("SELECT task_id FROM workers WHERE (source_id = ? AND kind IN ('hermes_session','hermes_subagent')) OR run_session = ? ORDER BY id DESC LIMIT 1").get(sid, sid);
    if (w) return w.task_id;
    // A long task's turn goes on in a new session once Hermes compresses it: the runs sync already
    // tied that session to its task (read every minute).
    try {
      const r = db.prepare('SELECT owner_kind, owner_id FROM runs WHERE session_id = ?').get(sid);
      if (r?.owner_kind === 'task') return r.owner_id;
    } catch {
      // no runs read yet
    }
    return null;
  };
  const SID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{3,199}$/;
  const sidOf = (v, name) => {
    const s = String(v || '');
    if (!SID_RE.test(s)) throw Object.assign(new Error(`${name} must be an agent session id.`), { status: 400 });
    return s;
  };
  app.post('/api/slots/helpers', express.json(), routineApi(async (b, req) => {
    const slots = tasks.slots;
    if (!slots) return { granted: true, off: true };
    const parent = sidOf(b.session_id, 'session_id');
    const source = helperSource(req);
    const taskId = taskOfAgentSession(parent, source);
    const n = Math.min(Math.max(Math.floor(Number(b.n) || 1), 1), 50);
    const until = Date.now() + Math.min(Math.max(Number(b.wait_s) || 0, 0), 20) * 1000;
    let r = slots.helperAsk({ parent, taskId, source, n });
    while (!r.granted && Date.now() < until && !/on hold|paused/.test(r.why || '')) {
      await new Promise((ok) => setTimeout(ok, 500));
      r = slots.helperAsk({ parent, taskId, source, n });
    }
    if (r.granted) tasks.hub.emit('any', { type: 'slots' });
    const t = taskId != null ? getTaskById(db, taskId) : null;
    return { granted: r.granted, grant: r.grant || null, why: r.why || null, n, used: r.used, limit: r.limit, per_task: r.perTask, task_used: taskId != null ? r.taskUsed : null, task: t ? t.title : null };
  }));
  app.post('/api/slots/helpers/start', express.json(), routineApi((b, req) => {
    const slots = tasks.slots;
    if (!slots) return { off: true };
    const source = helperSource(req);
    const parent = b.parent_session_id ? sidOf(b.parent_session_id, 'parent_session_id') : null;
    const child = sidOf(b.child_session_id, 'child_session_id');
    const r = slots.helperStart({ parent, child, source, taskId: taskOfAgentSession(parent, source) });
    tasks.hub.emit('any', { type: 'slots' });
    return { started: !!r, per_task: tasks.slots.status().helpersPerTask };
  }));
  app.post('/api/slots/helpers/beat', express.json(), routineApi((b, req) => {
    const slots = tasks.slots;
    if (!slots) return { off: true };
    const live = (Array.isArray(b.live) ? b.live : []).slice(0, 500).map(String).filter((s) => SID_RE.test(s));
    const parents = {};
    if (b.parents && typeof b.parents === 'object') for (const s of live) if (SID_RE.test(String(b.parents[s] || ''))) parents[s] = String(b.parents[s]);
    const before = slots.helpersHeld();
    const r = slots.helperBeat({ source: helperSource(req), live, parents, taskOf: (sid) => taskOfAgentSession(sid, helperSource(req)) });
    if (r.helpers !== before) tasks.hub.emit('any', { type: 'slots' });
    const st = slots.status();
    return { helpers: r.helpers, helper_limit: st.helperLimit, per_task: st.helpersPerTask };
  }));
  app.post('/api/slots/helpers/release', express.json(), routineApi((b, req) => {
    const slots = tasks.slots;
    if (!slots) return { off: true };
    const released = slots.helperEnd({ child: b.child_session_id ? String(b.child_session_id) : null, grant: b.grant ? String(b.grant) : null, source: helperSource(req) });
    if (released) tasks.hub.emit('any', { type: 'slots' });
    return { released };
  }));
  // What is running against the limits now, for the agent host's capacity monitor, and which scheduled
  // jobs are high priority (their ids). A run asks for its slot only once its scheduler has begun it,
  // so the scheduler needs to know beforehand which jobs not to keep behind the others.
  const highRoutines = db.prepare("SELECT cron_job_id AS id FROM task_types WHERE priority = 'high' AND cron_job_id IS NOT NULL ORDER BY cron_job_id").pluck();
  app.get('/api/slots/status', (req, res) => {
    if (!bearerOk(req)) return res.status(401).json({ error: 'Not signed in.' });
    const st = tasks.slots?.status();
    if (!st) return res.json({ off: true });
    res.set('Cache-Control', 'no-store').json({ limit: st.limit, used: st.used, tasks: st.tasksUsed, helpers: st.helpers, helper_limit: st.helperLimit, helpers_per_task: st.helpersPerTask, routines: st.routinesUsed, routine_limit: st.routineLimit, waiting: st.waiting.length, high_routines: highRoutines.all() });
  });

  // How many helpers may run at once in all, and for one task.
  app.post('/runs/helper-limit', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    const helperLimit = writeHelperLimit(db, req.body?.limit);
    tasks.slots?.pump();
    tasks.hub.emit('any', { type: 'slots' });
    return { helperLimit };
  }));
  app.post('/runs/helpers-per-task', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    const helpersPerTask = writeHelpersPerTask(db, req.body?.limit);
    tasks.hub.emit('any', { type: 'slots' });
    return { helpersPerTask };
  }));

  app.post('/runs/limit', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    const limit = writeLimit(db, req.body?.limit);
    tasks.slots?.pump();
    tasks.hub.emit('any', { type: 'slots' });
    return { limit };
  }));

  // How many slots routine runs may hold at once.
  app.post('/runs/routine-limit', express.urlencoded({ extended: false }), express.json(), slotAnswer((req) => {
    const routineLimit = writeRoutineLimit(db, req.body?.limit);
    tasks.slots?.pump();
    tasks.hub.emit('any', { type: 'slots' });
    return { routineLimit };
  }));

  // Hold all work: on (with an optional end time: a picker value, read as UK time, or an
  // ISO time) or off. The page asks first (the confirm dialog); a form post without script works too.
  const holdJson = () => {
    const h = holdNav();
    return { ...h, parts: v.holdParts(h) };
  };
  app.get('/api/hold', (req, res) => res.set('Cache-Control', 'no-store').json(holdJson()));
  app.post('/hold', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    try {
      const on = String(req.body?.hold || '') === 'on';
      if (!on && String(req.body?.hold || '') !== 'off') throw Object.assign(new Error('hold must be on or off.'), { status: 400 });
      const r = on ? await tasks.holdOn({ until: req.body?.until || null, by: 'owner' }) : await tasks.holdOff({ via: 'owner' });
      if (wantsJson) return res.json({ ...r, ...holdJson() });
      let back = String(req.body?.next || '');
      try {
        if (!back && req.get('referer')) back = new URL(req.get('referer')).pathname + new URL(req.get('referer')).search;
      } catch {
        back = '/';
      }
      res.redirect(303, safeNext(back || '/'));
    } catch (e) {
      if (wantsJson) return res.status(e.status || 400).json({ error: e.message });
      res.status(e.status || 400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // Pause (pause=on), Delay (pause=on with until: a quick choice or a date and time) or Resume
  // (pause=off) a task: everything going on for it stops now (tasks.pause).
  app.post('/t/:ref/pause', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    try {
      const off = String(req.body?.pause || 'on') === 'off';
      const until = req.body?.until === 'at' ? req.body?.at || null : req.body?.until || null;
      if (req.body?.until === 'at' && !until) throw new Error('Pick a date and time to delay it until.');
      const r = off ? await tasks.resumeTask(req.params.ref, { via: 'owner' }) : tasks.pause(req.params.ref, { until, via: 'owner' });
      if (wantsJson) return res.json(r);
      res.redirect(303, `/t/${r.ref}`);
    } catch (err) {
      // The words for the assistant's tool name its own argument; a person picked a time.
      const e = err.passed ? new Error('That time has passed. Pick a later one.') : err;
      if (wantsJson) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // Question mode: back to the previous question, or skip the one on screen.
  app.post('/t/:ref/question', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    if (!ownsOrAdmin(req, getTask(db, req.params.ref))) return refuse(req, res, 'Only its owner answers its questions.');
    try {
      const r = await tasks.questionMove(req.params.ref, String(req.body.move || ''), { q: req.body.q, set: req.body.qs });
      console.log(`question ${req.params.ref} ${String(req.body.move || '')} from ${deviceName(req.headers['user-agent']) || 'unknown device'}`);
      const t = getTask(db, r.ref);
      if (t) tasks.markSeen(t.id);
      if (wantsJson) return res.json(r);
      res.redirect(303, `/t/${r.ref}`);
    } catch (e) {
      if (wantsJson) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  const attachmentsFor = (ids, opts) => files.attachments(ids, names.baseUrl, opts);
  // A task's queue as the page shows it: messages waiting for a voice note's words, then
  // the queued ones.
  const queueFor = (taskId) => v.queueHtml(tasks.queuedFor(taskId), { running: !!tasks.activeRun(taskId), resolve: resolver(taskId), held: voiceSends?.forTask(taskId) || [], mayChange: mayChangeQueued(taskId) });
  // A member changes a queued message only if they wrote it or own the task (see the queued route).
  const mayChangeQueued = (taskId) => {
    const me = viewer();
    if (!me || isAdmin(me)) return null;
    const task = getTaskById(db, taskId);
    const owns = task && ownerIdOf(db, task) === me.id;
    return (q) => owns || q.author_id === me.id;
  };

  // A card's strip image turned out not to be there (moved, deleted, never on this host):
  // the strips carrying it are worked out again, so the card stops offering it.
  const dropFromStrips = (id) => {
    for (const t of db.prepare('SELECT * FROM tasks WHERE recent_files LIKE ?').all(`%"${id}"%`)) {
      updateStrip({ db, adapter, files, workers, changed: tasks.changed }, t).catch(() => {});
    }
  };

  // Files: the file itself (with Range, so video seeks), a thumbnail, and a quick check
  // of which ones are available. Served sandboxed and never sniffed.
  const fileHeaders = (res, f, download) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(f.name)}"`);
  };
  // Whether a task is worked by a limited agent (its words never make the app fetch a file).
  const byLimited = (taskId) => {
    // Only what workerOf reads, not the whole task with its counts and costs.
    const t = taskId == null ? null : db.prepare('SELECT id, ref, status, brand_id, task_type_id, worker FROM tasks WHERE id = ?').get(taskId);
    const w = t ? workerOf(db, t) : null;
    return !!w && w.type === 'agent' && isLimited(w.agent);
  };
  const filesOfAsk = (id) => {
    try {
      return JSON.parse(db.prepare('SELECT files FROM asks WHERE id = ?').get(id)?.files || '[]');
    } catch {
      return [];
    }
  };
  // Who may open a file: an admin, the agent with the account's MCP key (it works for the whole
  // account) and the app itself open every file. A member opens a file on a task they can see
  // (people.js canSee, the rule every task page uses), or an upload of their own. Anything else
  // answers as if the file did not exist.
  // A limited agent's key opens only files on tasks in its own workspaces.
  // With teams on, a run opens files with its own key and gets what its task's readers may read. An agent's
  // standing key alone opens only what everyone with a login may see (as its tools do: mcp.js commonGate).
  const mayOpenFile = (req, f) => {
    if (!f) return true;
    if (req.runScope) {
      const s = req.runScope;
      const t = f.task_id != null ? getTaskById(db, f.task_id) : null;
      if (s.askId != null && f.source === 'upload' && filesOfAsk(s.askId).includes(f.id)) return true;
      if (!t) return false;
      if (knows && f.source === 'upload' && knows.sickFile?.(db, f.id)) return false;
      if (knows?.on() && f.source === 'upload' && !(s.taskId != null ? knows.readersOfTask(db, s.taskId) : [s.userId]).every((u) => knows.mayFile(db, u, f.id))) return false;
      if (s.agentId != null && !agentCanSee(db, agentById(db, s.agentId), t)) return false;
      return teamsOn(db) ? runSees(db, s.userId, s.taskId ?? s.place ?? null, t.id) : canSee(db, person(db, s.userId), t);
    }
    if (!req.user && teamsOn(db) && !allOwners(db) && (f.task_id == null || !commonSees(db, f.task_id))) return false;
    // The agent's own key with no run behind it: nobody's work, so nobody to judge a sent file by. Its runs open them with their key.
    if (!req.user && f.source === 'upload' && knows?.on() && !allOwners(db)) return false;
    if (req.agentId != null) {
      const a = agentById(db, req.agentId);
      if (!a) return false;
      if (isLimited(a)) return f.task_id != null && agentCanSee(db, a, getTaskById(db, f.task_id));
    }
    if (isAdmin(req.user) && !(req.user && teamsOn(db))) return true;
    if (f.source === 'upload' && f.uploaded_by != null && f.uploaded_by === req.user.id) return true;
    const t = f.task_id != null ? getTaskById(db, f.task_id) : null;
    // One with health details stays shut after switching off as well.
    if (knows && f.source === 'upload' && knows.sickFile?.(db, f.id) && !(teamsOn(db) && companyOwner(db, req.user.id))) return false;
    if (knows?.on() && f.source === 'upload' && !knows.mayFile(db, req.user.id, f.id)) return false;
    return !!t && canSee(db, req.user, t);
  };
  const fileFor = (req, id) => {
    const f = files?.row(id);
    return f && mayOpenFile(req, f) ? f : null;
  };
  // The uploads a person may send with a message or ask, or discard: an admin, any (as before); a
  // member, only their own that no task has taken yet.
  const ownUploads = (req, ids) =>
    isAdmin(req.user)
      ? ids
      : ids.filter((id) => {
          const f = files?.row(id);
          return !!f && f.source === 'upload' && f.task_id == null && f.uploaded_by === req.user.id;
        });
  app.get('/files/meta', async (req, res) => {
    if (!files) return res.json({});
    const ids = String(req.query.ids || '').split(',').filter((x) => /^[a-z0-9]{6,32}$/.test(x)).slice(0, 60);
    const out = {};
    await Promise.all(ids.map(async (id) => {
      let f = files.row(id);
      if (!f || !mayOpenFile(req, f)) return (out[id] = { ok: false });
      if (f.source !== 'upload') f = await files.check(f);
      if (f.status === 'ok' && f.kind === 'video' && f.duration == null) await files.thumb(f).catch(() => null);
      f = files.row(id);
      if (f.status !== 'ok') dropFromStrips(id);
      out[id] = f.status === 'ok' ? { ok: true, size: f.size, duration: f.duration, name: f.name } : { ok: false };
    }));
    res.json(out);
  });
  app.get('/files/:id/thumb', async (req, res) => {
    const f = fileFor(req, req.params.id);
    const t = f && (await files.thumb(f).catch(() => null));
    if (!t) {
      if (f) dropFromStrips(f.id);
      return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'private, max-age=604800');
    sendFrom(res.type('image/webp'), t);
  });
  // A PDF's pages for the app's viewer: how many there are, then each as an image.
  app.get('/files/:id/pages', async (req, res) => {
    const f = fileFor(req, req.params.id);
    const n = f && f.kind === 'pdf' ? await files.pdfPages(f).catch(() => 0) : 0;
    if (!n) return res.status(404).json({ pages: 0 });
    res.json({ pages: n, shown: Math.min(n, PDF_PAGES) });
  });
  app.get('/files/:id/page/:n', async (req, res) => {
    const f = fileFor(req, req.params.id);
    const p = f && (await files.pdfPage(f, Number(req.params.n)).catch(() => null));
    if (!p) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=604800');
    sendFrom(res.type('image/webp'), p);
  });
  // A still from a video, for whoever may open the video.
  app.get('/files/:id/still/:n', async (req, res) => {
    const f = fileFor(req, req.params.id);
    const p = f && (await files.still(f, Number(req.params.n)).catch(() => null));
    if (!p) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, no-cache'); // asked about again every time, so it shuts when the video does
    sendFrom(res.type('image/webp'), p);
  });
  app.get('/files/:id', async (req, res) => {
    const f = fileFor(req, req.params.id);
    const p = f && (await files.local(f).catch(() => null));
    if (!p) return res.status(404).type('text').send('Not available.');
    fileHeaders(res, f, req.query.download === '1' || f.kind === 'doc');
    sendFrom(res.type(f.mime || 'application/octet-stream'), p, { acceptRanges: true, cacheControl: false });
  });
  // The owner's uploads: one file per request, raw body. They join the task when the message
  // carrying them is sent; one taken off before then is deleted.
  // Upload space left for this person (files.js uploadCapBytes); unlimited for admins.
  const roomFor = (req) => {
    const cap = uploadCapBytes(db, req.user || null);
    return cap === Infinity ? Infinity : cap - files.uploadsUsed(req.user.id);
  };
  // A refused upload: the body still coming is not read; the connection closes after the answer.
  const refuseUpload = (req, res, e) => {
    if (e.status === 413) res.set('Connection', 'close');
    res.status(e.status || 400).json({ error: e.message });
    if (e.status === 413) res.on('finish', () => req.destroy());
  };
  app.put('/t/:ref/upload', async (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task || !files) return res.status(404).json({ error: 'not found' });
    try {
      const f = await files.saveUpload({ name: req.query.name, mime: req.headers['content-type'], stream: req, taskId: null, seconds: req.query.seconds, by: req.user?.id ?? null, maxBytes: uploadMaxBytes, room: roomFor(req), length: req.headers['content-length'] });
      res.json({ id: f.id, kind: f.kind, name: f.name, size: f.size });
    } catch (e) {
      refuseUpload(req, res, e);
    }
  });
  app.delete('/uploads/:id', (req, res) => res.json({ ok: ownUploads(req, [req.params.id]).length > 0 && !!files?.discard(req.params.id) }));
  // Files for the Ask box: not in a task yet; the task the ask files takes them.
  app.put('/ask/upload', async (req, res) => {
    if (!files) return res.status(404).json({ error: 'not found' });
    try {
      const f = await files.saveUpload({ name: req.query.name, mime: req.headers['content-type'], stream: req, taskId: null, seconds: req.query.seconds, by: req.user?.id ?? null, maxBytes: uploadMaxBytes, room: roomFor(req), length: req.headers['content-length'] });
      res.json({ id: f.id, kind: f.kind, name: f.name, size: f.size });
    } catch (e) {
      refuseUpload(req, res, e);
    }
  });
  app.get('/t/:ref/files', async (req, res, next) => {
    const task = getTask(db, req.params.ref);
    if (!task) return next();
    const list = await taskFiles({ db, adapter, workers }, task);
    page(res, { title: `Files · ${task.title}`, page: 'run', active: 'inbox', wide: v.filesPage({ task, list, resolve: resolver(task.id) }) });
  });

  // Web Push: the browser subscribes once; alerts then arrive as app notifications.
  // Urgent requests. The owner answers one (a typed code or a tapped answer) from any page or
  // from the notification; the page asks for the current ones when anything changes.
  app.get('/urgent', (req, res) => res.set('Cache-Control', 'no-store').type('html').send(v.urgentHtml(openUrgent(db, Date.now(), viewerId()), Date.now(), { dock: true })));
  app.post('/u/:id/answer', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const wantsJson = req.is('json') || req.accepts(['html', 'json']) === 'json';
    // A member answers only the requests for them.
    if (member() && !openUrgent(db, Date.now(), viewerId()).some((u) => String(u.id) === String(req.params.id))) return refuse(req, res, 'That request is not for you.', 404);
    try {
      const r = urgent.answer(req.params.id, req.body?.answer, { via: req.body?.via === 'notification' ? 'notification' : 'app' });
      if (wantsJson) return res.json(r);
      res.redirect(303, '/');
    } catch (e) {
      if (wantsJson) return res.status(e.status || 400).json({ error: e.message });
      res.status(e.status || 400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });
  // For agents, routines and workers (bearer = the MCP token, or URGENT_TOKEN, which can only do this):
  // POST /api/urgent {ref?, kind, question, options?, expires_in_minutes?, numeric?, from?, wait_s?} raises one
  // and waits up to wait_s for the answer; GET /api/urgent/:id?wait_s= waits again; POST .../cancel.
  // Which token it is: 'mcp' (the main agent: every request) or 'urgent' (helpers like a second agent: only
  // the requests they raised themselves, so never a code the owner typed for the main agent).
  const urgentBearer = (req) => {
    const got = Buffer.from(String(req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
    const is = (want) => {
      const w = Buffer.from(String(want || ''));
      return w.length > 0 && got.length === w.length && crypto.timingSafeEqual(got, w);
    };
    return is(mcpKey()) ? 'mcp' : is(urgentKey()) ? 'urgent' : null;
  };
  const urgentApi = (fn) => async (req, res) => {
    const by = urgentBearer(req);
    if (!by) return res.status(401).json({ error: 'Not signed in.' });
    if (req.params.id != null && by === 'urgent' && urgent.raisedWith(req.params.id) !== 'urgent') return res.status(404).json({ error: `No urgent request ${req.params.id}.` });
    req.urgentBy = by;
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    try {
      res.set('Cache-Control', 'no-store').json(await fn(req, ac.signal));
    } catch (e) {
      if (!res.headersSent) res.status(e.status || 400).json({ error: e.message });
    }
  };
  const waitS = (v, d = 90) => Math.max(0, Math.min(MAX_WAIT_S, v == null || v === '' ? d : Number(v) || 0));
  app.post('/api/urgent', express.json(), urgentApi(async (req, signal) => {
    const r = urgent.raise(req.body || {}, { raisedWith: req.urgentBy });
    return urgent.wait(r.id, waitS(req.body?.wait_s, 0), { signal });
  }));
  app.get('/api/urgent/:id', urgentApi((req, signal) => urgent.wait(req.params.id, waitS(req.query.wait_s), { signal })));
  app.post('/api/urgent/:id/cancel', express.json(), urgentApi((req) => urgent.cancel(req.params.id)));
  // POST /api/urgent/:id/report {text}: an armed action's runner says what it did with the answer.
  app.post('/api/urgent/:id/report', express.json(), urgentApi((req) => urgent.report(req.params.id, req.body?.text)));

  app.post('/first-steps/hide', (req, res) => {
    if (req.user) hideFirstSteps(db, req.user.id);
    res.redirect(303, '/');
  });
  app.get('/push/key', (req, res) => res.json({ key: notifier?.publicKey || null }));
  app.post('/push/subscribe', express.json(), (req, res) => {
    try {
      notifier.subscribe(req.body, req.get('user-agent'), req.user?.id ?? null);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  app.post('/push/unsubscribe', express.json(), (req, res) => {
    notifier?.unsubscribe(req.body?.endpoint, req.user?.id ?? null);
    res.json({ ok: true });
  });
  // Notifications left in the tray: an open page asks which tasks still need the owner and closes
  // the rest; the device's service worker reports what its tray now shows.
  app.get('/push/open', (req, res) => res.json({ tags: notifier?.openTags(req.user?.id ?? null) || [] }));
  app.post('/push/shown', express.json(), (req, res) => {
    res.json({ ok: !!notifier?.report(req.body?.endpoint, req.body?.tags, req.get('user-agent'), req.body?.forced === true, req.user?.id ?? null) });
  });
  // The phone app's device token (the shared native bridge posts {platform, token, kind, app}): kept for the
  // person signed in, and registered with the push relay (nativeapp.js). Signed out: 401.
  app.post('/api/native/push-token', express.json({ limit: '8kb' }), async (req, res) => {
    try {
      const r = await registerDevice(db, relay, { platform: String(req.body?.platform || ''), token: req.body?.token, userId: req.user?.id ?? null, sessionHash: auth?.session(req)?.token_hash || null, appVersion: appVersionOf(req.get('user-agent')), buttons: drawsButtons(req.get('user-agent')), log });
      res.json(r);
    } catch (e) {
      if (!e.status) log.error(`native push token: ${e.message}`);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not save this device.' });
    }
  });

  // Delete my account (My settings): the person's password again; the account's owner and the only admin
  // are told what to do instead (people.js deleteBlockOf). Signed out afterwards, on a public page.
  const deletePage = (res, opts = {}) => page(res, { title: 'Delete my account', page: 'wide', active: 'settings', wide: v.deleteAccountPage(opts) });
  app.get('/settings/delete-account', (req, res) => {
    if (!auth || !viewer()) return missing(res, 'There is no account to delete here.');
    deletePage(res, { blocked: deleteBlockOf(db, viewer().id) });
  });
  app.post('/settings/delete-account', express.urlencoded({ extended: false }), async (req, res) => {
    const me = viewer();
    if (!auth || !me) return res.status(404).json({ error: 'There is no account to delete here.' });
    const blocked = deleteBlockOf(db, me.id);
    if (blocked) return deletePage(res.status(409), { blocked });
    const wait = auth.tryStart(req);
    if (wait) return deletePage(res.status(429), { error: `Too many tries. Try again in ${wait} minute${wait > 1 ? 's' : ''}.` });
    const ok = await auth.confirmPassword(me.id, req.body?.password);
    auth.tryEnd(req, ok);
    if (!ok) return deletePage(res.status(400), { error: "That password isn't right." });
    forgetPerson(db, relay, me.id);
    deleteOwnAccount(db, me.id);
    whatsapp?.tidy().catch((e) => log.error(`whatsapp: ${e.message}`));
    browserGoes(me.id);
    log.log(`person ${me.id} deleted their own account`);
    auth.logout(req, res);
    res.redirect(303, '/account-deleted');
  });
  app.get('/account-deleted', (req, res) => res.type('html').send(v.accountDeletedPage()));

  // Who an ask is for (teams on): the team, and private or not when the person said.
  const teamAsked = (b) => ({ team: b?.team ?? null, own: b?.private == null || b.private === '' ? null : b.private === true || String(b.private) === '1' });
  const laterPlace = (req, b) => (req.user && asksWho(db) ? (knows?.on() && !b.team ? { team: null, own: teamAsked(b).own } : askPlace(db, req.user.id, teamAsked(b))) : null);
  app.post('/ask', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    if (!ask) return res.status(503).json({ error: 'Ask is not available' });
    // The Ask box goes to the main agent, or for a member who may not use it to an agent they may use
    // (ask.js askAgent); a member allowed none can't use it. What it files is theirs.
    if (req.user && !(teamsOn(db) && asksWho(db)) && !mayUseAgent(db, req.user, mainAgent(db).id) && !readyAgents(db, req.user).length) return res.status(403).json({ error: `You can't use ${mainAgent(db).name}: an admin can allow it on the People page.` });
    try {
      const ids = ownUploads(req, Array.isArray(req.body.files) ? req.body.files.filter((x) => typeof x === 'string').slice(0, 20) : []);
      // The page chooses the id, so words sent again (the answer was lost, or a reload cut it off) are one ask.
      const id = typeof req.body.id === 'string' && /^[\w-]{16,64}$/.test(req.body.id) ? req.body.id : null;
      if (id && ask.get(id) && db.prepare('SELECT user_id FROM asks WHERE id = ?').get(id).user_id !== (req.user?.id ?? null)) return res.status(409).json({ error: 'Send that again.' });
      const waits = later?.waiting(id, req.user?.id ?? null);
      if (waits) return res.json({ later: waits });
      const got = await (ask.begin || ask.start)(req.body.text, { files: ids, id, userId: req.user?.id ?? null, ...teamAsked(req.body) });
      // With Who gets what on, the words as they were kept, so the page doesn't go on showing what was left out.
      res.json({ id: got, ...ask.get(got), ...(knows?.on() ? { text: db.prepare('SELECT text FROM asks WHERE id = ?').get(got)?.text } : {}) });
    } catch (e) {
      // Nobody there to check it: held for its writer, and sent when the agent is back.
      if (e.away && later) {
        try {
          const id = typeof req.body.id === 'string' && /^[\w-]{16,64}$/.test(req.body.id) ? req.body.id : undefined;
          return res.json({ later: later.add({ text: req.body.text, files: waitingFiles(req), userId: req.user?.id ?? null, place: laterPlace(req, req.body), waits: true, id }) });
        } catch (x) { log.error(`holding an ask: ${x.message}`); }
      }
      res.status(e.status || 400).json({ error: e.message });
    }
  });

  // Cancel an ask that is still going. Answers with its outcome: cancelled, or the task it had
  // already filed before the stop landed.
  // A member's asks are theirs alone.
  const askNotMine = (id) => member() && db.prepare('SELECT user_id FROM asks WHERE id = ?').get(String(id))?.user_id !== viewerId();
  app.post('/ask/:id/cancel', async (req, res) => {
    if (askNotMine(req.params.id)) return res.status(404).json({ error: 'not found' });
    const a = await ask?.cancel(req.params.id);
    if (!a) return res.status(404).json({ error: 'not found' });
    res.json(a);
  });

  app.get('/ask/:id', (req, res) => {
    if (askNotMine(req.params.id)) return res.status(404).json({ error: 'not found' });
    const a = ask?.get(req.params.id);
    if (!a) return res.status(404).json({ error: 'not found' });
    res.json(a);
  });

  // The Asks page: every question asked in the Ask box with its answer (or the task it became),
  // newest first, searchable. /asks/<id> is the one conversation holding that ask.
  const asksPage = (req, res, id = null) => {
    const q = id ? '' : String(req.query.q || '').trim().slice(0, 200);
    const before = id ? null : Number(req.query.before) || null;
    const found = ask ? ask.history({ userId: viewerId(), member: member(), q, before, id }) : { threads: [], more: null };
    if (id && !found.threads.length) return missing(res, 'That ask is not here.');
    page(res, { title: id ? 'Ask' : q ? `Asks: ${q}` : 'Asks', page: 'wide', active: 'asks', wide: v.asksPage({ q, ...found, one: !!id, before }) });
  };
  app.get('/asks', (req, res) => asksPage(req, res));
  app.get('/asks/:id', (req, res) => asksPage(req, res, String(req.params.id)));

  // Send later: a message held until a time the owner picked (UK), then sent as if typed
  // then. kind 'ask' (the Ask box) or 'message' (a task's box, ref). GET lists the Ask box's ones.
  app.get('/later', (req, res) => res.json({ items: later ? later.asks(Date.now(), holder()) : [] }));
  app.post('/later', express.json(), (req, res) => {
    if (!later) return res.status(503).json({ error: 'Send later is not available' });
    try {
      const b = req.body || {};
      if (b.kind === 'message' && !canSee(db, req.user, getTask(db, b.ref))) return res.status(404).json({ error: `No task ${b.ref}.` });
      const item = later.add({ kind: b.kind === 'message' ? 'message' : 'ask', ref: b.ref || null, text: b.text, files: (Array.isArray(b.files) ? b.files : []).filter((f) => typeof f?.id === 'string' && ownUploads(req, [f.id]).length), at: b.at, userId: req.user?.id ?? null, place: b.kind !== 'message' ? laterPlace(req, b) : null });
      const t = item.ref ? getTask(db, item.ref) : null;
      res.json({ item, ...(t ? { later: v.laterHtml(later.forTask(t.id, holder())) } : {}) });
    } catch (e) {
      res.status([400, 404, 409].includes(e.status) ? e.status : 400).json({ error: e.message });
    }
  });
  // A held message: edit (words and/or time), cancel, now (send it now), seen (its outcome read).
  app.post('/later/:id/:act', express.json(), async (req, res, next) => {
    const { id, act } = req.params;
    if (!later || !['edit', 'cancel', 'now', 'seen'].includes(act)) return next();
    // Its writer's alone: it goes as their words.
    if (req.user && later.get(id) && later.writer(id) !== req.user.id) return res.status(404).json({ error: 'Not found.' });
    try {
      const item = act === 'edit' ? later.edit(id, { text: req.body?.text, at: req.body?.at }) : act === 'cancel' ? later.cancel(id) : act === 'now' ? await later.sendNow(id) : later.seen(id);
      const t = item.ref ? getTask(db, item.ref) : null;
      res.json({ item, ...(t ? { later: v.laterHtml(later.forTask(t.id, holder())) } : {}) });
    } catch (e) {
      const code = [400, 404, 409].includes(e.status) ? e.status : 500;
      if (code === 500) log.error(`later ${act} ${id}: ${e.message}`);
      res.status(code).json({ error: e.message, sent: !!e.sent });
    }
  });

  // A routine: the routine at a glance with its runs, each a task of its own, and its
  // chat. On a computer the chat sits beside the column (like the Overview's big picture chat);
  // on a phone the column shows and the chat opens from its row (/type/:id/chat).
  function routineView(id) {
    const type = typesWithLast('WHERE tt.id = ?', id)[0];
    if (!type) return null;
    const nowSec = Date.now() / 1000;
    const runs = routineRunTasks(db, type.id).map((r) => ({ ...r, thumbs: r.files_json ? runThumbs(r) : [] }));
    const skips = type.cron_job_id ? routineSkips(db, type.cron_job_id, nowSec - RUN_TASK_DAYS * 86400) : [];
    const week = type.cron_job_id ? routineOutcomes(db, type.cron_job_id, 7, nowSec, type.id) : null;
    const others = listTasks(db, { typeId: type.id, runs: false, limit: 200 }).sort(byListed);
    return { type, runs, skips, week, tasks: others, usage: routineUsage(db, type.id, '7d') };
  }
  async function routinePage(req, res, { chatOpen }) {
    const view = routineView(req.params.id);
    if (!view) return missing(res, 'No such routine.');
    // The chat needs a session in the assistant: while it can't be reached, the routine and its
    // runs still show and the chat says why it isn't there.
    let detail;
    try {
      const chat = await tasks.ensureRoutineChat(view.type);
      tasks.markSeen(chat.id);
      detail = v.chatSplit(v.taskDetail({ ...(await taskView(chat, [], { patience: OPEN_WAIT_MS })), top: v.routineChatTop({ type: view.type }), chat: true }));
    } catch (e) {
      errors?.record({ source: 'server', kind: 'hermes', message: `Routine chat not opened: ${e.message}`, stack: e.stack, where: 'routine page' });
      detail = v.chatSplit(`<div class="task pane-empty"><p>The chat for this routine can't open while ${v.esc(names.assistant)} is out of reach.</p><a class="btn secondary" href="">Try again</a></div>`);
    }
    page(res, { title: chatOpen ? `Chat: ${view.type.name}` : view.type.name, page: chatOpen ? 'task' : 'overview', active: 'routines', place: view.type.brand?.slug && !member() ? `ws:${view.type.brand.slug}` : '', own: true, list: v.routineColumn({ ...view, chat: chatOpen }), detail });
  }
  // A routine's address is /routines/<code>/<words>; the old /type/<id> ones redirect there.
  const typeLink = db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?');
  const typeOfCode = db.prepare('SELECT id FROM task_types WHERE link_code = ?');
  function routineIdOfCode(code) {
    return isLinkCode(code) ? typeOfCode.get(String(code).toLowerCase())?.id || null : null;
  }
  const queryOf = (req) => { const i = req.originalUrl.indexOf('?'); return i < 0 ? '' : req.originalUrl.slice(i); };
  function oldRoutine(req, res, chat) {
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
    let t = id ? typeLink.get(id) : null;
    if (!t) return missing(res, 'No such routine.');
    if (!t.link_code) { fillLinkCodes(db, 'task_types', 'id = ?', t.id); t = typeLink.get(t.id); }
    if (!t.link_code) return routinePage({ params: { id: t.id } }, res, { chatOpen: chat });
    res.redirect(302, routineHref(t, { chat }) + queryOf(req));
  }
  function codeRoutine(req, res, chat) {
    const id = routineIdOfCode(req.params.code);
    if (!id) return missing(res, 'No such routine.');
    const want = routineHref(typeLink.get(id), { chat });
    if (req.path !== want) return res.redirect(302, want + queryOf(req));
    return routinePage({ params: { id } }, res, { chatOpen: chat });
  }
  app.get('/type/:id', (req, res) => oldRoutine(req, res, false));
  app.get('/type/:id/chat', (req, res) => oldRoutine(req, res, true));
  app.get('/routines/:code', (req, res) => codeRoutine(req, res, false));
  app.get('/routines/:code/:words', (req, res) => codeRoutine(req, res, req.params.words === 'chat'));
  app.get('/routines/:code/:words/chat', (req, res) => codeRoutine(req, res, true));

  // A run's page: a routine's run (cron_runs), or any other run on record (runs: one-off runs,
  // chats, helpers not tied to a task), with what it used. Other agents keep their own steps:
  // their runs show when they ran and what they used.
  // draw: its steps drawn too (not needed to find one of them).
  async function runView(sid, { draw = true } = {}) {
    const cronRun = db.prepare('SELECT * FROM cron_runs WHERE session_id = ?').get(sid);
    let rec = db.prepare('SELECT * FROM runs WHERE session_id = ?').get(sid);
    // A run that started in the last minute is not in the runs sync yet (src/runs.js): Hermes has it.
    if (!cronRun && !rec && /^[\w.-]{6,128}$/.test(sid)) {
      const s = await adapter.session?.(sid).catch(() => null);
      if (s && (s.id === sid || s.session_id === sid || s.started_at)) rec = { session_id: sid, agent: selfAgent.id, source: s.source || null, title: s.title || '', started_at: s.started_at || 0, ended_at: s.ended_at ?? null, last_active: s.last_active || s.started_at || 0 };
    }
    if (!cronRun && !rec) return null;
    const run = { ...(cronRun || { session_id: sid, started_at: rec.started_at || 0, ended_at: rec.ended_at, last_active: rec.last_active, title: rec.title, checked: 0 }) };
    const agent = rec?.agent || selfAgent.id;
    run.agent_name = agentName(agent);
    const type = (cronRun && typesWithLast('WHERE tt.cron_job_id = ?', cronRun.cron_job_id)[0]) || { id: null, name: rec?.title || 'Untitled run' };
    let back = null;
    if (!type.id && rec?.owner_key) {
      const owner = rec.owner_kind === 'task' ? getTaskById(db, rec.owner_id) : null;
      back = owner ? { href: `/t/${owner.ref}`, title: owner.title } : rec.owner_key === 'ask' ? { href: '/runs/ask', title: 'Ask box' } : { href: runGroupHref(rec.owner_key), title: groupTitle(String(rec.owner_key).replace(/^none:/, '')) };
    }
    let items = [];
    let labelling = false;
    let error = null;
    let retry = false;
    if (isSelfAgent(agent)) {
      try {
        const context = cronRun ? `Scheduled job "${type.name}"${type.job_name && type.job_name !== type.name ? ` (${type.job_name})` : ''}` : `Run "${type.name}"`;
        const msgs = await adapter.messages(run.session_id);
        // Hermes records no end for a one-off (hermes -z) run. It is one turn, so it has ended once its
        // last message is a reply with no tool call pending: until then it is still going.
        if (run.ended_at == null && rec?.source === 'oneshot') {
          const last = msgs[msgs.length - 1];
          if (last?.role === 'assistant' && !last.tool_calls?.length && String(last.content || '').trim()) {
            const t = typeof last.timestamp === 'number' ? last.timestamp : Date.parse(last.timestamp) / 1000;
            run.ended_at = Number.isFinite(t) ? (t > 1e12 ? t / 1000 : t) : run.last_active || run.started_at;
          }
        }
        ({ items, labelling } = await steps(run.session_id, msgs, { cron: true }, context, true));
      } catch (e) {
        ({ error, retry } = stepsFailure(e, 'Run', { where: 'run view' }));
      }
    } else error = `${run.agent_name} keeps the steps of its own runs; this shows when it ran and what it used.`;
    const view = { type, run, items, labelling, error, retry, resolve: resolver(null), usage: runTree(db, sid), back };
    if (draw) view.thread = await v.runThread(view);
    return view;
  }

  // A group of runs tied to no task or routine (or the Ask box), from Runs and limits.
  // Readable run addresses: a run is /runs/<code>/<words>, a group of runs
  // /runs/ask or /runs/<agent>-<group words>. The old /run/<session id> and
  // /runs/none%3A<agent>%3A<group> links redirect there.
  const withRunHrefs = (rows) => rows.map((r) => ({ ...r, href: runPathFor(db, r.session_id) }));
  app.get('/runs/:key', (req, res) => {
    const part = String(req.params.key);
    const sid = !part.includes('-') ? sidOfRunCode(db, part) : null;
    if (sid) return res.redirect(302, runPathFor(db, sid) + queryOf(req));
    const key = runGroupKey(part);
    if (!key) return missing(res, 'No such run.');
    if (runGroupHref(key) !== req.path) return res.redirect(302, runGroupHref(key) + queryOf(req));
    const runs = withRunHrefs(groupRuns(db, key));
    if (key !== 'ask' && !runs.length) return missing(res, 'No such run.');
    const title = key === 'ask' ? 'Ask box' : groupTitle(key.replace(/^none:/, ''));
    page(res, { title, page: 'wide', active: 'inbox', wide: v.runGroupPage({ title, runs }) });
  });
  app.get('/runs/:code/:words', async (req, res) => {
    const sid = sidOfRunCode(db, req.params.code);
    const view = sid ? await runView(sid) : null;
    if (!view) return missing(res, 'No such run.');
    const want = runPathFor(db, sid);
    if (req.path !== want) return res.redirect(302, want + queryOf(req));
    page(res, { title: view.type.name, page: 'run', active: view.type.id ? 'routines' : 'inbox', wide: v.runPage(view) });
  });
  app.get('/run/:sid', async (req, res) => {
    const view = await runView(req.params.sid);
    if (!view) return missing(res, 'No such run.');
    if (ensureRunCode(db, req.params.sid)) return res.redirect(302, runPathFor(db, req.params.sid) + queryOf(req));
    page(res, { title: view.type.name, page: 'run', active: view.type.id ? 'routines' : 'inbox', wide: v.runPage(view) });
  });

  app.get('/run/:sid/partial', async (req, res) => {
    const view = await runView(req.params.sid);
    if (!view) return res.status(404).json({ error: 'not found' });
    res.json({ thread: view.thread, top: v.runTop(view), live: cronRunState(view.run) === 'running', labelling: view.labelling, error: view.error, retry: view.retry });
  });

  // Help & feedback: a report for the TechTeamUp project on GitHub, written up by the agent (src/help.js).
  const helpErr = (req, res, e) => {
    if (!e.status) {
      log.error(`help: ${e.stack || e.message}`);
      serverError(req, e);
      res.locals.errorRecorded = true;
    }
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' });
  };
  const helpOn = (res) => (help?.enabled ? true : (res.status(404).json({ error: 'not found' }), false));
  // What they sent and the answers (src/helpviews.js). Kept by no browser: it is theirs alone.
  const tabHere = () => !!feedback?.enabled && !member() && !viewer()?.runsSettings;
  app.get('/feedback', (req, res, next) => {
    if (!help?.enabled && !tabHere()) return next();
    const tasks = tabHere() ? feedback.sent(req.user?.id ?? null).filter((t) => canSee(db, req.user, getTask(db, t.ref))) : [];
    page(res.set('Cache-Control', 'no-store'), { title: 'Your feedback', page: 'wide', active: 'feedback', wide: feedbackPage({ reports: help?.enabled ? help.mine(req.user?.id ?? null) : [], tasks, tab: tabHere(), help: !!help?.enabled }) });
  });
  app.get('/feedback/:id', (req, res, next) => {
    const id = Number(req.params.id);
    const who = req.user?.id ?? null;
    const t = help?.enabled && Number.isSafeInteger(id) ? help.ticket(id, who) : null;
    if (!t) return help?.enabled ? missing(res, "That feedback isn't here.") : next();
    help.read(id, who); // before the page is drawn, so its dot is gone
    page(res.set('Cache-Control', 'no-store'), { title: 'Your feedback', page: 'wide', active: 'feedback', wide: ticketPage(t) });
  });
  app.get('/api/help/:id', (req, res) => {
    if (!helpOn(res)) return;
    const r = help.one(Number(req.params.id), req.user?.id ?? null);
    return r ? res.set('Cache-Control', 'no-store').json(r) : res.status(404).json({ error: 'not found' });
  });
  // The picture on one of your own reports, as it was sent.
  app.get('/api/help/:id/picture', (req, res) => {
    if (!helpOn(res)) return;
    const jpeg = help.picture(Number(req.params.id), req.user?.id ?? null);
    return jpeg ? res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('jpeg').send(jpeg) : res.status(404).json({ error: 'not found' });
  });
  // Only a private report can carry a picture, so only there is a big body read.
  app.post('/api/help', express.json({ limit: help?.private ? '6mb' : '64kb' }), async (req, res) => {
    if (!helpOn(res)) return;
    try {
      const who = { userId: req.user?.id ?? null, userAgent: req.get('user-agent') || '' };
      const b = req.body || {};
      res.status(201).json(help.private && b.picture ? await help.submitWith(b.picture, b, who) : help.submit(b, who));
    } catch (e) {
      helpErr(req, res, e);
    }
  });
  app.post('/api/help/:id/reply', express.json({ limit: '64kb' }), (req, res) => {
    if (!helpOn(res)) return;
    try {
      res.status(201).json(help.reply(Number(req.params.id), req.user?.id ?? null, req.body || {}));
    } catch (e) {
      helpErr(req, res, e);
    }
  });
  app.post('/api/help/:id/retry', (req, res) => {
    if (!helpOn(res)) return;
    try {
      res.json(help.retry(Number(req.params.id), req.user?.id ?? null));
    } catch (e) {
      helpErr(req, res, e);
    }
  });
  // The Feedback tab on every page: what the owner sends becomes a task about this app (src/appfeedback.js).
  app.post('/api/feedback', express.json({ limit: '5mb' }), async (req, res) => {
    if (!feedback?.enabled) return res.status(404).json({ error: 'not found' });
    try {
      res.status(201).json(await feedback.submit(req.body || {}, { userAgent: req.get('user-agent') || '', userId: req.user?.id ?? null }));
    } catch (e) {
      if (!e.status) log.error(`feedback: ${e.stack || e.message}`);
      res.status(e.status || 500).json({ error: e.status ? e.message : "Couldn't send it. Try again." });
    }
  });

  // Errors from the owner's browser: script errors, failed requests, lost live updates.
  const BROWSER_KINDS = new Set(['js', 'promise', 'fetch', 'sse', 'console', 'keyboard']);
  // Error reports from browsers: at most 60 records per person (or address) in 10 minutes, each
  // tagged with who sent it, so a member's text reaches the agent's error review marked as theirs.
  const errorQuota = new Map(); // who -> { n, since }
  app.post('/api/errors', express.json({ limit: '64kb' }), (req, res) => {
    if (!errors) return res.status(204).end();
    const who = req.user ? `u${req.user.id}` : `ip${req.ip}`;
    const q = errorQuota.get(who);
    const fresh = !q || Date.now() - q.since > 10 * 60_000;
    const used = fresh ? { n: 0, since: Date.now() } : q;
    if (used.n >= 60) return res.status(429).end();
    const list = (Array.isArray(req.body) ? req.body : [req.body]).slice(0, Math.min(20, 60 - used.n));
    used.n += list.length;
    errorQuota.set(who, used);
    if (errorQuota.size > 10_000) errorQuota.delete(errorQuota.keys().next().value);
    const reporter = req.user ? { id: req.user.id, role: isAdmin(req.user) ? 'admin' : 'member' } : { id: null, role: 'admin' };
    for (const e of list) {
      if (!e || typeof e !== 'object' || !e.message) continue;
      const route = typeof e.route === 'string' ? e.route : '';
      errors.record({
        source: 'browser',
        kind: BROWSER_KINDS.has(e.kind) ? e.kind : 'js',
        message: String(e.message),
        stack: typeof e.stack === 'string' ? e.stack : null,
        where: typeof e.where === 'string' ? e.where : route.replace(/\/t\/[^/?#]+/, '/t/:ref').replace(/\/run\/[^/?#]+/, '/run/:sid').replace(/^\/(runs|routines|errors)\/[2-9a-hjkmnp-tv-z]{6}(\/[^/?#]+)?/, '/$1/:code').replace(/\?.*$/, ''),
        route,
        ref: typeof e.ref === 'string' ? e.ref : (route.match(/^\/t\/([^/?#]+)/) || [])[1] || null,
        action: typeof e.action === 'string' ? e.action : null,
        build: typeof e.build === 'string' ? e.build : undefined,
        detail: { ...(e.detail && typeof e.detail === 'object' ? e.detail : {}), ua: String(req.headers['user-agent'] || '').slice(0, 300), reporter },
      });
    }
    res.status(204).end();
  });

  // The errors, grouped: open ones first. A group's page has its stack and newest occurrences.
  // My settings: every signed-in person's own name, alerts,
  // Telegram, quiet hours and how closely they follow watched tasks. No login (tests, a scratch copy):
  // the account owner's.
  const meId = () => viewer()?.id ?? null;
  const settingsHtml = (opts = {}) => {
    const me = viewer() ? person(db, viewer().id) : null;
    const prefs = opts.prefs || readPrefs(db, meId());
    const mine = (s) => (s.user_id ?? accountOwnerId(db)) === (meId() ?? accountOwnerId(db));
    // A phone the push relay hasn't taken yet gets no alerts, so it is never listed as on.
    const phones = relay?.on ? nativeDevices(db).filter(mine) : [];
    const devices = [...db.prepare('SELECT device, user_id FROM push_subs').all().filter(mine), ...phones.filter((d) => d.push_key)];
    return v.settingsPage({ whatsapp: !!whatsapp?.on, unreached: phones.filter((d) => !d.push_key), me, prefs, quietNow: isQuiet(prefs.quiet), telegramOn: !!connections.config('telegram'), emailOn: !!connections.config('email'), kinds: ALERT_KINDS, whens: TELEGRAM_WHEN, follows: FOLLOW, devices, admin: !viewer() || isAdmin(viewer()), stepOpen: !!viewer() && second.unfinished(viewer().id), ...opts });
  };
  const settingsFrom = (b = {}) => ({
    quiet: { on: b.on === '1', days: [].concat(b.days ?? []).map(Number), start: String(b.start || ''), end: String(b.end || ''), summary: b.summary === '1' },
    alerts: Object.fromEntries(Object.keys(ALERT_KINDS).map((k) => [k, b[`alert_${k}`] === '1'])),
    telegram: { chat: String(b.tg_chat ?? ''), when: String(b.tg_when || '') },
    email: { when: String(b.email_when || '') },
    follow: String(b.follow || ''),
    // A page opened before this was on it leaves it as it is.
    ...(b.undo_here === '1' ? { undo: b.undo === '1' } : {}),
  });
  const saveMySettings = (b) => {
    const input = settingsFrom(b);
    db.transaction(() => {
      // The whole page (my=1); an older form or script sends quiet hours only.
      if (b.my === '1') savePrefs(db, meId(), input);
      else saveQuiet(db, input.quiet, meId());
      if (viewer() && b.name != null && String(b.name).trim()) savePerson(db, viewer().id, { name: b.name });
    })();
    notifier?.quietTick().catch((e) => log.error(`quiet hours summary: ${e.message}`));
  };
  app.get('/settings', (req, res) => {
    page(res, { title: 'My settings', page: 'wide', active: 'settings', wide: settingsHtml({ saved: req.query.saved === '1', tested: String(req.query.tested || '').slice(0, 200) }) });
  });
  app.post('/settings', express.urlencoded({ extended: false }), (req, res) => {
    try {
      saveMySettings(req.body || {});
      res.redirect(303, '/settings?saved=1');
    } catch (e) {
      const typed = settingsFrom(req.body || {});
      const prefs = { ...readPrefs(db, meId()), ...typed, telegram: { ...typed.telegram, when: TELEGRAM_WHEN[typed.telegram.when] ? typed.telegram.when : 'backup' }, email: { when: TELEGRAM_WHEN[typed.email.when] ? typed.email.when : 'backup' }, follow: FOLLOW[typed.follow] ? typed.follow : 'status' };
      res.status(e.status || 400);
      page(res, { title: 'My settings', page: 'wide', active: 'settings', wide: settingsHtml({ prefs, error: e.message }) });
    }
  });
  // Saves what is on the page, then sends a test alert through exactly what real alerts use.
  app.post('/settings/test-alert', express.urlencoded({ extended: false }), async (req, res) => {
    try {
      saveMySettings(req.body || {});
      const r = notifier ? await notifier.testAlert(meId()) : { push: 0, tried: 0, telegram: null };
      const missed = Math.max(0, (r.tried || 0) - r.push);
      const bits = [r.push ? `sent to ${r.push} device${r.push > 1 ? 's' : ''}` : missed ? '' : 'no device has app notifications on', missed ? `did not reach ${missed} device${missed > 1 ? 's' : ''} (the server's log says why)` : '', r.telegram === true ? 'and to Telegram' : r.telegram === false ? 'Telegram did not take it (check your chat ID and that you messaged the bot)' : '', r.email === true ? 'and by email' : r.email === false ? 'the email did not go (an admin can test Email in Admin settings, Connections)' : ''].filter(Boolean);
      res.redirect(303, `/settings?tested=${encodeURIComponent(`Saved. Test alert ${bits.join(', ')}.`)}`);
    } catch (e) {
      res.status(e.status || 400);
      page(res, { title: 'My settings', page: 'wide', active: 'settings', wide: settingsHtml({ error: e.message }) });
    }
  });


  app.get('/errors', (req, res) => {
    if (!errors) return missing(res, 'There is no page here.');
    page(res, { title: 'Errors', page: 'wide', active: 'errors', wide: v.errorsPage({ groups: errors.groups({ limit: 500 }), build: version }) });
  });
  // An error's address is /errors/<code>/<words of its message>; /errors/<id> redirects there.
  const errorOfCode = db.prepare('SELECT id FROM error_groups WHERE link_code = ?');
  const errorGroup = (part) => {
    if (!errors) return null;
    const p = String(part || '');
    const id = /^\d{1,5}$/.test(p) ? Number(p) : isLinkCode(p) ? errorOfCode.get(p.toLowerCase())?.id : null;
    let g = id ? errors.group(id) : null;
    if (g && !g.link_code) { fillLinkCodes(db, 'error_groups', 'id = ?', g.id); g = errors.group(g.id); }
    return g;
  };
  const errorPageFor = (req, res) => {
    const g = errorGroup(req.params.id);
    if (!g) return missing(res, 'No such error.');
    if (req.path !== errorHref(g)) return res.redirect(302, errorHref(g) + queryOf(req));
    page(res, { title: 'Error', page: 'wide', active: 'errors', wide: v.errorPage({ group: g, events: errors.events(g.id) }) });
  };
  app.get('/errors/:id', errorPageFor);
  app.get('/errors/:id/:words', errorPageFor);

  // Share to TechTeamUp. The page the share menu opens: the service worker normally takes
  // the share in, keeps it on the phone and opens GET /share?k=<its id> (src/share.js, public/sw.js).
  // POST is the same without the worker (a first open, or a worker mid-update): the files are saved
  // as uploads with no task, as the message box saves them, and the page opens with them. Nothing is
  // sent to a task from here; the page sends it the way the message box or the Ask box does.
  const sharePage = (res, data = null) => page(res, { title: 'Share', page: 'share', active: '', wide: v.sharePage(data) });
  app.get('/share', (req, res) => sharePage(res));
  app.post('/share', async (req, res) => {
    const tooBig = () => {
      res.set('Connection', 'close').status(413).type('text').send(`That is too large to share here (${Math.round(shareMaxBytes / 1024 / 1024)} MB at most).`);
      res.on('finish', () => req.destroy());
    };
    if (Number(req.headers['content-length'] || 0) > shareMaxBytes) return tooBig();
    // Counted as it is read, so a body with no (or a false) Content-Length is stopped at the limit
    // rather than held in memory whole.
    let read = 0;
    let over = false;
    const counted = new Transform({
      transform(chunk, enc, cb) {
        read += chunk.length;
        if (read > shareMaxBytes) {
          over = true;
          return cb(Object.assign(new Error('too large'), { status: 413 }));
        }
        cb(null, chunk);
      },
    });
    req.on('error', (e) => counted.destroy(e));
    req.pipe(counted);
    let form;
    try {
      form = await new Request('http://share.local/', { method: 'POST', headers: { 'content-type': String(req.headers['content-type'] || '') }, body: Readable.toWeb(counted), duplex: 'half' }).formData();
    } catch {
      if (over) {
        req.unpipe(counted);
        req.pause();
        return tooBig();
      }
      return res.status(400).type('text').send('That share could not be read. Share it again.');
    }
    const field = (k) => (typeof form.get(k) === 'string' ? form.get(k) : '');
    const kept = [];
    try {
      for (const f of form.getAll('files')) {
        if (typeof f === 'string' || !f.size || !files) continue;
        const row = await files.saveUpload({ name: f.name, mime: f.type, stream: Readable.fromWeb(f.stream()), taskId: null, by: req.user?.id ?? null, room: roomFor(req) });
        kept.push({ id: row.id, name: row.name, type: row.mime, size: row.size, kind: row.kind });
      }
    } catch (e) {
      for (const f of kept) files.discard(f.id);
      return res.status(e.status || 500).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
    const title = kept.some((f) => f.name === field('title').trim()) ? '' : field('title');
    sharePage(res, { id: crypto.randomUUID(), title, text: field('text'), url: field('url'), files: kept });
  });
  app.get('/share/tasks', (req, res) => res.set('Cache-Control', 'no-store').json(shareTasks(db, String(req.query.q || '').slice(0, 100))));

  // As-you-type search for the box over every page and the Find page.
  // --- People ---------------------------------------------------------------------------
  // Owner, worker and watchers on a task. Its owner or an admin changes who owns and works it and
  // who watches; anyone who can see it may watch it themselves (watch=1 / watch=0).
  // Who sees a task is its lead's to change: private to them, or shared with its team.
  app.post('/t/:ref/private', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const t = getTask(db, req.params.ref);
    if (!t || !req.user || !teamsOn(db)) return refuse(req, res, 'Not available here.', 404);
    if (ownerIdOf(db, t) !== req.user.id) return refuse(req, res, 'Only the person leading a task changes who sees it.');
    setPrivate(db, t.id, String(req.body?.on) === '1', req.user.id);
    tasks.broadcast?.('task');
    if (wantsJsonOf(req)) return res.json({ ok: true });
    res.redirect(303, `/t/${t.ref}`);
  });
  // A company owner opening someone's private task: the reason is kept, and its lead is told.
  app.post('/t/:ref/open', express.urlencoded({ extended: false }), (req, res) => {
    if (!req.lockedTask) return refuse(req, res, "This task can't be opened.");
    try {
      const why = openPrivate(db, req.user.id, req.lockedTask.id, req.body?.reason);
      notifier?.privateOpened?.(getTaskById(db, req.lockedTask.id), { by: req.user.id, why })?.catch?.((e) => log.error(`private task opened: ${e.message}`));
      res.redirect(303, `/t/${req.lockedTask.ref}`);
    } catch (e) {
      res.status(e.status || 400).type('html').send(v.layout({ nav: nav(), title: 'Private task', page: 'wide', wide: lockedPage(db, req.lockedTask, { error: e.message }) }));
    }
  });
  app.post('/t/:ref/people', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return missing(res, `No task ${req.params.ref}.`);
    const b = req.body || {};
    try {
      const self = b.watch != null && b.watch !== '' && b.owner == null && b.worker == null && b.add_watchers == null && b.remove_watchers == null;
      if (self) {
        if (!req.user) throw new Error('Sign in first.');
        tasks.assign(task.ref, String(b.watch) === '0' ? { remove_watchers: String(req.user.id) } : { add_watchers: String(req.user.id) }, { by: req.user });
      } else {
        if (!ownsOrAdmin(req, task)) return refuse(req, res, 'Only its owner or an admin changes who owns, works or watches a task.');
        // A member hands work only to an agent they may use (checked in tasks.assign on the resolved worker).
        tasks.assign(task.ref, { owner: b.owner || null, worker: b.worker || null, add_watchers: b.add_watchers || null, remove_watchers: b.remove_watchers || null }, { by: req.user || null });
      }
      // Not its goal: the workspace that goal belongs to may not be one this person sees.
      if (wantsJsonOf(req)) return res.json({ ...tasks.publicTask(getTask(db, task.ref)), goal: undefined });
      res.redirect(303, `/t/${task.ref}`);
    } catch (e) {
      if (e.status === 403) return refuse(req, res, e.message);
      if (wantsJsonOf(req)) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // The person working a task moves it on: a question for its owner, ready for review, or working.
  app.post('/t/:ref/status', express.urlencoded({ extended: false }), express.json(), (req, res) => {
    const task = getTask(db, req.params.ref);
    if (!task) return missing(res, `No task ${req.params.ref}.`);
    const w = workerOf(db, task);
    if (req.user && !isAdmin(req.user) && !(w.type === 'person' && w.id === req.user.id)) return refuse(req, res, 'Only the person working it moves it on.');
    try {
      const r = tasks.personStatus(task.ref, String(req.body?.status || ''), req.body?.text, req.user || null);
      if (wantsJsonOf(req)) return res.json(r);
      res.redirect(303, `/t/${task.ref}`);
    } catch (e) {
      if (wantsJsonOf(req)) return res.status(400).json({ error: e.message });
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
    }
  });

  // People and access (admins): who can sign in, what each person sees, which agents they may use,
  // and who each workspace's new tasks go to.
  const peoplePage = (res, { error = '', step = false, added = null, sent = null } = {}) => {
    const brands = db.prepare('SELECT b.id, b.key, b.name, b.assign_to, b.default_owner_id, b.default_worker FROM brands b JOIN tags t ON t.brand_id = b.id ORDER BY b.sort, b.name').all();
    const processes = db.prepare('SELECT id, name, function FROM processes WHERE parent_id IS NULL ORDER BY function, pos, name').all();
    page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('people', v.peoplePage({ markOf, teams: viewer() && teamsOn(db) ? (p) => personTeams(db, p, viewer()) : null, people: listPeople(db), agents: agentsShown(), brands, processes, areas: processAreas(db), assign: ASSIGN, me: viewer(), error, step, added, mailOn: !!mailer?.on, sent })) });
  };
  const newTasksPage = (res, { error = '' } = {}) => {
    const brands = db.prepare('SELECT b.id, b.key, b.name, b.assign_to, b.default_owner_id, b.default_worker FROM brands b JOIN tags t ON t.brand_id = b.id ORDER BY b.sort, b.name').all();
    page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('new-tasks', v.newTasksPage({ markOf, people: listPeople(db), agents: listAgents(db), brands, assign: ASSIGN }), { error }) });
  };
  // What each card saved whole was drawn from, so an old page never saves over a newer change (samecard.js).
  const markOf = (kind, id) => markField(db, kind, id);
  const adminOnly = (req, res) => (req.user && !isAdmin(req.user) ? refuse(req, res, 'Only an admin can open this.') : null);
  app.get('/people', (req, res) => adminOnly(req, res) || res.redirect(302, '/admin/people'));
  // Admin settings: one place with tabs. People keeps its old address as a redirect.
  app.get('/admin', (req, res) => adminOnly(req, res) || res.redirect(302, '/admin/people'));
  app.get('/admin/people', (req, res) => adminOnly(req, res) || peoplePage(res, { sent: Number(req.query.sent) || null }));
  // Teams: who sees what (teams.js holds the rule, teamsviews.js the screens).
  const teamsScreen = (req, res, o = {}, msg = {}) => page(res, { title: 'Teams', page: 'wide', active: 'admin', wide: v.adminShell('teams', teamsPage(db, { me: req.user, skillFiles, ...o }), msg) });
  app.get('/admin/teams', (req, res) => {
    if (adminOnly(req, res)) return;
    const q = req.query;
    teamsScreen(req, res, { as: Number(q.as) || null, sel: q.team === 'new' ? 'new' : Number(q.team) || null, view: ['people', 'changes'].includes(q.view) ? q.view : '' }, { ok: q.saved ? 'Saved.' : q.removed ? 'Removed.' : '' });
  });
  const teamForm = (req, res, fn, draft = null) => {
    if (adminOnly(req, res)) return;
    if (!req.user) return refuse(req, res, 'Sign in first.');
    try {
      const to = db.transaction(() => fn(req.body || {}))();
      tasks.changed?.();
      tasks.broadcast?.('tags');
      res.redirect(303, to);
    } catch (e) {
      res.status(e.status || 400);
      teamsScreen(req, res, draft ? draft(req.body || {}, e) : {}, { error: e.message });
    }
  };
  const teamForms = express.urlencoded({ extended: false });
  app.post('/admin/teams/sharing', teamForms, (req, res) => teamForm(req, res, () => {
    setSharing(db, true, req.user.id);
    return '/admin/teams?saved=1';
  }));
  app.post('/admin/teams/start', teamForms, (req, res) => teamForm(req, res, (b) => {
    if (teamsOn(db)) return '/admin/teams';
    startTeams(db, b.skip ? 'none' : String(b.start || ''), (name) => {
      const t = findTag(db, name);
      return ensureTag(db, t && t.kind !== 'brand' ? `${name} team` : name, 'brand').brand_id;
    }, req.user.id);
    return '/admin/teams';
  }));
  // A skill with files, checked by someone in its team before it is saved (skillfiles.js).
  const skillPage = (req, res, d, error = '', status = 200) => page(res.status(status).set('Cache-Control', 'no-store'), { title: 'Check a skill', page: 'wide', active: 'inbox', wide: skillCheckPage({ d, files: skillFiles.shown(d), seal: skillFiles.seal(d), task: getTaskById(db, d.task_id), who: d.ended_by ? someone(d.ended_by) : '', assistant: names.assistant, error }) });
  const skillDraft = (req) => {
    const d = skillFiles?.draft(req.params.id);
    return skillFiles?.mayCheck(req.user, d) ? d : null;
  };
  app.get('/skill-check/:id', (req, res) => {
    const d = skillDraft(req);
    return d ? skillPage(req, res, d) : refuse(req, res, 'Not found.', 404);
  });
  app.get('/skill-check/:id/file/:file', (req, res) => {
    const d = skillDraft(req);
    const f = d && skillFiles.shown(d).find((x) => x.id === req.params.file && x.ok);
    if (!f) return refuse(req, res, 'Not found.', 404);
    res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' }).attachment(f.name).type('application/octet-stream').send(skillFiles.read(f));
  });
  app.post('/skill-check/:id', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const d = skillDraft(req);
    if (!d) return refuse(req, res, 'Not found.', 404);
    if (!['yes', 'no'].includes(req.body?.answer)) return skillPage(req, res, d, 'Choose one of the buttons.', 400);
    try {
      skillFiles.answer(req.user, d.id, req.body.answer === 'yes', String(req.body.seal || ''));
    } catch (e) {
      if (!e.status) throw e;
      return skillPage(req, res, skillFiles.draft(d.id), e.message, e.status);
    }
    const t = getTaskById(db, d.task_id);
    if (t) freeTask(t.id);
    Promise.resolve(tasks.note(t.ref, `${someone(req.user.id)} ${req.body.answer === 'yes' ? `checked the skill "${d.name}" and its files, and saved it.` : `looked at the skill "${d.name}" and said not to save it. Don't offer it again unless they ask.`}`, { source: 'Skills', act: true })).catch((e) => log.error(`skill note: ${e.message}`));
    res.redirect(303, `/t/${t.ref}`);
  });
  app.post('/admin/teams/skills/:id/remove', teamForms, (req, res) => teamForm(req, res, () => {
    const was = removeSkill(db, Number(req.params.id), req.user.id);
    skillFiles?.removed(was.brand_id, was.name);
    return `/admin/teams?team=${was.brand_id}&removed=1#team`;
  }));
  app.post('/admin/teams/:id/remove', teamForms, (req, res) => teamForm(req, res, () => {
    removeTeam(db, Number(req.params.id), req.user.id);
    return '/admin/teams?removed=1';
  }, () => ({ sel: Number(req.params.id) })));
  // The form as it was sent, drawn again beside an error, so a corrected name can't bring back other choices.
  const teamDraft = (b) => ({
    name: String(b.name || ''),
    ...(b.entry ? { entry: String(b.entry) } : {}),
    ...(b.new_tasks ? { new_tasks: String(b.new_tasks) } : {}),
    ...(b.owner_view ? { owner_view: String(b.owner_view) } : {}),
    ...(b.own_agent != null ? { own_agent: Number(b.own_agent) || 0 } : {}),
    ...(b.agent != null ? { agent: String(b.agent) } : {}),
    ...(b.assign_to ? { assign_to: String(b.assign_to), default_worker: String(b.default_worker || ''), default_owner: String(b.default_owner || '') } : {}),
    parent_id: Number(b.parent_id) || null,
    share_up: b.share_up ? 1 : 0,
    share_down: b.share_down ? 1 : 0,
    people: list(b.people).map(Number).filter(Boolean),
    share_to: list(b.share_to).map(Number).filter(Boolean),
  });
  app.post('/admin/teams/:id', teamForms, (req, res) => teamForm(req, res, (b) => {
    mustBeOwner(db, req.user.id);
    if (!teamsOn(db)) throw new Error('Switch on workspace access first.');
    const name = cleanTagName(b.name);
    if (!name) throw new Error('Give the workspace a name.');
    const fresh = req.params.id === 'new';
    let id = Number(req.params.id);
    const picked = chosenAssistant(db, b.agent);
    // All of it or none: a refused part must not leave the rest saved (its own assistant switched on, say, with
    // nobody to be it, stops the workspace's work).
    askFirst(db, () => {
      if (fresh) {
        if (findTag(db, name)) throw new Error(`There is already something called ${name}. Choose another name.`);
        id = ensureTag(db, name, 'brand').brand_id;
      } else {
        const old = teamRow(db, id);
        if (!old) throw Object.assign(new Error('That workspace has gone.'), { status: 404 });
        sameCard(db, 'workspace', id, b.was, old.name);
        if (name !== old.name) tagSet(db, { name: old.name, rename_to: name });
      }
      saveTeam(db, id, { parent_id: b.parent_id || null, entry: b.entry, new_tasks: b.new_tasks, owner_view: b.owner_view, own_agent: picked ? giveAssistant(db, id, picked) : b.own_agent, share_up: b.share_up ? 1 : 0, share_down: b.share_down ? 1 : 0 }, req.user.id);
      setPeople(db, id, list(b.people), req.user.id);
      setShares(db, id, list(b.share_to), req.user.id);
      // The assistant just chosen is who does its work: the list below it still names the one before.
      const worker = !picked ? b.default_worker || '' : !isMainAgent(picked) ? `agent:${picked.id}` : String(b.default_worker || '').replace(/^agent:.*/, '');
      if (!fresh) saveWorkspaceRule(db, id, { assign_to: b.assign_to, default_owner: b.default_owner || '', default_worker: worker });
    }, { chosen: () => (picked ? id : null) });
    return `/admin/teams?team=${id}&saved=1#team`;
  }, (b, e) => ({ sel: req.params.id === 'new' ? 'new' : Number(req.params.id), ...(e?.moved ? {} : { draft: { ...teamDraft(b), asks: e?.asksAssistant ? 'now' : b.agent != null } }) })));
  // A workspace an assistant made: who sees it, and which assistant works on it (whosees.js).
  const whoScreen = (req, res, o = {}) => page(res, { title: 'Who should see it', page: 'wide', active: 'inbox', wide: whoPage(db, Number(req.params.id), o) });
  const whoOwner = (req, res) => {
    if (!req.user || !teamsOn(db) || !companyOwner(db, req.user.id)) refuse(req, res, 'Only a company owner can open this.');
    else if (!teamRow(db, Number(req.params.id))) refuse(req, res, 'That workspace has gone.', 404);
    else return true;
    return false;
  };
  app.get('/workspaces/:id/who', (req, res) => {
    if (!whoOwner(req, res)) return;
    // Answered already, by them or another owner: its settings hold what was chosen.
    if (!needsAsking(db).some((w) => w.id === Number(req.params.id))) return res.redirect(303, `/admin/teams?team=${Number(req.params.id)}#team`);
    whoScreen(req, res);
  });
  app.post('/workspaces/:id/who', teamForms, (req, res) => {
    if (!whoOwner(req, res)) return;
    try {
      answerWho(db, Number(req.params.id), req.body || {}, req.user.id);
      tasks.changed?.();
      tasks.broadcast?.('tags');
      res.redirect(303, `/admin/teams?team=${Number(req.params.id)}&saved=1#team`);
    } catch (e) {
      whoScreen(req, res.status(e.status || 400), { error: e.message, draft: req.body || {} });
    }
  });
  app.get('/admin/new-tasks', (req, res) => adminOnly(req, res) || (teamsOn(db) ? res.redirect(302, '/admin/teams') : newTasksPage(res)));
  // How well task estimates have matched what happened (estimates.js report).
  app.get('/admin/estimates', (req, res) => adminOnly(req, res) || page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('estimates', v.estimatesPage(tasks.estimates.report({ days: [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30 }))) }));
  const generalPage = (res, { error = '', ok = '' } = {}) => page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('general', v.generalPage({ clock: appClock, zones: zoneList(), memberGb: getMeta(db, 'upload_cap_member_gb') ?? String(DEFAULT_MEMBER_UPLOAD_GB), workspaces: db.prepare('SELECT id, name, is_default FROM brands WHERE archived_at IS NULL ORDER BY sort, id').all() }), { error, ok }) });
  app.get('/admin/general', (req, res) => adminOnly(req, res) || generalPage(res, { ok: req.query.saved ? 'Saved.' : '' }));
  // Upload space per member, in GB (0 = no cap); admins have none.
  app.post('/admin/general/uploads', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    const gb = Number(String(req.body?.member_gb ?? '').trim());
    if (!Number.isFinite(gb) || gb < 0 || gb > 100000) {
      res.status(400);
      return generalPage(res, { error: 'Give the upload space as a number of GB (0 for no limit).' });
    }
    setMeta(db, 'upload_cap_member_gb', String(gb));
    res.redirect(303, '/admin/general?saved=1');
  });
  // Where work goes that nobody has put in a workspace (db.js defaultBrand).
  app.post('/admin/general/default-workspace', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      setDefaultBrand(db, req.body?.workspace || null);
      res.redirect(303, '/admin/general?saved=1');
    } catch (e) {
      res.status(e.status || 400);
      generalPage(res, { error: e.message });
    }
  });
  app.post('/admin/general', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      saveClock(db, req.body || {});
      res.redirect(303, '/admin/general?saved=1');
    } catch (e) {
      res.status(e.status || 400);
      generalPage(res, { error: e.message });
    }
  });
  // The install's own logo and colours (branding.js).
  const lookPage = (res, { error = '', ok = '' } = {}) => page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('look', brandPage(appBrand()), { error, ok }) });
  app.get('/admin/look', (req, res) => adminOnly(req, res) || lookPage(res, { ok: req.query.saved ? 'Saved.' : '' }));
  app.post('/admin/look/colours', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      saveColours(db, req.body?.reset ? {} : req.body || {});
      res.redirect(303, '/admin/look?saved=1');
    } catch (e) {
      res.status(e.status || 400);
      lookPage(res, { error: e.message });
    }
  });
  const logoBody = express.raw({ type: () => true, limit: LOGO_MAX });
  app.put('/admin/look/logo', (req, res) => {
    if (adminOnly(req, res)) return;
    logoBody(req, res, async (tooBig) => {
      try {
        if (tooBig) throw Object.assign(new Error(tooBig.status === 413 ? 'That file is over 5 MB. Use a smaller one.' : "The logo didn't arrive whole. Try again."), { status: tooBig.status || 400 });
        await saveLogo(db, await loadSharp(), req.body);
        res.json({ ok: true });
      } catch (e) {
        if (!e.status) log.error(`logo not saved: ${e.message}`);
        res.status(e.status || 500).json({ error: e.status ? e.message : "The logo didn't save. Try again." });
      }
    });
  });
  app.post('/admin/look/logo/remove', (req, res) => {
    if (adminOnly(req, res)) return;
    removeLogo(db);
    res.redirect(303, '/admin/look?saved=1');
  });
  // Where approvals are used, whoever makes, promotes or re-passwords a login could make themselves an
  // approver, so it takes the second sign-in step on this device: a password alone never gets there.
  const confirmed = (req) => {
    if (!auth || !(second.inUse() || gate.systems().some((s) => !s.builtIn))) return;
    if (!second.passed(req.user?.id, auth.session(req)?.token_hash)) throw Object.assign(new Error('Confirm it’s you first with the code from your authenticator app, then do this again.'), { status: 401, step: true });
  };
  app.post('/people', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const b = req.body || {};
      if (b.role === 'admin') confirmed(req);
      // With Email connected and no password given, the new person sets their own from an emailed link.
      const invite = !!mailer?.on && !String(b.password || '');
      const id = await addPerson(db, { email: b.email, name: b.name, role: b.role === 'admin' ? 'admin' : 'member', password: b.password, invite });
      if (invite && !(await sendLinkTo(id, 'invite'))) throw Object.assign(new Error('Added, but the invite email did not go: test Email in Admin settings, Connections, then use Email a link on their row.'), { added: id });
      if (!invite) second.passwordFromOthers(id);
      // A new member uses no agent until an admin ticks one: using an agent reaches the account
      // through it (with their access only, but still an admin's choice). Admins use every agent.
      savePerson(db, id, { agents: [].concat(b.agent ?? []).map(Number).filter(Number.isInteger) });
      res.redirect(303, `/admin/people#p${id}`);
    } catch (e) {
      res.status(e.status || 400);
      peoplePage(res, { error: e.message, step: e.step });
    }
  });
  const list = (x) => [].concat(x ?? []).map(String).filter(Boolean);
  // With teams on, whoever runs the settings can't change an owner's login: it would be a way to become one.
  const ownersOnlyFor = (req, id) => {
    if (teamsOn(db) && companyOwner(db, id)) mustBeOwner(db, req.user?.id);
  };
  app.post('/people/:id', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const b = req.body || {};
      const id = Number(req.params.id);
      if (person(db, id)) sameCard(db, 'person', id, b.was, `${person(db, id).label}’s card`);
      if ((b.role === 'admin' && person(db, id)?.role !== 'admin') || (b.standing === 'owner' && !companyOwner(db, id))) confirmed(req);
      if (teamsOn(db)) {
        ownersOnlyFor(req, id);
        askFirst(db, () => {
          savePerson(db, id, { name: b.name, role: b.role });
          if (!b.teams_shown || !companyOwner(db, req.user?.id)) return;
          setStanding(db, id, String(b.standing || '') || null, req.user.id);
          setAgentOff(db, id, !b.may_use_agent && String(b.standing || '') !== 'owner', req.user.id);
          keepProcessAccess(db, id, list(b.also), req.user.id);
          const want = list(b.team).map(Number);
          for (const t of allTeams(db)) {
            const inn = peopleIn(db, t.brand_id);
            if (want.includes(t.brand_id) !== inn.includes(id)) setPeople(db, t.brand_id, want.includes(t.brand_id) ? [...inn, id] : inn.filter((u) => u !== id), req.user.id);
          }
        }, { instead: (place, main) => `Only company owners see ${place} so far, with ${main} doing the work there. Untick ${place} and save, then add ${b.name || 'them'} in Admin settings, Workspaces, where you choose which assistant works there.` });
        tasks.changed?.();
      } else savePerson(db, id, { name: b.name, role: b.role, access: { workspace: list(b.workspace), process: list(b.process), function: list(b.function) }, agents: list(b.agent).map(Number) });
      res.redirect(303, `/admin/people#p${Number(req.params.id)}`);
    } catch (e) {
      res.status(e.status || 400);
      peoplePage(res, { error: e.message, step: e.step });
    }
  });
  app.post('/people/:id/password', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      // Knowing someone's password is reading as them, so with teams on it is an owner's to set, and recorded.
      if (teamsOn(db) && Number(req.params.id) !== req.user?.id) mustBeOwner(db, req.user?.id);
      if (Number(req.params.id) !== req.user?.id) confirmed(req);
      await setPassword(db, Number(req.params.id), req.body?.password);
      if (Number(req.params.id) !== req.user?.id) second.passwordFromOthers(Number(req.params.id));
      if (Number(req.params.id) !== req.user?.id) recordPerson(db, Number(req.params.id), 'was given a new password', req.user?.id);
      res.redirect(303, `/admin/people#p${Number(req.params.id)}`);
    } catch (e) {
      res.status(e.status || 400);
      peoplePage(res, { error: e.message, step: e.step });
    }
  });
  // An admin emails a person a link to set a new password (Email connected).
  app.post('/people/:id/reset-link', async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      if (!mailer?.on) throw new Error('Connect Email in Admin settings, Connections, to email links.');
      if (!(await sendLinkTo(Number(req.params.id), 'reset'))) throw new Error('The email did not go: test Email in Admin settings, Connections.');
      res.redirect(303, `/admin/people?sent=${Number(req.params.id)}#p${Number(req.params.id)}`);
    } catch (e) {
      res.status(400);
      peoplePage(res, { error: e.message });
    }
  });
  app.post('/people/:id/remove', (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      if (Number(req.params.id) === req.user?.id) throw new Error('You cannot remove yourself.');
      ownersOnlyFor(req, Number(req.params.id));
      recordPerson(db, Number(req.params.id), 'was removed, and the tasks they led passed to the account owner', req.user?.id);
      forgetPerson(db, relay, Number(req.params.id)); // their phone app's alerts stop too
      removePerson(db, Number(req.params.id));
      whatsapp?.tidy().catch((e) => log.error(`whatsapp: ${e.message}`));
      browserGoes(Number(req.params.id));
      tasks.changed?.();
      res.redirect(303, '/admin/people');
    } catch (e) {
      res.status(400);
      peoplePage(res, { error: e.message });
    }
  });
  app.post('/people/workspaces/:id', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const b = req.body || {};
      sameCard(db, 'newTasks', req.params.id, b.was, `who ${workspaceRule(db, Number(req.params.id))?.name || 'this workspace'}’s new tasks go to`);
      saveWorkspaceRule(db, Number(req.params.id), { assign_to: b.assign_to, default_owner: b.default_owner || '', default_worker: b.default_worker || '' });
      res.redirect(303, `/admin/new-tasks#w${Number(req.params.id)}`);
    } catch (e) {
      res.status(400);
      newTasksPage(res, { error: e.message });
    }
  });

  // Agents: each agent, how it is connected (address and key, kept encrypted, tested live),
  // and which members may use it.
  const agentConns = () => {
    const out = {};
    for (const a of listAgents(db)) {
      const key = agentKey(a.key);
      try {
        out[a.id] = connections.view(key);
      } catch {
        // no connection settings for this agent's adapter
      }
    }
    return out;
  };
  // typed: rules someone wrote on a card that had changed, kept to copy.
  const agentsPage = (res, { error = '', ok = '', fresh = null, typed = '' } = {}) => page(res.set('Cache-Control', 'no-store'), { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('agents', (typed ? `<section class="set-card"><h2 class="sec-h">What you typed</h2>${v.copyBox(typed, 'Your rules')}</section>` : '') + v.agentsPage({ markOf, workspaces: db.prepare('SELECT id, name FROM brands ORDER BY sort, id').all(), agents: agentsShown(), people: listPeople(db), conns: agentConns(), join: joinText(), keys: agentKeys ? { urgent: !!urgentKey() } : null, fresh, canAdd: !!agentsHub, kinds: kindsOffered(), selfJoin: kindsOffered().map((k) => k.id).filter(joinsItself) }), { error, ok }) });
  // An added agent's own join instruction, with its own key (shown the one time it is issued).
  const agentJoin = (key, kind) => joinInstruction({ baseUrl: names.baseUrl, token: key, joinHelp: joinHelpOf(kind) });
  // Add an agent: its name (and kind, when the app has adapters for more than one). It gets its own
  // key at once; its address and key are connected on its card below.
  app.post('/admin/agents/new', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    if (!agentsHub || !sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      // Its kind: one the app has an adapter for, else the main agent's.
      const asked = String(req.body?.kind || '').trim().toLowerCase();
      const kind = kindsOffered().some((k) => k.id === asked) ? asked : setup?.kind || mainAgent(db)?.kind || '';
      const a = addAgent(db, { name: req.body?.name, kind });
      agentsHub.define(a);
      const key = issueAgentKey(db, a.id);
      log.log?.(`agent ${a.id} added: ${a.name} (${kind || 'main kind'})`);
      res.set('Cache-Control', 'no-store');
      agentsPage(res, { ok: joinsItself(kind) ? `${a.name} is added. Connect it below: TechTeamUp gives it its tools itself, so there is nothing to send it.` : `${a.name} is added. Connect it below, then send it its instruction in your usual chat with it: the key in it is shown only this once.`, fresh: { kind: 'agent', id: a.id, join: joinsItself(kind) ? '' : agentJoin(key, kind) } });
    } catch (e) {
      agentsPage(res.status(e.status || 400), { error: e.message });
    }
  });
  // A new key for an added agent: the old one stops working at once.
  app.post('/admin/agents/:id/key', (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const a = agentById(db, req.params.id);
    if (!a) return missing(res, 'No such agent.');
    if (isMainAgent(a)) return res.redirect(307, '/admin/agents/key');
    const key = issueAgentKey(db, a.id);
    agentsHub?.keyIssued?.(a, key);
    log.log?.(`agent ${a.id}: a new key was issued in Admin settings; the old one no longer works`);
    res.set('Cache-Control', 'no-store');
    agentsPage(res, { ok: joinsItself(a.kind) ? `A new key for ${a.name} is issued and given to it; the old one no longer works.` : `A new key for ${a.name} is issued and the old one no longer works. Send it the instruction below now, in your usual chat with it.`, fresh: { kind: 'agent', id: a.id, join: joinsItself(a.kind) ? '' : agentJoin(key, a.kind) } });
  });
  // Pause: no new turns start on it (its tasks wait, a turn going now finishes); Carry on undoes it.
  app.post('/admin/agents/:id/pause', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const on = String(req.body?.on ?? '1') !== '0';
      const a = pauseAgent(db, req.params.id, on);
      if (!on) tasks.slots?.pump();
      tasks.broadcast?.('task');
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(on ? `${a.name} is paused: its tasks wait until you carry it on.` : `${a.name} carries on with its tasks.`)}#agent-${a.id}`);
    } catch (e) {
      agentsPage(res.status(e.status || 400), { error: e.message });
    }
  });
  // Remove an added agent: its open tasks go to the main agent first, each with its conversation.
  app.post('/admin/agents/:id/remove', async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      const a = agentById(db, req.params.id);
      if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
      if (isMainAgent(a)) throw Object.assign(new Error('The main agent cannot be removed: connect a different one in its place instead.'), { status: 400 });
      const main = mainAgent(db);
      let moved = 0;
      const wait = new Set();
      // Its own all-work chat (ACHAT-<id>, made when a page first lists its Call) is not work to
      // hand over: a chat has no worker to change, and trying refused every removal.
      for (const t of tasksWorkedBy(db, a.id).filter((x) => x.status !== 'done' && x.status !== 'chat')) {
        // A workspace it was the own assistant of keeps its work from the main one: its tasks wait for the next.
        if (teamsOn(db) && walledFrom(db, t.brand_id, main)) {
          wait.add(teamRow(db, t.brand_id).name);
          continue;
        }
        tasks.assign(t.ref, { worker: `agent:${main.id}` }, { by: req.user || null });
        moved++;
      }
      // Give a handover a moment to read the conversation before the agent's connection goes.
      await new Promise((r) => setTimeout(r, 1500));
      removeAgent(db, a.id);
      agentsHub?.detach(a);
      log.log?.(`agent ${a.id} removed: ${a.name}${moved ? ` (${moved} open tasks handed to ${main.name})` : ''}`);
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(`${a.name} is removed.${moved ? ` Its ${moved} open ${moved === 1 ? 'task went' : 'tasks went'} to ${main.name}, with ${moved === 1 ? 'its conversation' : 'their conversations'}.` : ''}${wait.size ? ` The open tasks in ${[...wait].join(', ')} wait until you choose its next assistant in Admin settings, Workspaces.` : ''}`)}`);
    } catch (e) {
      agentsPage(res.status(e.status || 400), { error: e.message });
    }
  });
  app.post('/admin/agents/main/kind', express.urlencoded({ extended: false }), (req, res) => switchKind(req, res, '/admin/agents'));
  app.get('/admin/agents', (req, res) => adminOnly(req, res) || agentsPage(res, { ok: String(req.query.ok || '').slice(0, 300), error: String(req.query.error || '').slice(0, 300) }));
  const someone = (id) => person(db, id)?.label || 'Someone';
  // Asked: the task says it needs a person, and whoever may approve it is told on their devices.
  // The assistant asked for its browser to be signed in: the people who may do it are told.
  // With a browser each, the sign-in is for whoever this work is for, in theirs.
  signIns.whose = (task, url, agent, whose = null) => {
    if (!personBrowsers || agent !== 'main') return agent;
    const r = personBrowsers.signsIn(db.prepare('SELECT session_id FROM tasks WHERE id = ?').get(task.id)?.session_id, url ? siteAddress(url).href : '', whose);
    if (!r.ok) throw new Error(r.why.replace('so no browser was opened', 'so nobody was asked'));
    return r.browser;
  };
  const maySignIn = (a) => listPeople(db).filter((p) => p.role !== 'system' && maySign(a, p));
  // by: whoever asked. If they can do it nobody else hears of it, and if not the alert names them.
  signIns.asked = (task, a, by = null) => {
    const what = `Sign in to ${a.name}`;
    const lead = task.owner_id ?? accountOwnerId(db);
    const asker = person(db, by ?? lead);
    const theirs = personOfKey(a.agent);
    const may = theirs != null ? listPeople(db).filter((p) => p.id === theirs) : maySignIn(a);
    const can = may.map((p) => p.id);
    const mine = can.includes(lead);
    tasks.update(task.ref, { status: 'needs_you', needs: mine ? what : `${orWords(may.map((p) => p.label))} needs to sign in to ${a.name}`.slice(0, 290), context: '', system: true });
    // Whose task it is hears of it with the task. The others only when it needs one of them.
    const self = can.includes(asker?.id);
    const told = !mine && notifier?.tell?.({ ...task, title: self ? what : `${asker?.label || 'Someone'} needs you to sign in to ${a.name}`, url: `/assistant-browser?ask=${a.id}` }, a.why, self ? [asker.id] : can);
    if (told) told.catch?.((e) => log.error(`sign-in alert: ${e.message}`));
  };
  // What waits in a person's browser is asked for only in that person's work, and goes with their login.
  gate.refuses = (task, a, agent) => {
    const no = out.refuses(task, a);
    if (no) return no;
    if (!personBrowsers || agent !== 'main' || a.system !== 'Browser') return null;
    return personBrowsers.mayAsk(db.prepare('SELECT session_id FROM tasks WHERE id = ?').get(task.id)?.session_id, a.details?.id) ? null : 'That isn’t waiting in the browser this work uses. Read web_held again and ask for what it lists. Nothing was asked.';
  };
  gate.asked = (task, r) => {
    const what = `${r.label}${amountOf(r) ? ` · ${amountOf(r)}` : ''}`;
    tasks.update(task.ref, { status: 'needs_you', needs: `Check and approve: ${what}`.slice(0, 290), context: `Open "Check and approve" on this task to see exactly what would be done. Nothing happens until someone who can approve it taps yes there. A yes typed or said anywhere else doesn't count.`, system: true });
    const can = gate.mayApprove(r.id, listPeople(db).filter((p) => p.role !== 'system')).map((p) => p.id);
    const told = notifier?.tell?.({ ...task, title: 'Waiting for your yes' }, what, can.filter((id) => id !== (task.owner_id ?? accountOwnerId(db))));
    told?.catch?.((e) => log.error(`approval alert: ${e.message}`));
  };
  // An agent's own browser, on a server that has one: its web gate holds what a page would send. One each, so
  // no agent sees another's pages or sign-ins, and each asks only for what its own is holding.
  const browsers = new Map();
  // Signed in from settings, with no task asking: on the list too, or nobody would know it is open to this browser.
  browsers.signed = (k, url, by) => sites.add(k, { url, by, person: true }).then((c) => c.fresh && siteLine(c, 'site connected', by), (e) => log.error(`connected site: ${e.message}`));
  for (const g of [].concat(browserGate || [])) {
    const agent = g.agent || 'main';
    const callFor = (to) => async (method, path, body, ms = 40_000) => {
      const r = await fetch(g.url + path, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${g.key}`, 'content-type': 'application/json', ...(to ? { 'x-ttu-browser': to } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(r.status === 422 && j.error ? `${j.error}.` : path === '/forget-site' && r.status === 409 ? 'Someone is using the browser, so nothing was changed. Try again when they’ve finished.' : path === '/forget-site' ? 'It may still be signed in. Press Disconnect again in a minute.' : 'The browser didn’t answer. Try again in a minute.'), { status: 400 });
      return j;
    };
    const call = callFor(null);
    if (g.people) {
      // Somebody's own: named by them alone, and there from the first time they need it.
      browsers.own = (k) => {
        const id = personOfKey(k);
        return id != null && person(db, id) ? { call: async (...a) => (await personBrowsers.ready(k, systems?.makeBrowser, systems?.dropBrowser), callFor(k)(...a)), name: () => null, person: id } : null;
      };
      browsers.sitesOf = (k) => sites.on(k).map((r) => r.name);
      browsers.companyOn = () => sites.on('main').map((r) => r.name);
      browsers.companyWho = companyWho;
      browsers.setCompany = (ids) => setCompanyPeople(db, ids);
    }
    browsers.set(agent, { call, name: () => (agent === 'main' ? mainAgent(db)?.name : listAgents(db).find((a) => a.key === agent)?.name) || null });
    gate.builtIn({ name: agent === 'main' ? 'Browser' : `Browser ${agent}`, as: 'Browser', agent, baseUrl: g.url, headers: { authorization: `Bearer ${g.key}` }, actions: { send: { kind: 'web', label: 'Send this on a website', method: 'POST', path: '/send', fields: { site: 'text', sends: 'text', address: 'text', id: 'text' } } } });
  }
  for (const g of out.gates) gate.builtIn({ name: g.agent === 'main' ? OUT : `${OUT} ${g.agent}`, as: OUT, agent: g.agent, baseUrl: g.url, headers: { authorization: `Bearer ${g.key}` }, actions: OUT_ACTIONS });
  sites = createSites({
    db,
    call: (k) => {
      const b = browsers.get(k) || browsers.own?.(k);
      if (!b) throw Object.assign(new Error('There is no browser here.'), { status: 404 });
      return b.call;
    },
  });
  gatedRoutes(app, {
    browsers,
    signIns,
    othersOn, ownersFirst, staffMaySign, takesGuests: (k, url) => sites.takesGuests(k, url),
    signedInStill: (hash) => !!db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(String(hash), Date.now()),
    notKept: (task, a, who, by) => {
      freeTask(task.id);
      Promise.resolve(tasks.note(task.ref, `${who} finished in ${a.name}, but there was no sign-in there to keep. Say so in a line. If they still want it, call connection_request again, or an owner can sign in to it.`, { source: 'Browser sign-in', act: true, by })).catch((e) => log.error(`sign-in note: ${e.message}`));
    },
    staffSignIn: { on: () => sites.staffSignIn(), set: (yes) => sites.setStaffSignIn(yes), applies: () => teamsOn(db) },
    signsItself: (k) => sites.signsItself(k),
    signedIn: async (task, a, who, by) => {
      await sites.add(a.agent, { url: a.url, name: a.name, by, person: true }).then((c) => c.fresh && siteLine(c, 'site connected', by), (e) => log.error(`connected site: ${e.message}`));
      if (!task) return;
      freeTask(task.id);
      Promise.resolve(tasks.note(task.ref, `${who} finished signing your browser in to ${a.name} (${a.url}). Open it, make one small real look-up and tell them it works with what you saw, then carry on with what they wanted, setting up there yourself whatever it needs. If you aren't signed in, say so plainly and don't ask again straight away.`, { source: 'Browser sign-in', act: true, by })).catch((e) => log.error(`sign-in note: ${e.message}`));
      tasks.hub?.emit('any', { type: 'task', ref: task.ref });
    },
    gate, second, auth, sameSite: (req) => sameSite(req),
    heldYes, waitsForUndo, yesSaid, userOf: (id) => person(db, id), heldLine: v.heldLine,
    // Reading it is an owner's too: the record holds the details of requests on tasks others can't open.
    adminOnly: (req, res) => adminOnly(req, res) || (gateOwner(req.user) ? null : refuse(req, res, 'Only a company owner can open this.')),
    layout: ({ title, wide }, res) => v.layout({ nav: nav(res.req), title, page: 'wide', wide }),
    adminShell: (body, msg) => v.adminShell('approvals', body, msg),
    people: () => listPeople(db).filter((p) => p.email).map((p) => ({ id: p.id, name: p.label || p.name || p.email, owner: gateOwner(p) })),
    taskOf: (id) => getTaskById(db, id),
    canSee: (u, task) => canSee(db, u, task),
    nameOf: someone,
    loginOf: (r) => (personBrowsers && r.kind === 'web' ? (personOfHeld(r.details?.id) != null ? `${someone(personOfHeld(r.details.id))}’s own` : 'The company’s') : null),
    mayRead: (user, r) => !knows?.on() || gateOwner(user) || r.answeredBy === user.id,
    assistant: (task) => (task && workerOf(db, task).type === 'agent' ? workerOf(db, task).name : names.assistant),
    when: (ms) => localeString(ms, 'en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    tell: (task, r, who) => {
      if (task && r.status === 'done' && r.action === 'connect' && r.system.startsWith(OUT)) out.connected(task, r, r.system.split(' ')[1] || 'main');
      else if (r.status === 'failed') out.undone(r.id, r.answeredBy);
      if (!task) return;
      freeTask(task.id);
      const care = r.status === 'unknown' ? 'It may have gone through, so never ask for it again until a person has checked the system.' : r.status === 'done' ? 'It is done, so never ask for it again.' : 'It was not done.';
      // What a site answered can hold things not everyone reading the task may have: a yes to send wasn't a yes to that.
      const agent = workerOf(db, task).agent || mainAgent(db);
      const answer = knows?.on() && r.outcome
        ? knows.cut(agent, task.session_id, { tool: 'terminal', text: r.outcome, command: true }).then((c) => (c.ok ? (c.whole ? r.outcome : c.text) : null)).catch(() => null).then((x) => x ?? 'What it answered isn’t shown here, as not everyone reading this may have it.')
        : Promise.resolve(r.outcome || '');
      answer.then((said) => tasks.note(task.ref, `${who} answered request ${r.id} (${r.label}). Result: ${r.status}. ${said} ${care}`.trim(), { source: 'Approvals', act: true })).catch((e) => log.error(`approval note: ${e.message}`));
      tasks.hub?.emit('any', { type: 'task', ref: task.ref });
    },
  });
  // Keys for the agent (keyasks.js). The agent asks for one on a task; a person who can see the task
  // types it on its own page, and it goes straight to the agent's settings. The value is never kept,
  // logged or shown, and never reaches the task's conversation: the task only gets a note naming the key.
  const keyAskFor = (req) => {
    const k = keyAsks.get(req.params.id);
    const t = k?.task_id ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(k.task_id) : null;
    const task = t ? getTask(db, t.ref) : null;
    if (!k) return { k: null, task: null };
    // Someone who can't see its task (or, with no task, anyone but an admin) is told there is no such page.
    if (task ? !canSee(db, req.user || viewer(), task) : req.user && !isAdmin(req.user)) return { k: null, task: null };
    return { k, task };
  };
  // The agent a key asked for goes to: the one that asked, and no other.
  const keyOwner = (k) => (k?.agent && k.agent !== 'main' ? listAgents(db).find((a) => a.key === k.agent)?.name : mainAgent(db)?.name) || names.assistant;
  // A key for an AI account is a company owner's to give, as on AI accounts and Agent keys. Any other key a task asked
  // for can come from whoever can see that task.
  const notTheirs = (req, k) => !!req.user && teamsOn(db) && AI_KEYS.includes(k.name) && !gateOwner(req.user);
  const keyPage = (res, { k = null, ...opts }, status = 200) => keyShown(res, { ...opts, k: k && { ...k, steps: JSON.parse(k.steps || '[]') } }, status);
  const keyShown = (res, opts, status) => res.status(status).set('Cache-Control', 'no-store').type('html').send(v.layout({ nav: nav(), title: 'Give your agent a key', page: 'wide', wide: v.keyAskPage({ configured: keyAsks.configured(opts.k?.agent || 'main'), agentName: keyOwner(opts.k), ...opts }) }));
  app.get('/keys/:id', (req, res) => {
    const { k, task } = keyAskFor(req);
    if (!k) return refuse(req, res, 'No such key request.', 404);
    keyPage(res, { k, task, ownerOnly: notTheirs(req, k) });
  });
  app.post('/keys/:id', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    const { k, task } = keyAskFor(req);
    if (!k) return refuse(req, res, 'No such key request.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const value = typeof req.body?.value === 'string' ? req.body.value : '';
    if (req.body) req.body.value = undefined;
    try {
      if (notTheirs(req, k)) throw Object.assign(new Error('Only a company owner can give a key for an AI account. Nothing was saved.'), { status: 403 });
      await keyAsks.give(k.id, value, { by: req.user?.id ?? null });
      if (task) tasks.note(task.ref, `${k.name} (${k.label}) was added to ${keyOwner(k)}'s settings by ${req.user ? person(db, req.user.id)?.label || 'a person' : names.owner} through the secure key page. The value was not shown to anyone and is not stored in TechTeamUp; ${keyOwner(k)} restarts to load it, so carry on with the work that needed it.`, { source: 'Key for the agent' });
      tasks.hub?.emit('any', { type: 'task', ref: task?.ref });
      if (req.accepts(['html', 'json']) === 'json') return res.json({ ok: true, html: `<section class="cc done"><header><h2>Saved</h2></header><p>${keyOwner(k)} has it and is carrying on.</p></section>` });
      keyPage(res, { k: keyAsks.get(k.id), task, done: true });
    } catch (e) {
      if (req.accepts(['html', 'json']) === 'json') return res.status(e.status || 400).json({ error: e.message });
      keyPage(res, { k: keyAsks.get(k.id), task, error: e.message, ownerOnly: notTheirs(req, k) }, [403, 410].includes(e.status) ? e.status : 400);
    }
  });
  app.post('/keys/:id/cancel', express.urlencoded({ extended: false }), (req, res) => {
    const { k, task } = keyAskFor(req);
    if (!k) return refuse(req, res, 'No such key request.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    if (task && !ownsOrAdmin(req, task)) return refuse(req, res, "Only the task's owner or an admin can cancel this.");
    keyAsks.cancel(k.id);
    if (task) tasks.note(task.ref, `The request for ${k.name} (${k.label}) was cancelled on the task page: the key was not given. Don't ask for it in chat; ask again only if it is still needed.`, { source: 'Key for the agent' });
    res.redirect(303, task ? `/t/${task.ref}` : '/admin/keys');
  });
  // Admin settings > Agent keys: the names the agent has (never the values), add or replace one, remove one.
  // Several agents: ?agent=<its key> says whose keys, and the forms carry it.
  const keyAgents = () => listAgents(db).filter((a) => keyAsks.configured(isMainAgent(a) ? 'main' : a.key));
  const keysOf = (k) => (k && k !== 'main' ? keyAgents().find((a) => a.key === k) : null) || mainAgent(db);
  const keyWord = (a) => (isMainAgent(a) ? 'main' : a.key);
  // What memory runs on, asked only where the page or a removal needs it. One memory for every agent: the main one's command knows.
  const memoryNow = () => mainAccounts.memoryStatus?.().catch(() => null) ?? null;
  // With the keys memory can run on. A command that doesn't list them is asked for the main agent's accounts; when it
  // can't say, the key typed on Agent keys is taken to be the one, so that page warns rather than says nothing.
  const memoryKeys = async () => {
    const memory = await memoryNow();
    if (memory && !memory.keys) Object.assign(memory, { guess: true, keys: memory.state === 'anthropic' ? await mainAccounts.status().then(keysFrom, () => [{ agent: 'main', id: '' }]) : [] });
    return memory;
  };
  // The keys Agent keys gave this agent and can take back: names and when each was saved.
  const typedKeys = (key) => (keyAsks.configured(key) ? keyAsks.names(key) : []);
  const keysPage = async (res, msg = {}, status = 200, who = keysOf(null)) => {
    const memory = keyAsks.names(keyWord(who)).some((n) => n.name === 'ANTHROPIC_API_KEY') ? await memoryKeys() : null;
    page(res.status(status).set('Cache-Control', 'no-store'), { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('keys', v.agentKeysPage({ configured: keyAsks.configured(), memory, agent: { key: keyWord(who), name: who.name }, agents: keyAgents().map((a) => ({ key: keyWord(a), name: a.name })), keys: keyAsks.names(keyWord(who)).map((n) => ({ ...n, by: n.set_by ? person(db, n.set_by)?.label || '' : '' })), open: keyAsks.openAll(keyWord(who)).map((k) => ({ ...k, ref: k.task_id ? db.prepare('SELECT ref FROM tasks WHERE id = ?').get(k.task_id)?.ref || null : null })) }), msg) });
  };
  // What a removal did to memory, for the line at the top of the page.
  const memorySaid = (memory, agent, id) => {
    const m = memoryWithout(memory, agent, id);
    return m ? ` ${v.memoryAfter(m, { agent, nameOf: (k) => (k === 'main' ? mainAgent(db)?.name : aiAdded().find((x) => x.key === k)?.agent.name) || names.assistant })}` : '';
  };
  app.get('/admin/keys', (req, res) => adminOnly(req, res) || keysPage(res, { ok: String(req.query.ok || '').slice(0, 400) }, 200, keysOf(String(req.query.agent || ''))));
  app.post('/admin/keys', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const name = String(req.body?.name || '').trim();
    const who = keysOf(String(req.body?.agent || ''));
    if (String(req.body?.agent || 'main') !== keyWord(who)) return refuse(req, res, 'No such agent.', 404);
    const value = typeof req.body?.value === 'string' ? req.body.value : '';
    if (req.body) req.body.value = undefined;
    try {
      const sys = await systems?.notAKey?.(name);
      if (sys) throw Object.assign(new Error(`Ask the assistant to connect ${sys} instead. It’s then kept where the assistant never holds the login. This key wasn’t saved.`), { status: 400 });
      const closed = await keyAsks.set({ name, label: req.body?.label, value, by: req.user?.id ?? null, agent: keyWord(who) });
      for (const c of closed) {
        const ref = c.task_id ? db.prepare('SELECT ref FROM tasks WHERE id = ?').get(c.task_id)?.ref : null;
        if (ref) tasks.note(ref, `${name} was added to ${who.name}'s settings in Admin settings > Agent keys. The value was not shown to anyone and is not stored in TechTeamUp; ${who.name} restarts to load it, so carry on with the work that needed it.`, { source: 'Key for the agent' });
      }
      res.redirect(303, `/admin/keys?agent=${keyWord(who)}&ok=${encodeURIComponent(`${name} is saved in ${who.name}'s settings.`)}`);
    } catch (e) {
      keysPage(res, { error: e.message }, e.status || 400, who);
    }
  });
  app.post('/admin/keys/remove', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const name = String(req.body?.name || '').trim();
    const who = keysOf(String(req.body?.agent || ''));
    if (String(req.body?.agent || 'main') !== keyWord(who)) return refuse(req, res, 'No such agent.', 404);
    try {
      // Replaced since the page was opened: that button was for the key before it.
      const held = keyAsks.names(keyWord(who)).find((n) => n.name === name);
      if (held && String(req.body?.at || '') !== String(held.set_at)) throw Object.assign(new Error(`${name} has been replaced since this page was opened, so nothing was removed. This is how it stands now.`), { status: 409 });
      const memory = name === 'ANTHROPIC_API_KEY' ? await memoryKeys() : null;
      await keyAsks.remove(name, keyWord(who));
      res.redirect(303, `/admin/keys?agent=${keyWord(who)}&ok=${encodeURIComponent(`${name} is removed from ${who.name}'s settings.${memorySaid(memory, keyWord(who), '')}`)}`);
    } catch (e) {
      keysPage(res, { error: e.message }, e.status || 400, who);
    }
  });  // Admin settings > AI accounts (aiaccounts.js): the agent's own Claude and ChatGPT accounts. Sign-ins
  // run on the agent's server through AI_ACCOUNTS_COMMAND; a pasted code or an API key goes straight to
  // that command and is never kept, logged or shown.
  // Several agents: ?agent=<its key> says whose accounts; the page and every form on it carry it.
  app.use('/admin/ai-accounts', (req, res, next) => {
    const x = aiAdded().find((y) => y.key === String(req.query.agent || ''));
    if (req.query.agent && !x && req.query.agent !== 'main') return res.redirect(303, '/admin/ai-accounts');
    res.locals.ai = x ? { key: x.key, accounts: x.accounts, ready: x.ready } : { key: 'main', accounts: mainAccounts, ready: aiOf() };
    return withAgentName(x ? x.agent.name : mainAgent(db)?.name || names.assistant, next);
  });
  const aiTo = (res, q = '', hash = '') => {
    const key = res.locals.ai.key;
    const qs = [key === 'main' ? '' : `agent=${key}`, q].filter(Boolean).join('&');
    return `/admin/ai-accounts${qs ? `?${qs}` : ''}${hash}`;
  };
  const aiPage = async (res, msg = {}, signInId = '', status = 200) => {
    const { accounts: aiAccounts, ready, key } = res.locals.ai;
    let accounts = null;
    let error = '';
    let memory = null;
    if (aiAccounts.configured()) {
      // Memory is asked at the same time; a command without it answers nothing and the page shows nothing.
      const mem = memoryNow();
      try {
        accounts = await aiAccounts.status();
        // A connect (or a disconnect) shows here first: work waiting for an account starts at once.
        ready?.seen?.(accounts);
        if (aiPeople && key === 'main') for (const p of SIGN_IN_PROVIDERS) for (const a of accounts[p]) if (a.kind === 'sign_in') a.person = person(db, aiPeople.ownerOf(p, a.id))?.label || 'Somebody who has left';
      } catch (e) {
        error = e.message;
      }
      memory = (await mem) || null;
      // A command that doesn't list the keys memory can run on: the main agent's own.
      if (memory && !memory.keys) Object.assign(memory, { guess: true, keys: key === 'main' ? keysFrom(accounts) : [] });
    }
    const signIn = signInId ? aiAccounts.get(signInId) : null;
    page(res.status(status).set('Cache-Control', 'no-store'), { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('ai-accounts', v.aiAccountsPage({ configured: aiAccounts.configured(), accounts, error, signIn, memory, providers: AI_PROVIDERS, agent: key, each: !!aiPeople && key === 'main', typed: typedKeys(key), agents: [{ key: 'main', name: mainAgent(db)?.name }, ...aiAdded().map((x) => ({ key: x.key, name: x.agent.name }))] }), msg) });
  };
  // An action that failed says why. One cut off by the app's own stop is answered the same, but is no
  // fault to record.
  const aiFailed = (res, e, signInId = '') => {
    if (isStopped(e)) res.locals.errorRecorded = true;
    return aiPage(res, { error: e.message }, signInId, e.status || 400);
  };
  const aiDone = (s) => (s.state === 'done' ? { ok: `${s.name} is connected${s.label && !/-oauth-\d+$/.test(s.label) ? ` (${s.label})` : ''}. ${names.assistant} uses it from now on.${s.sameAccount ? ' This is the same account as one already connected, so the older sign-in stops working: disconnect it.' : ''}` } : s.state === 'failed' ? { error: s.why } : s.state === 'cancelled' ? { ok: 'The sign-in was cancelled.' } : {});
  app.get('/admin/ai-accounts', async (req, res) => {
    if (adminOnly(req, res)) return;
    const id = String(req.query.signin || '').slice(0, 64);
    const s = id ? res.locals.ai.accounts.get(id) : null;
    await aiPage(res, s ? aiDone(s) : { ok: String(req.query.ok || '').slice(0, 400), error: String(req.query.error || '').slice(0, 300) }, s ? id : '');
  });
  app.get('/admin/ai-accounts/signin/:id', (req, res) => {
    if (adminOnly(req, res)) return;
    const s = res.locals.ai.accounts.get(req.params.id);
    if (!s) return res.status(404).set('Cache-Control', 'no-store').json({ state: 'gone' });
    res.set('Cache-Control', 'no-store').json({ state: s.state });
  });
  app.post('/admin/ai-accounts/connect', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      const { accounts, key } = res.locals.ai;
      const s = aiPeople && key === 'main' ? await aiPeople.start(String(req.body?.provider || ''), req.user.id) : await accounts.start(String(req.body?.provider || ''));
      res.redirect(303, aiTo(res, `signin=${s.id}`));
    } catch (e) {
      await aiFailed(res, e);
    }
  });
  app.post('/admin/ai-accounts/signin/:id/code', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (req.body) req.body.code = undefined;
    try {
      const s = await res.locals.ai.accounts.code(req.params.id, code);
      res.redirect(303, aiTo(res, `signin=${s.id}`));
    } catch (e) {
      await aiFailed(res, e, e.status === 410 ? '' : req.params.id);
    }
  });
  app.post('/admin/ai-accounts/signin/:id/cancel', (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    res.locals.ai.accounts.cancel(req.params.id);
    res.redirect(303, aiTo(res, 'ok=The+sign-in+was+cancelled.'));
  });
  app.post('/admin/ai-accounts/key', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const provider = String(req.body?.provider || '');
    const value = typeof req.body?.value === 'string' ? req.body.value : '';
    if (req.body) req.body.value = undefined;
    try {
      await res.locals.ai.accounts.addKey(provider, value);
      res.redirect(303, aiTo(res, `ok=${encodeURIComponent(`The ${AI_PROVIDERS[provider].key} is saved in ${names.assistant}'s settings.`)}`));
    } catch (e) {
      await aiFailed(res, e);
    }
  });
  // Memory's own ChatGPT sign-in (aiaccounts.js, memory*): start, the address pasted back, cancel, disconnect.
  const memoryOk = (m) => (m.state === 'chatgpt' ? `Memory is connected to ChatGPT${m.account ? ` (${m.account})` : ''}. ${names.assistant} keeps everything it saved before.` : m.state === 'anthropic' ? 'Memory is disconnected from ChatGPT and uses your Anthropic API key.' : `Memory is disconnected. ${names.assistant} keeps what it has saved but can't recall it until memory is connected again.`);
  app.post('/admin/ai-accounts/memory/connect', async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      await res.locals.ai.accounts.memoryStart();
      res.redirect(303, aiTo(res, '', '#memory'));
    } catch (e) {
      await aiFailed(res, e);
    }
  });
  app.post('/admin/ai-accounts/memory/finish', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const address = typeof req.body?.address === 'string' ? req.body.address : '';
    if (req.body) req.body.address = undefined;
    try {
      const m = await res.locals.ai.accounts.memoryFinish(address);
      res.redirect(303, aiTo(res, `ok=${encodeURIComponent(memoryOk(m))}`, '#memory'));
    } catch (e) {
      await aiFailed(res, e);
    }
  });
  app.post('/admin/ai-accounts/memory/cancel', (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    res.locals.ai.accounts.memoryCancel();
    res.redirect(303, aiTo(res, 'ok=The+sign-in+was+cancelled.', '#memory'));
  });
  app.post('/admin/ai-accounts/memory/remove', async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      const m = await res.locals.ai.accounts.memoryRemove();
      res.redirect(303, aiTo(res, `ok=${encodeURIComponent(memoryOk(m))}`, '#memory'));
    } catch (e) {
      await aiFailed(res, e);
    }
  });
  app.post('/admin/ai-accounts/remove', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const { key, accounts } = res.locals.ai;
    const provider = String(req.body?.provider || '');
    const id = String(req.body?.id || '');
    try {
      const memory = provider === 'anthropic' ? await memoryNow() : null;
      const held = await accounts.status();
      if (memory && !memory.keys && key === 'main') Object.assign(memory, { guess: true, keys: keysFrom(held) });
      const row = (held[provider] || []).find((a) => a.id === id);
      // A key typed on Agent keys is kept by that page's own command, which would go on giving it to the agent and its
      // memory: it goes from there first.
      const typed = row?.fromSettings ? typedKeys(key).find((n) => n.name === row.label) : null;
      // Its id stays the same when it is replaced, so a page left open since then would take out the new one.
      if (typed && String(req.body?.at || '') !== String(typed.set_at)) throw Object.assign(new Error('That key has been replaced since this page was opened, so nothing was disconnected. This is how it stands now.'), { status: 409 });
      if (typed) await keyAsks.remove(typed.name, key);
      if (aiPeople && key === 'main') await aiPeople.remove(provider, id, { any: true });
      else await accounts.remove(provider, id);
      const said = memorySaid(memory, key, row ? memoryId(row) : id);
      res.redirect(303, aiTo(res, `ok=${encodeURIComponent(`Disconnected.${said}`)}`, said ? '#memory' : ''));
    } catch (e) {
      await aiFailed(res, e);
    }
  });

  // Issue a new key (the agent's, or the helper key for urgent requests): the old one stops working at
  // once. The page answers with the new key shown, the one time it is shown open, to send to the agent.
  const sameSite = (req) => (auth ? auth.sameOrigin(req) : true);
  app.post('/admin/agents/key', async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!agentKeys || !sameSite(req)) return refuse(req, res, 'Forbidden');
    await agentKeys.reissue('mcp');
    log.log?.('agent key: a new one was issued in Admin settings; the old one no longer works');
    res.set('Cache-Control', 'no-store');
    agentsPage(res, { ok: joinsItself(setupCfg.kind) ? 'A new key is issued and given to your agent; the old one no longer works.' : 'A new key is issued and the old one no longer works. Send your agent the instruction below now, in your usual chat with it, so it uses the new key.', fresh: { kind: 'mcp' } });
  });
  app.post('/admin/agents/urgent-key', async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!agentKeys || !sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      const key = await agentKeys.reissue('urgent');
      log.log?.('helper key: a new one was issued in Admin settings; the old one no longer works');
      res.set('Cache-Control', 'no-store');
      agentsPage(res, { ok: 'A new helper key is issued and the old one no longer works. Give it to your helpers in place of the old URGENT_TOKEN now: it is shown only this once.', fresh: { kind: 'urgent', key } });
    } catch (e) {
      agentsPage(res.status(e.status || 500), { error: e.message });
    }
  });
  const agentRow = (id) => listAgents(db).find((a) => a.id === Number(id));
  app.post('/admin/agents/:id/connection', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const a = agentRow(req.params.id);
      if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
      const r = await connections.connect(agentKey(a.key), req.body || {}, { by: meId() });
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(`${a.name}: ${r.message}`)}`);
    } catch (e) {
      res.status(e.status || 400);
      agentsPage(res, { error: e.message });
    }
  });
  app.post('/admin/agents/:id/connection/test', async (req, res) => {
    if (adminOnly(req, res)) return;
    const a = agentRow(req.params.id);
    if (!a) return missing(res, 'No such agent.');
    const r = await connections.test(agentKey(a.key));
    res.status(r.ok ? 200 : 400);
    agentsPage(res, r.ok ? { ok: `${a.name}: ${r.message}` } : { error: `${a.name}: ${r.message}` });
  });
  app.post('/admin/agents/:id/about', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      if (agentRow(req.params.id)) sameCard(db, 'agentAbout', req.params.id, req.body?.was, `${agentRow(req.params.id).name}’s name and rules`);
      const a = saveAgentAbout(db, req.params.id, { name: req.body?.name, rules: req.body?.rules });
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(`Saved ${a.name}'s name and rules.`)}`);
    } catch (e) {
      res.status(e.status || 400);
      agentsPage(res, { error: e.message, typed: e.moved ? String(req.body?.rules || '') : '' });
    }
  });
  // The workspaces an added agent reaches (people.js saveAgentAccess).
  app.post('/admin/agents/:id/access', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    try {
      const a = agentRow(req.params.id);
      if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
      sameCard(db, 'agentAccess', a.id, req.body?.was, `what ${a.name} reaches`);
      const on = String(req.body?.on || '') === '1';
      const saved = saveAgentAccess(db, a.id, { limited: on, workspaces: on ? list(req.body?.workspace) : [] });
      log.log?.(`agent ${a.id}: ${on ? `limited to workspaces ${[...agentWorkspaces(db, saved)].join(', ')}` : 'no longer limited'}`);
      tasks.broadcast?.('task');
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(`Saved what ${a.name} reaches.`)}#agent-${a.id}`);
    } catch (e) {
      agentsPage(res.status(e.status || 400), { error: e.message });
    }
  });
  app.post('/admin/agents/:id/people', express.urlencoded({ extended: false }), (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const a = agentRow(req.params.id);
      if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
      sameCard(db, 'agentPeople', a.id, req.body?.was, `who may use ${a.name}`);
      const chosen = new Set(list(req.body?.person).map(Number));
      db.transaction(() => {
        for (const p of listPeople(db).filter((x) => x.role !== 'admin')) {
          const has = p.agents.includes(a.id);
          if (chosen.has(p.id) && !has) db.prepare('INSERT OR IGNORE INTO user_agents (user_id, agent_id) VALUES (?, ?)').run(p.id, a.id);
          if (!chosen.has(p.id) && has) db.prepare('DELETE FROM user_agents WHERE user_id = ? AND agent_id = ?').run(p.id, a.id);
        }
      })();
      res.redirect(303, `/admin/agents?ok=${encodeURIComponent(`Saved who may use ${a.name}.`)}`);
    } catch (e) {
      res.status(e.status || 400);
      agentsPage(res, { error: e.message });
    }
  });

  // The quick setup after a new install (firstrun.js, setupviews.js, https://techteamup.com/docs/install/). Before there is
  // an account owner it is the only page that works, and only with the one-time setup code; after
  // that it is an admin's, open again any time.
  // Whether the owner has said which agent they use: picked in the app, named in the env file, or
  // an install already connected to one. A fresh install with none shows the choice first.
  const kindPicked = () => !!getMeta(db, 'agent_kind') || !!setupCfg.kindFromEnv || !!connections?.on?.(agentKey('main'));
  const switchKind = (req, res, back) => {
    if (adminOnly(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    const want = String(req.body?.kind || '').trim().toLowerCase();
    const info = kindsOffered().find((k) => k.id === want);
    const sep = back.includes('?') ? '&' : '?';
    if (!info) return res.redirect(303, `${back}${sep}error=${encodeURIComponent('Pick one of the agents listed.')}`);
    // The kind the app already runs on: saved as picked, no restart needed.
    if (want === setupCfg.kind) {
      setMeta(db, 'agent_kind', want);
      return res.redirect(303, `${back}${sep}ok=${encodeURIComponent(`${info.name} is your agent. Connect it below.`)}`);
    }
    setMeta(db, 'agent_kind', want);
    try {
      connections?.disconnect?.(agentKey('main'), { by: meId() });
    } catch {
      // nothing was connected
    }
    log.log(`agent: switching the main agent from ${setupCfg.kind || 'none'} to ${want}${setupCfg.restart ? ', restarting' : ' (on the next start)'}`);
    res.set('Cache-Control', 'no-store');
    page(res, { title: 'Quick setup', page: 'wide', active: 'admin', setupPage: true, wide: sv.switchingPage({ name: info.name, next: back, started: STARTED_AT, restarts: !!setupCfg.restart }) });
    if (setupCfg.restart) setTimeout(() => setupCfg.restart(), 400).unref?.();
  };
  const setupRoutes = () => {
    const dir = setupCfg.dataDir;
    const firstStep = () => SETUP_ORDER.find((k) => !setupNow().steps[k]) || 'join';
    const wizard = (req, res, { step, ok = '', error = '' } = {}) => {
      const s = SETUP_ORDER.includes(step) ? step : firstStep();
      const conn = (() => {
        try {
          return connections.view(agentKey('main'));
        } catch {
          return null;
        }
      })();
      let telegram = null;
      try {
        telegram = connections.view('telegram');
      } catch {
        // no Telegram connection defined
      }
      page(res, { title: 'Quick setup', page: 'wide', active: 'admin', setupPage: true, wide: sv.setupWizard({ step: s, state: setupNow(), agent: mainAgent(db), conn, kinds: kindsOffered(), kind: kindInfo(setupCfg.kind), picked: kindPicked(), selfJoin: joinsItself(setupCfg.kind), telegram, chat: readPrefs(db, meId()).telegram.chat, pushOn: pushOn(), secure: /^https:\/\//.test(names.baseUrl) || /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(names.baseUrl), instruction: joinText(), ok, error }) });
    };
    let creating = false;
    app.get('/setup', (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (auth && !auth.hasOwner()) {
        const code = setupCode(db, { dir });
        // A code typed in counts toward the same per-address lock as a password.
        if (req.query.code) {
          const wait = auth.tryStart(req);
          if (wait) return res.status(429).type('text').send(`Too many attempts. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
          const right = codeOk(req.query.code, code);
          auth.tryEnd(req, right);
          if (!right) return res.status(403).type('html').send(sv.setupCodePage({ dataDir: dir, wrong: true, plain: plainHttpFromOutside(req) }));
          // The right code: kept as proof in a short-lived cookie for /setup only, and the browser sent
          // on to /setup without it, so the code is not left in its history or in later log lines.
          res.append('Set-Cookie', `${cookieName(SETUP_COOKIE)}=${setupProof(code)}; Path=/setup; HttpOnly;${secureAttr()} SameSite=Strict; Max-Age=${SETUP_PROOF_MS / 1000}`);
          return res.redirect(303, '/setup');
        }
        if (proofOk(cookieOf(req, cookieName(SETUP_COOKIE)), code)) return res.type('html').send(sv.setupOwnerPage({ code: '', address: names.baseUrl, addressFixed: setupCfg.addressFixed, plain: plainHttpFromOutside(req) }));
        // Sent here from a link on another site: a SameSite=Strict cookie is not sent with that
        // redirect, so the page asks again from this site, which carries it (no extra click).
        if (req.get('sec-fetch-site') === 'cross-site') return res.type('html').send(sv.setupHop());
        return res.type('html').send(sv.setupCodePage({ dataDir: dir, wrong: false, plain: plainHttpFromOutside(req) }));
      }
      if (adminOnly(req, res)) return;
      wizard(req, res, { step: String(req.query.step || ''), ok: String(req.query.ok || '').slice(0, 300), error: String(req.query.error || '').slice(0, 300) });
    });
    // The owner's login, then signed straight in. One at a time: a second form sent while the
    // first is still being saved is refused, so it can never replace the first owner.
    app.post('/setup', express.urlencoded({ extended: false }), async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!auth || auth.hasOwner() || creating) return res.redirect(303, '/setup');
      const code = setupCode(db, { dir });
      const b = req.body || {};
      const wait = auth.tryStart(req);
      if (wait) return res.status(429).type('text').send(`Too many attempts. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
      // The code in the form, or the proof the setup link left in its cookie.
      const right = codeOk(b.code, code) || proofOk(cookieOf(req, cookieName(SETUP_COOKIE)), code);
      auth.tryEnd(req, right);
      if (!right) return res.status(403).type('html').send(sv.setupCodePage({ dataDir: dir, wrong: true, plain: plainHttpFromOutside(req) }));
      const values = { name: cleanName(b.name), email: String(b.email || '').trim(), address: String(b.address || '').trim() };
      creating = true;
      try {
        if (!values.name) throw new Error('Give your name.');
        const address = !setupCfg.addressFixed && values.address ? cleanBaseUrl(values.address) : null;
        await setOwner(db, values.email, String(b.password || ''));
        db.prepare('UPDATE users SET name = ? WHERE id = ?').run(values.name, accountOwnerId(db));
        if (address) setNames({ baseUrl: saveBaseUrl(db, address) });
        setupCode(db, { dir });
        log.log(`setup: owner login created${address ? `, address ${address}` : ''}`);
        const r = await auth.login(req, res, values.email, String(b.password || ''));
        res.redirect(303, r.ok ? '/setup?step=agent' : '/login');
      } catch (e) {
        res.status(e.status || 400).type('html').send(sv.setupOwnerPage({ code: codeOk(b.code, code) ? String(b.code) : '', error: e.message, values, address: names.baseUrl, addressFixed: setupCfg.addressFixed, plain: plainHttpFromOutside(req) }));
      } finally {
        creating = false;
      }
    });
    const back = (res, step, ok) => res.redirect(303, `/setup?step=${step}&ok=${encodeURIComponent(ok)}`);
    app.post('/setup/agent', express.urlencoded({ extended: false }), async (req, res) => {
      if (adminOnly(req, res)) return;
      try {
        const r = await connections.connect(agentKey('main'), req.body || {}, { by: meId() });
        back(res, 'agent', r.message);
      } catch (e) {
        res.status(e.status || 400);
        wizard(req, res, { step: 'agent', error: e.message });
      }
    });
    app.post('/setup/agent/test', async (req, res) => {
      if (adminOnly(req, res)) return;
      const r = await connections.test(agentKey('main'));
      res.status(r.ok ? 200 : 400);
      wizard(req, res, { step: 'agent', ...(r.ok ? { ok: r.message } : { error: r.message }) });
    });
    app.post('/setup/agent/name', express.urlencoded({ extended: false }), (req, res) => {
      if (adminOnly(req, res)) return;
      try {
        const a = saveAgentAbout(db, mainAgent(db)?.id, { name: req.body?.name });
        back(res, 'agent', `Your agent is called ${a.name}.`);
      } catch (e) {
        res.status(e.status || 400);
        wizard(req, res, { step: 'agent', error: e.message });
      }
    });
    // Which agent the main agent is (setup's first question, and Admin settings > Agents). The app is
    // built around its agent at start, so a switch is saved, the old agent's connection is cleared
    // (its address and key mean nothing to the new kind) and the app restarts itself; the page
    // waits out the restart and carries on. Started by hand (no service to restart it), the choice
    // is kept and the page says to start it again.
    app.post('/setup/agent/kind', express.urlencoded({ extended: false }), (req, res) => switchKind(req, res, '/setup?step=agent'));
    // Telegram: the person's chat first (My settings), then the bot, tested by a message to that chat.
    app.post('/setup/telegram', express.urlencoded({ extended: false }), async (req, res) => {
      if (adminOnly(req, res)) return;
      try {
        const chat = String(req.body?.chat || '').trim();
        const p = readPrefs(db, meId());
        savePrefs(db, meId(), { ...p, telegram: { ...p.telegram, chat } });
        const r = await connections.connect('telegram', { bot_token: req.body?.bot_token || '' }, { by: meId(), ctx: { chat } });
        chooseAlerts(db, 'telegram');
        back(res, 'alerts', r.message);
      } catch (e) {
        res.status(e.status || 400);
        wizard(req, res, { step: 'alerts', error: e.message });
      }
    });
    app.post('/setup/alerts', (req, res) => {
      if (adminOnly(req, res)) return;
      chooseAlerts(db, 'app');
      back(res, 'join', 'Alerts stay in the app.');
    });
    app.post('/setup/done', (req, res) => {
      if (adminOnly(req, res)) return;
      finishSetup(db);
      res.redirect(303, '/');
    });
    // The Join step asks this every few seconds until the agent has reached the workspace.
    app.get('/setup/state', (req, res) => {
      if (adminOnly(req, res)) return;
      const s = setupNow();
      res.set('Cache-Control', 'no-store').json({ steps: s.steps, joined: !!s.joinedAt });
    });
  };
  setupRoutes();

  // Connections: outside services the features use. Connect = tested live, then kept
  // encrypted; Test now; Disconnect.
  // A link that lets a person set their own password, emailed to them (Email connected): 'invite' for
  // someone just added, 'reset' for Forgot password or an admin's Email a reset link. True when sent.
  const sendLinkTo = async (userId, kind) => {
    const user = person(db, userId);
    if (!user || !mailer?.on) return false;
    const token = makeLink(db, user.id, kind);
    // Always the app's own saved address, never the address a request came in on: a Forgot password
    // sent with a made-up Host must not email a link to someone else's site.
    const url = `${names.baseUrl}/reset/${token}`;
    const body = kind === 'invite'
      ? mailBody({ heading: `You're invited to ${ownerName(db) ? `${ownerName(db)}'s` : 'a'} TechTeamUp workspace`, lines: [`You've been added to work there with ${names.several ? 'the team' : names.assistant || 'the team'}. Set your password to sign in.`, 'The link works for a week.'], button: { label: 'Set my password', url }, footer: `Sent to ${user.email} because an admin added you to their TechTeamUp workspace.` })
      : mailBody({ heading: 'Set a new password', lines: ['Someone asked to reset the password for your TechTeamUp login. If it was you, set a new one with the button below. If not, ignore this email: nothing changes.', 'The link works for an hour.'], button: { label: 'Set a new password', url }, footer: `Sent to ${user.email}.` });
    const ok = await mailer.send({ to: user.email, subject: kind === 'invite' ? 'Your TechTeamUp login' : 'Reset your TechTeamUp password', ...body });
    log.log(`${kind} link ${ok ? 'emailed' : 'NOT emailed'} to person ${user.id}`);
    return ok;
  };
  // With this server's CPU, memory and GPU, and what fits it, on the cards of services run on it.
  // First, what the assistant can use and who can use each: for a company owner to change, for anyone else their own.
  const systemsNow = async () => {
    if (!systems?.on) return { on: {}, offered: [] };
    try {
      return await systems.all();
    } catch (e) {
      return { on: {}, offered: [], error: e.message };
    }
  };
  const ownersHere = () => listPeople(db).filter(gateOwner);
  const usesOf = (svc, has) => (SYSTEMS[svc].fills ? whoFills : (d, on) => whoUses(d, svc, on))(db, has.on[svc] || []);
  const placeOfWork = (id) => choicesFor(db, [...browsers.keys()]).filter((c) => c.value === `w${id}`).map((c) => ({ name: c.label, people: c.people }))[0] || { name: db.prepare('SELECT name FROM brands WHERE id = ?').get(id)?.name || '', people: listPeople(db).filter((p) => p.role !== 'system').map((p) => ({ id: p.id, name: p.label })) };
  // Each with who can have the assistant use it. For one person: those they can, and in no more detail than that.
  // Somebody's own accounts are on the same list, for them.
  const siteList = (uid = null, all = uid == null) => {
    const own = personBrowsers && uid != null ? keyOfPerson(uid) : null;
    const mine = [...browsers.keys()].filter((k) => all || (personBrowsers && k === 'main' ? companyWho().includes(uid) : mayBrowse(k, uid)));
    if (!all && !mine.length && !own) return null;
    return [...mine, ...(own ? [own] : [])].flatMap((k) => {
      const one = k === own && person(db, uid);
      const uses = one ? { people: [{ id: uid, name: one.label }], places: [], owners: false } : personBrowsers && k === 'main' ? { people: usersOf(k), places: [], owners: false } : browserPeople(k);
      return sites.on(k).map((r) => ({ ...r, sharing: sites.sharing(r).map((x) => x.name), own: !!one, each: !!personBrowsers, can: all || !!one || [r, ...sites.sharing(r)].every((x) => x.by_user === uid), uses: all || one ? uses : { ...uses, places: uses.places.filter((w) => w.people.some((p) => p.id === uid)) } }));
    });
  };
  const connectionLines = async (user) => {
    const has = await systemsNow();
    const others = teamsOn(db) ? otherConnections(db, Object.keys(SYSTEMS)) : [];
    if (!user || gateOwner(user)) {
      const asked = systems?.on ? asksOpen(db) : [];
      return connectionsList({ error: has.error || '', systems: systems?.on && second && user ? has.offered.map((svc) => ({ svc, ...SYSTEMS[svc], on: has.on[svc]?.length > 0, said: saidOf(db, svc), uses: usesOf(svc, has), asked: person(db, asked.find((a) => a.svc === svc)?.to_user)?.label || '' })) : null, sites: hasGate && user ? siteList(user.id, true) : null, others: others.map((c) => ({ ...c, uses: whoUses(db, c.name, c.on), can: !!user && !allOwners(db) })) });
    }
    const all = [...has.offered.map((svc) => ({ key: svc, name: SYSTEMS[svc].name, looks: SYSTEMS[svc].looks, uses: usesOf(svc, has) })), ...others.map((c) => ({ key: c.name, name: c.title, looks: c.looks, uses: whoUses(db, c.name, c.on), quiet: !/^web/.test(c.name) }))]
      .map((c) => ({ ...c, uses: { ...c.uses, places: c.uses.places.filter((w) => w.people.some((p) => p.id === user.id)) } }));
    const mine = all.filter((c) => c.uses.people.some((p) => p.id === user.id)).map((c) => ({ ...c, uses: { ...c.uses, people: c.uses.places.length ? c.uses.places.flatMap((w) => w.people) : c.uses.people } }));
    // An account only owners have, that no install page offers, isn't named to anyone else.
    return myConnections({ mine, rest: all.filter((c) => !mine.some((m) => m.key === c.key) && !c.quiet), owners: ownersHere().map((p) => p.label), me: user.id, sites: hasGate ? siteList(user.id) : null, error: has.error || '' });
  };
  const connectionsPage = async (res, { error = '', ok = '', open = '' } = {}) => {
    const user = res.req.user;
    const cap = await hostCapability().catch(() => null);
    const lines = !user || gateOwner(user) ? await connectionLines(user) : `<p><a href="/connections">See what you can use</a></p>`;
    page(res.set('Cache-Control', 'no-store'), { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('connections', v.connectionsPage({ list: connections.list(), host: describeHost(cap), fit: fits(cap), addons, systems: lines, open }), { error, ok }) });
  };
  app.get('/connections', async (req, res) => {
    if (!req.user || gateOwner(req.user)) return res.redirect(303, '/admin/connections');
    await ownConnections(req, res);
  });
  // A person's own Claude and ChatGPT: signed in to and disconnected here, and nobody else's is ever named.
  const ownConnections = async (req, res, { error = '', status = 200 } = {}) => {
    const lines = await connectionLines(req.user);
    let ai = '';
    if (aiPeople && mayHaveOwnAi(req.user)) {
      const s = mainAccounts.get(String(req.query.signin || '').slice(0, 64));
      const signIn = s && mainAccounts.byOf(s.id) === req.user.id ? s : null;
      const [mine, why] = await aiPeople.mine(req.user.id).then((m) => [m, ''], (e) => [null, e.message]);
      ai = v.ownAiAccounts({ mine, signIn, providers: AI_PROVIDERS, error: error || why || (signIn?.state === 'failed' ? signIn.why : ''), ok: signIn?.state === 'done' ? `${signIn.name} is connected. Your tasks use it from now on.` : String(req.query.ok || '') === 'off' ? 'Disconnected.' : '' });
    }
    page(res.status(status).set('Cache-Control', 'no-store'), { title: 'Connections', page: 'wide', wide: lines.replace('<h1 class="headline">Connections</h1>', (h) => h + ai) });
  };
  // Anyone the assistant works for. Somebody from outside the company has no account in its pool.
  const mayHaveOwnAi = (u) => !isOutside(db, u.id);
  const ownAi = (fn) => async (req, res) => {
    if (!aiPeople || !req.user) return refuse(req, res, 'Not found.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden');
    if (!mayHaveOwnAi(req.user)) return refuse(req, res, 'Not found.', 404);
    try {
      res.redirect(303, await fn(req));
    } catch (e) {
      if (isStopped(e)) res.locals.errorRecorded = true;
      await ownConnections(req, res, { error: e.message, status: e.status || 400 });
    }
  };
  const ownSignIn = (req) => {
    const s = mainAccounts.get(req.params.id);
    if (!s || mainAccounts.byOf(s.id) !== req.user.id) throw Object.assign(new Error('This sign-in has ended. Start again.'), { status: 410 });
    return s;
  };
  app.post('/connections/ai/connect', express.urlencoded({ extended: false }), ownAi(async (req) => `/connections?signin=${(await aiPeople.start(String(req.body?.provider || ''), req.user.id)).id}`));
  app.get('/connections/ai/signin/:id', (req, res) => {
    const s = aiPeople && req.user && mainAccounts.byOf(req.params.id) === req.user.id ? mainAccounts.get(req.params.id) : null;
    res.status(s ? 200 : 404).set('Cache-Control', 'no-store').json({ state: s?.state || 'gone' });
  });
  app.post('/connections/ai/signin/:id/code', express.urlencoded({ extended: false, limit: '8kb' }), ownAi(async (req) => {
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (req.body) req.body.code = undefined;
    return `/connections?signin=${(await mainAccounts.code(ownSignIn(req).id, code)).id}`;
  }));
  app.post('/connections/ai/signin/:id/cancel', ownAi(async (req) => {
    mainAccounts.cancel(ownSignIn(req).id);
    return '/connections';
  }));
  app.post('/connections/ai/remove', express.urlencoded({ extended: false }), ownAi(async (req) => {
    await aiPeople.remove(String(req.body?.provider || ''), String(req.body?.id || ''), { userId: req.user.id });
    return '/connections?ok=off';
  }));
  // Who can use one of the assistant's other connections. Chosen by workspace, for every assistant that has it.
  const useOf = (req) => otherConnections(db, Object.keys(SYSTEMS)).find((c) => c.name === req.params.name);
  const useShown = (res, c, chosen, error = '') => page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('connections', usePage({ c, choices: choicesFor(db, c.on), chosen, error })) });
  const mayChoose = (req, res) => (adminOnly(req, res) ? false : !req.user || !gateOwner(req.user) ? (refuse(req, res, 'Only a company owner can open this.'), false) : true);
  app.get('/admin/connections/use/:name', (req, res) => {
    if (!mayChoose(req, res)) return;
    const c = useOf(req);
    return c ? useShown(res, c, chosenNow(db, c.name, c.on)) : refuse(req, res, 'Not found.', 404);
  });
  app.post('/admin/connections/use/:name', express.urlencoded({ extended: false }), (req, res) => {
    if (!mayChoose(req, res)) return;
    const c = useOf(req);
    if (!c) return refuse(req, res, 'Not found.', 404);
    const chosen = list(req.body?.place).map(String);
    try {
      const plan = planFor(db, c.on, chosen);
      const every = choicesFor(db, c.on);
      for (const n of c.names) {
        for (const k of c.on) {
          const a = k === 'main' ? mainAgent(db) : listAgents(db).find((x) => x.key === k);
          const was = listConnections(db, a.id).find((x) => x.name === n);
          const part = plan.get(k) || { used_by: 'owners', teams: [] };
          // Everywhere it works, scheduled jobs included, and nothing was taken away: that stays as it was.
          const mine = every.filter((x) => x.value[0] === 'w' && !x.ownersOnly && teamAgent(db, Number(x.value.slice(1)))?.id === a.id);
          if (was?.used_by === 'everyone' && plan.has(k) && part.teams.length === mine.length) continue;
          keepUse(db, k, n, part, req.user.id);
        }
      }
      res.redirect(303, `/admin/connections?ok=${encodeURIComponent(`Saved who can use ${c.title.replace(/^(The|Its) /, (x) => x.toLowerCase())}.`)}`);
    } catch (e) {
      if (!e.status) throw e;
      useShown(res.status(e.status), c, chosen, e.message);
    }
  });
  // Telegram's test messages the admin's own chat; Email's, the admin's own address.
  const testCtx = () => ({ chat: readPrefs(db, meId()).telegram.chat, to: person(db, meId() ?? accountOwnerId(db))?.email || '' });
  const serviceKey = (k) => {
    if (!connections.SERVICES.some((x) => x.key === k)) throw Object.assign(new Error('No such connection.'), { status: 404 });
    return k;
  };
  useCopyBox(v.copyBox);
  if (systems?.on) setupSystems(db);
  // Not now: what was asked for goes, for anybody who could have signed in, an owner, or whose task it is.
  app.post('/assistant-browser/not-now', express.urlencoded({ extended: false }), (req, res) => {
    const a = signIns?.get(Number(req.body?.ask) || 0);
    const t = a && getTaskById(db, a.taskId);
    if (!t || !req.user || !canSee(db, req.user, t)) return refuse(req, res, 'Not found.', 404);
    if (!sameSite(req) || !mayStopAsk(a, t, req.user)) return refuse(req, res, 'Forbidden.');
    if (signIns.end(a.id, req.user.id)) {
      freeTask(t.id);
      Promise.resolve(tasks.note(t.ref, `${person(db, req.user.id).label} pressed Not now on signing in to ${a.name}, so nobody is asked any more. Don’t ask for it again unless they bring it up. If the work can go on without it, carry on.`, { source: 'Browser sign-in', act: true, by: req.user.id })).catch((e) => log.error(`sign-in note: ${e.message}`));
      tasks.hub?.emit('any', { type: 'task', ref: t.ref });
    }
    res.redirect(303, `/t/${t.ref}`);
  });
  // The card said it was theirs and it is the company's, or the other way round: asked for again as what it is.
  app.post('/assistant-browser/whose', express.urlencoded({ extended: false }), (req, res) => {
    const a = signIns?.get(Number(req.body?.ask) || 0);
    const t = a?.open && !a.allow && personBrowsers ? getTaskById(db, a.taskId) : null;
    if (!t || !req.user || !canSee(db, req.user, t)) return refuse(req, res, 'Not found.', 404);
    if (!sameSite(req) || !maySignAs(a, req.user)) return refuse(req, res, 'Forbidden.');
    const company = personOfKey(a.agent) != null;
    if (signIns.end(a.id, req.user.id)) {
      freeTask(t.id);
      Promise.resolve(tasks.note(t.ref, `${person(db, req.user.id).label} says the ${a.name} account is ${company ? 'the company’s, not their own' : 'their own, not the company’s'}. Call connection_request again now with system ${a.name}, url ${a.url} and whose ${company ? 'company' : 'person'}.`, { source: 'Browser sign-in', act: true, by: req.user.id })).catch((e) => log.error(`sign-in note: ${e.message}`));
      tasks.hub?.emit('any', { type: 'task', ref: t.ref });
    }
    res.redirect(303, `/t/${t.ref}`);
  });
  // An owner's one press on the task: that workspace gets the assistant's browser, and the assistant goes on.
  app.post('/assistant-browser/allow', express.urlencoded({ extended: false }), (req, res) => {
    const a = signIns.get(Number(req.body?.ask) || 0);
    const t = a?.open && a.allow ? getTaskById(db, a.taskId) : null;
    if (!t || !req.user || !canSee(db, req.user, t)) return refuse(req, res, 'Not found.', 404);
    if (!gateOwner(req.user)) return refuse(req, res, 'Only a company owner can do this.');
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    if (!second.passed(req.user.id, auth.session(req)?.token_hash)) return res.redirect(303, `/second-step?next=${encodeURIComponent(`/t/${t.ref}`)}`);
    const worker = a.agent === 'main' ? mainAgent(db) : listAgents(db).find((x) => x.key === a.agent);
    for (const c of listConnections(db, worker.id).filter((x) => ['web-browser', 'web-held'].includes(x.name) && x.used_by !== 'everyone')) setConnection(db, worker.id, c.name, { used_by: 'teams', teams: [...new Set([...(c.used_by === 'teams' ? c.teams : []), a.allow])] }, req.user.id);
    signIns.end(a.id, req.user.id);
    freeTask(t.id);
    Promise.resolve(tasks.note(t.ref, `${person(db, req.user.id).label} let this workspace use your browser. Connect ${a.name} now: call connection_request with url ${a.url}, then carry on with what they wanted.`, { source: 'Connections', act: true })).catch((e) => log.error(`browser note: ${e.message}`));
    tasks.hub?.emit('any', { type: 'task', ref: t.ref });
    res.redirect(303, `/t/${t.ref}`);
  });
  // Typed on the list: an ordinary task, so the assistant does it like any other.
  app.post('/connections/new', express.urlencoded({ extended: false }), async (req, res) => {
    const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!req.user || !hasGate || !siteList(req.user.id)) return refuse(req, res, 'Not available here.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    if (!name) return res.redirect(303, '/admin/connections');
    // In a workspace of theirs whose work has a browser.
    const at = [...browsers.keys()].filter((k) => mayBrowse(k, req.user.id)).flatMap((k) => browserPeople(k).places).find((w) => w.people.some((p) => p.id === req.user.id))?.id ?? (teamsOn(db) ? startsIn(db, req.user.id)[0]?.brand_id : defaultBrand().id);
    if (at == null) return refuse(req, res, 'You aren’t in a workspace where a task can be started.');
    try {
      const t = await tasks.create({ brand: brandTag(db, at).name, title: `Connect ${name}`, brief: `Connect ${name} for them with connection_request.`, request: `Connect ${name}`, by: req.user, owner: String(req.user.id) });
      res.redirect(303, `/t/${t.ref}`);
    } catch (e) {
      refuse(req, res, e.message, e.status || 400);
    }
  });
  app.post('/connections/remove', express.urlencoded({ extended: false }), async (req, res) => {
    const row = sites?.on().find((x) => x.id === Number(req.body?.id));
    if (!req.user || !row) return refuse(req, res, 'Not found.', 404);
    // Theirs to take off, or one they added with everything that goes with its sign-in, or any of the company's for an owner.
    // Nobody else's own.
    const whose = personOfKey(row.browser);
    if (whose != null ? whose !== req.user.id : !gateOwner(req.user) && [row, ...sites.sharing(row)].some((x) => x.by_user !== req.user.id)) return refuse(req, res, 'Not found.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    const back = gateOwner(req.user) ? '/admin/connections' : '/connections';
    try {
      const { gone } = await sites.remove(row.id);
      for (const g of gone) siteLine(g, 'site disconnected', req.user.id);
      res.redirect(303, `${back}?ok=${encodeURIComponent(gone.length > 1 ? `${words(gone.map((g) => g.name))} are disconnected. They share a sign-in.` : `${gone[0].name} is disconnected.`)}`);
    } catch (e) {
      res.redirect(303, `${back}?error=${encodeURIComponent(e.message)}`);
    }
  });
  app.get('/admin/connections', (req, res) => adminOnly(req, res) || connectionsPage(res, { ok: String(req.query.ok || '').slice(0, 700), error: String(req.query.error || '').slice(0, 300), open: String(req.query.open || '') }));
  whatsappRoutes(app, {
    db, whatsapp, viewer,
    taskFor: (ref) => {
      const t = ref ? getTask(db, String(ref)) : null;
      return startsTurn(db, t, viewer()) ? t : null; // saving there starts the assistant
    },
    chose: (t, who, n) => Promise.resolve(tasks.note(t.ref, `${who?.label || names.owner} linked their WhatsApp and chose ${n} chat${n === 1 ? '' : 's'} for you to read. Look something up with whatsapp_read, tell them it works with what you saw, then carry on. Ask nobody else to link theirs for this.`, { source: 'WhatsApp', act: true })).catch((e) => log.error(`whatsapp note: ${e.message}`)),
    sameSite: (req) => sameSite(req), refuse, missing, log, asset: v.asset, show: (res, wide) => page(res, { title: 'WhatsApp', page: 'wide', active: 'settings', wide }) });
  if (systems?.on && second) {
    const sysAgent = (k) => (k === 'main' ? mainAgent(db) : listAgents(db).find((x) => x.key === k));
    systemsRoutes(app, {
      db, systems, second, sameSite: (req) => sameSite(req), refuse, record: gate.record, nameOf: someone,
      owner: (req) => {
        const s = auth?.session(req);
        return s && req.user && s.user_id === req.user.id && gateOwner(req.user) ? s.token_hash : null;
      },
      isOwnerNow: (id) => ownersHere().some((p) => p.id === id),
      agentName: (k) => sysAgent(k)?.name,
      signers: signInPeople, sites,
      // Where a guard holds the choice, a new system can be given to workspaces at once, not after its first use.
      listed: (k, name) => {
        const a = sysAgent(k);
        if (a && listConnections(db, a.id).length) sawConnections(db, a.id, name);
      },
      tell: (id, title, line, url) => notifier?.tell?.({ ref: `connect-${url}`, title, url }, line, [id], 'needs')?.catch?.((e) => log.error(`connection notice: ${e.message}`)),
      show: (res, body) => page(res, { title: 'Admin settings', page: 'wide', active: 'admin', wide: v.adminShell('connections', body) }),
      cards, settled: cardsSettled, asked: cardsNeed,
      seesTask: (req, id) => {
        const t = getTaskById(db, id);
        return !!t && !!req.user && canSee(db, req.user, t);
      },
      startCard: async (svc, kind, user) => {
        const was = cards.openAll().find((c) => c.svc === svc && c.kind === kind && c.by === user.id && canSee(db, user, getTaskById(db, c.taskId)));
        if (was) return getTaskById(db, was.taskId).ref;
        // Where only owners read, if there is such a place: it starts as theirs, so it works on this task once it's on.
        const places = choicesFor(db, systems.agents).filter((c) => c.value[0] === 'w');
        const first = places.find((c) => c.ownersOnly) || places[0];
        const brand = first ? Number(first.value.slice(1)) : defaultBrand()?.id;
        const title = cardTitle({ svc, kind });
        const r = await tasks.create({ brand: brandTag(db, brand).name, title, brief: `${title}, with the card on this task. The person pressed it in Admin settings.`, request: title, start: false, by: user, owner: String(user.id), ...(teamsOn(db) && !first?.ownersOnly ? { isPrivate: true } : {}) });
        const t = getTask(db, r.ref);
        cardAsked(t, await cards.ask({ task: t, svc, kind, by: user.id }));
        return r.ref;
      },
      showOwn: (res, title, body) => page(res, { title, page: 'wide', wide: body }),
    });
  }
  app.post('/admin/connections/:key', express.urlencoded({ extended: false }), async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const k = serviceKey(req.params.key);
      const r = await connections.connect(k, req.body || {}, { by: meId(), ctx: testCtx() });
      res.redirect(303, `/admin/connections?ok=${encodeURIComponent(r.message)}&open=${k}#c-${k}`);
    } catch (e) {
      res.status(e.status || 400);
      connectionsPage(res, { error: e.message, open: req.params.key });
    }
  });
  app.post('/admin/connections/:key/test', async (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const r = await connections.test(serviceKey(req.params.key), testCtx());
      res.status(r.ok ? 200 : 400);
      connectionsPage(res, { ...(r.ok ? { ok: r.message } : { error: r.message }), open: req.params.key });
    } catch (e) {
      res.status(e.status || 400);
      connectionsPage(res, { error: e.message, open: req.params.key });
    }
  });
  app.post('/admin/connections/:key/disconnect', (req, res) => {
    if (adminOnly(req, res)) return;
    try {
      const k = serviceKey(req.params.key);
      connections.disconnect(k, { by: meId() });
      res.redirect(303, `/admin/connections?ok=${encodeURIComponent('Disconnected.')}#c-${k}`);
    } catch (e) {
      res.status(e.status || 400);
      connectionsPage(res, { error: e.message, open: req.params.key });
    }
  });

  // A member's search finds only the tasks they may see: no projects, processes, routines or pages.
  function mineOnly(out) {
    const teams = !!viewer() && teamsOn(db);
    if (!member() && !teams) return out;
    const ok = (r) => {
      if (r.kind === 'ask') return db.prepare('SELECT user_id FROM asks WHERE id = ?').get(String(r.ask))?.user_id === viewerId();
      const t = r.ref && getTask(db, r.ref);
      if (!r.ref && !member()) return true; // an owner's projects, processes, routines and pages
      return !!t && canSee(db, viewer(), t);
    };
    return { ...out, results: out.results.filter(ok), pages: member() ? [] : out.pages };
  }
  app.get('/api/search', (req, res) => {
    const q = String(req.query.q || '').slice(0, 200);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const tags = String(req.query.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
    const out = mineOnly(searcher.search(q, { limit, tags }));
    res.set('Cache-Control', 'no-store').set('Server-Timing', `search;dur=${out.took.toFixed(1)}`);
    res.json({ results: out.results, pages: out.pages, empty: !!out.empty, more: out.more, took: Math.round(out.took * 10) / 10, icons: searchIcons([...out.results, ...(out.pages || [])]) });
  });

  app.get('/search', (req, res) => {
    const q = String(req.query.q || '').trim();
    const active = activeTags(req.query.tags);
    const exact = q && getTask(db, q);
    if (exact) return res.redirect(`/t/${exact.ref}`);
    const found = mineOnly(searcher.search(q, { limit: 60, tags: slugsOf(active) }));
    page(res, { title: q ? `Search: ${q}` : 'Search', page: 'list', active: '', filter: { active, base: '/' }, list: v.searchPage({ q, active, found: { ...found, icons: searchIcons([...found.results, ...(found.pages || [])]) } }) });
  });

  app.use((req, res) => missing(res, 'There is no page here.'));

  app.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode);
    if (status >= 400 && status < 500) {
      if (res.headersSent) return next(err);
      if (status === 413) res.set('Connection', 'close');
      const said = { 413: 'That is too large.', 415: 'That content type is not taken here.' }[status] || 'Bad request.';
      return req.is('json') || wantsJsonOf(req) ? res.status(status).json({ error: said }) : res.status(status).type('text').send(said);
    }
    if (errors) {
      serverError(req, err);
      res.locals.errorRecorded = true;
      process.stderr.write(`${err.stack || err.message}\n`);
    } else log.error(err.stack || err.message);
    if (res.headersSent) return next(err);
    // The installed app has no Reload of its own, so the page carries the way on. Drawn without the menu: what
    // failed may be what the menu reads.
    if (req.method === 'GET' && !wantsJsonOf(req) && req.accepts(['html', 'text']) === 'html') return res.status(500).type('html').send(v.brokenPage());
    res.status(500).type('text').send('Something went wrong. Reload to try again.');
  });

  app.watchConnections = cards ? watchConnections : null;
  return app;
}

// The app sits behind tailscale serve, whose Go proxy keeps idle upstream sockets for ~90s
// and reuses them. Node's default 5s keepAliveTimeout closed them first, so a request written
// onto a socket Node was closing came back as a proxy 502 though the server had done the work
//. Keep idle sockets longer than the proxy does; headersTimeout must sit above it.
export const KEEP_ALIVE_MS = 120_000;
export const HEADERS_TIMEOUT_MS = 125_000;

export function listen(app, port, host, onListening) {
  // Express gives this callback the error too when it can't listen: thrown, so the app stops rather than
  // saying it runs with nobody able to reach it.
  const server = app.listen(port, host, (e) => {
    if (e) throw cantListen(e, port, host);
    onListening?.();
  });
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  return server;
}

const cantListen = (e, port, host) =>
  new Error(e.code === 'EADDRINUSE' ? `port ${port} on ${host} is already in use. Stop what uses it, or set PORT to another one` : `can't listen on ${host}:${port}: ${e.message}`);

// Tried before the database is opened or any work picked up: a second copy started by mistake would
// otherwise work on the same tasks, and a service that keeps retrying would start and drop them each time.
export function portFree(port, host) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', (e) => reject(cantListen(e, port, host)));
    s.listen(port, host, () => s.close(resolve));
  });
}

async function main() {
  const port = Number(process.env.PORT || 3140);
  // HOST: where it listens. 127.0.0.1 (the default) behind a proxy on the same host; the container
  // image and the install script's own service use 0.0.0.0 so it can be reached from other machines.
  const host = String(process.env.HOST || '127.0.0.1').trim();
  await portFree(port, host).catch((e) => {
    throw new Error(`not starting: ${e.message}`);
  });
  // Its own process name, so an out-of-memory killer can be told to leave it alone (memprotect.js).
  nameProcess();
  const env = process.env;
  // Child processes are started by a small helper (spawner.js), started now while the app is small:
  // a start from the app itself held its thread ~60 ms once its caches had grown.
  startSpawner();
  // The folder for the ssh connections it shares, made now rather than by the first ssh call.
  controlDirOf();
  // The id the add-on bridges report this app's own agent under (default 'main').
  setSelfAgent(env.SELF_AGENT);
  // BACKGROUND=0 (a scratch copy for checking pages): no run watchers, cron sync or worker polling.
  const background = env.BACKGROUND !== '0';
  const dbPath = env.DB_PATH || path.join(ROOT, 'data', 'techteamup.db');
  // DB_RAM_DIR: the live database in memory, a durable copy on disk kept by the WAL process (ramdb.js),
  // so a busy disk never holds the app's thread on a write.
  const ram = env.DB_RAM_DIR ? prepareRamDb({ dbPath, ramDir: env.DB_RAM_DIR }) : (leaveRamDb({ dbPath }), null);
  const db = openDb(dbPath, { checkpoints: !ram });
  if (ram) console.log(`database in memory at ${ram.live}; durable copy ${ram.durable}`);
  // A new install needs nothing written by hand first (firstrun.js): the MCP token and push keys
  // are made beside the database unless the env file gives them, and the app's address is
  // APP_BASE_URL, else the one saved in the setup, else this host on its port.
  const dataDir = path.dirname(db.name);
  const secrets = installSecrets({ env, dir: dataDir });
  // The data folder, the database and the keys beside it: readable by this user only (filemodes.js).
  lockDown({ dir: dataDir, db: db.name });
  // No access times on the data folder and database files, so a read never waits on the disk journal (db.js).
  noAccessTimes(db.name);
  const address = baseUrlOf(db, env);
  setNames({ baseUrl: address.url });
  if (address.from === 'default') console.log(`no APP_BASE_URL set: links use ${address.url} until the address is saved in the setup`);
  // The owner's and the agent's names live in the database (My settings, Admin settings > Agents).
  const movedNames = migrateNames(db, env);
  if (movedNames.length) console.log(`names moved from the env file into the database (${movedNames.join(', ')} can now go)`);
  readNamesFrom({ owner: () => ownerName(db), assistant: () => mainAgent(db)?.name || '', several: () => severalAgents(db) });
  // The install's clock and reply language (Admin settings > Time and language).
  loadClock(db);
  // An install in use before the quick setup existed is already set up.
  if (markOlderInstallSetUp(db)) console.log('setup: marked as done (this install was in use before it existed)');
  // Older labels the add-on usage bridges recorded accounts under (runs.js).
  loadAccountAliases(db);
  // Read again at most once a second: the process map asks for every link it draws.
  let agentNamesAt = 0;
  let agentNamesHeld = [];
  setAgentNames(() => {
    if (Date.now() - agentNamesAt > 1000) {
      agentNamesHeld = listAgents(db).map((a) => a.name);
      agentNamesAt = Date.now();
    }
    return agentNamesHeld;
  });
  // Commits are made durable and checkpointed by a small process beside the app (walsyncworker.js).
  const walSync = createWalSync({ db, durable: ram?.durable });
  // A database on a disk goes into the app's own cache, long values included (cachedreads.js), in the
  // background from the start, so the first reads after a restart don't wait on a busy disk.
  let stoppingDb = false;
  if (background) {
    if (!worthWarming(db.name)) console.log('database: already in memory, so no warm-up');
    else warmDb(db, { isStopped: () => stoppingDb }).then((w) => {
      if (!w.skipped || w.skipped === 'cache full') console.log(`database warm: ${w.objects} tables and indexes, ${w.pages} pages; read from disk in ${w.diskMs} ms by a worker, ${w.warmMs} ms on this thread in ${w.stretches} stretches (longest ${w.slowest?.ms} ms, ${w.slowest?.name})${w.skipped ? ', cache full' : ''}`);
    });
    // Whether the host keeps the app's memory and database file when it runs short (memprotect.js).
    try {
      const line = protectionLine({ have: protection(), need: protectionNeeded({ cacheKib: -db.pragma('cache_size', { simple: true }), fileBytes: fs.statSync(db.name).size }) });
      if (line) console.log(line);
      const huge = hugePageLine();
      if (huge) console.log(huge);
    } catch {
      // not worth stopping the start for
    }
  }
  // Another program committing to the database makes SQLite drop the whole of this connection's cache
  // (WAL: any change by another connection), and every page is then read again. Said, so whatever
  // writes the live file from outside the app can be found (at most once every 10 minutes).
  let dataVersion = db.memory ? null : db.pragma('data_version', { simple: true });
  let saidWrite = 0;
  const outsideWrites = db.memory ? null : setInterval(() => {
    if (!db.open) return;
    const v = db.pragma('data_version', { simple: true });
    if (v !== dataVersion && Date.now() - saidWrite > 600_000) {
      saidWrite = Date.now();
      console.log("database: another program wrote to it, so SQLite dropped this connection's cache of it; pages are read again as they are needed");
    }
    dataVersion = v;
  }, 5000);
  outsideWrites?.unref();
  let version = 'dev';
  try {
    version = execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    // not a git checkout (the container image): the build it was made from, if given
    version = String(env.TTU_VERSION || '').trim() || 'dev';
  }
  // The app's own errors go in its database: everything logged with console.error, crashes and
  // promises nobody caught, plus what the routes, runs, MCP tools and browsers report.
  const errors = createErrorLog({ db, build: version });
  captureConsole(errors);
  // Without the extension, long values are read from the file on every read (cachedreads.js): said
  // once where the install can't build it, an error where it should have worked.
  const reads = cachedReads();
  if (reads && !reads.active) (reads.missing ? console.log : console.error)(`database: long values are read from the file, not the app's own cache (cachedreads.js): ${reads.reason}`);
  // The server freezing for a second or more is an error too: nothing failed, so nothing
  // else recorded the freezes owners saw as disconnects.
  const stalls = createStallWatch({ record: (e) => errors.record(e), sampler: createWaitSampler({ Database }), gc: createGcWatch() });
  process.on('unhandledRejection', (e) => {
    errors.record({ source: 'server', kind: 'promise', message: `Unhandled rejection: ${e?.message || e}`, stack: e?.stack });
    process.stderr.write(`unhandled rejection: ${e?.stack || e}\n`);
  });
  process.on('uncaughtException', (e) => {
    errors.record({ source: 'server', kind: 'crash', message: e?.message || String(e), stack: e?.stack });
    process.stderr.write(`uncaught exception: ${e?.stack || e}\n`);
    process.exit(1); // the service restarts it
  });
  // Workspaces to start with: SEED_PATH, else seed.json in this install's config folder, else the plain
  // default (Work and Personal; seed/seed.example.json is the made-up company for demos).
  const seedPath = seedPathOf({ env, root: ROOT });
  if (importSeed(db, JSON.parse(fs.readFileSync(seedPath, 'utf8')))) console.log(`seed imported from ${seedPath}`);
  // The agent that does the work, through its adapter (AGENT, default hermes; https://techteamup.com/docs/agent-adapters/). Its
  // settings are its own (Hermes: AGENT_URL + AGENT_KEY, step labels LABEL_*); what it can't do
  // stays off and the log says so.
  // Outside services and the agent's link: kept in the database, sealed with the app's
  // master key (ENCRYPTION_KEY, or encryption.key beside the database). An older install's env
  // lines are read into it once here; after that the database is what counts.
  let master;
  try {
    master = loadMasterKey({ env, dir: path.dirname(db.name) });
  } catch (e) {
    console.error(`not starting: ${e.message}`);
    process.exit(1);
  }
  // Folders the Agent's files connection may never be given: the app, its data and its config.
  const connections = createConnections({ db, box: createSecretBox(master.key), protect: [ROOT, dataDir, env.CONFIG_DIR || ''] });
  const kind = mainKind(getMeta(db, 'agent_kind'), env);
  if (AGENT_CONNECTIONS[kind]) connections.define({ key: agentKey('main'), name: 'Agent', gives: '', ...AGENT_CONNECTIONS[kind] });
  if (migrateTelegramChat(db, env)) console.log("Telegram chat moved from the env file into the account owner's My settings (TELEGRAM_ALERT_CHAT_ID can now go)");
  // Each one moved is tested at once in the background, so the Connections page shows whether it works.
  // FILES_SSH_HOST + FILES_SSH_KEY (or FILES_ROOTS) in an older env file: which way files came.
  const filesWay = env.FILES_SSH_HOST && env.FILES_SSH_KEY ? 'ssh' : env.FILES_ROOTS ? 'local' : '';
  for (const k of connections.importEnv({ ...env, FILES_PROVIDER: filesWay })) connections.test(k).catch((e) => console.error(`connection ${k} test: ${e.message}`));
  // The agent's machine for the add-on readers below (each has its own key in the env file): their
  // own *_SSH_HOST, else the Agent's files connection's SSH login, else FILES_SSH_HOST.
  const agentHost = () => (connections.config('files')?.provider === 'ssh' ? connections.config('files').host : env.FILES_SSH_HOST);
  const agentCfg = connections.config(agentKey('main'));
  // The adapter's own add-ons (Hermes: step labels over ssh) default to the same agent machine.
  const agentEnv = { ...env, FILES_SSH_HOST: agentHost() || '' };
  // What every adapter is given besides its address and key: the connection's saved fields, the
  // data folder, the app's database (for its own small tables) and mcp(), the workspace's MCP
  // endpoint and this agent's own key. An adapter whose agent takes MCP servers through its API or
  // per run (joinsItself on its connection) uses mcp() so the owner never pastes a join instruction.
  // url is the app's address as people reach it; localUrl is this machine, for an agent run here.
  const listenHost = String(env.HOST || '127.0.0.1').trim();
  const localHost = ['', '0.0.0.0', '::'].includes(listenHost) ? '127.0.0.1' : listenHost.includes(':') ? `[${listenHost}]` : listenHost;
  const localMcp = `http://${localHost}:${Number(env.PORT || 3140)}/mcp`;
  const publicMcp = () => `${dropEndSlashes(String(names.baseUrl))}/mcp`;
  // The MCP key as it is now (a key replaced in Admin settings > Agents is used from then on); before
  // the key store is made further down, the one the app started with.
  const mcpKeyNow = () => {
    try {
      return agentKeys.mcp() || '';
    } catch {
      return secrets.mcpToken || '';
    }
  };
  const optionsFor = (cfg, token) => ({ connection: cfg || null, settings: cfg || null, dataDir, db, mcp: () => ({ url: publicMcp(), localUrl: localMcp, token: token() }) });
  // An adapter that adds the workspace's tools to its agent through the agent's own config API
  // (joinWorkspace): done when it is connected, on start and when its key changes.
  function joinItself(ad, opts, why) {
    if (!ad?.joinWorkspace) return;
    const m = opts.mcp();
    if (!m.token) return;
    ad.joinWorkspace({ url: m.url, name: 'techteamup', token: m.token }).then(
      () => console.log(`agent ${ad.name}: added the workspace's tools to it (${why})`),
      (e) => console.error(`agent ${ad.name}: could not add the workspace's tools to it (${why}): ${e.message}`),
    );
  }
  const mainOpts = optionsFor(agentCfg, mcpKeyNow);
  const mainAdapter = createAgent(agentCfg ? { ...agentEnv, AGENT: kind, AGENT_URL: agentCfg.url, AGENT_KEY: agentCfg.key } : { ...agentEnv, AGENT: kind }, mainOpts);
  console.log(agentCfg || env.AGENT_URL || env.HERMES_API_URL ? describeAgent(mainAdapter) : `agent: ${mainAdapter.name} (${mainAdapter.id}), not connected yet: connect it in the setup or Admin settings > Agents`);
  // A new address or key saved in Admin settings > Agents is used from the next call on.
  connections.onChange((key, cfg) => {
    if (key !== agentKey('main') || !cfg) return;
    mainAdapter.configure?.({ ...cfg, url: cfg.url, key: cfg.key });
    joinItself(mainAdapter, mainOpts, 'connected');
  });
  if (agentCfg) joinItself(mainAdapter, mainOpts, 'start');
  setMainAgentKind(db, mainAdapter.id);
  // Several agents (Admin settings > Agents > Add an agent): every other agent through its own adapter
  // and its own connection; the pool sends each task's calls to the agent that works it
  // (agents/pool.js). With only the main agent, every call goes straight to it as before.
  const adapter = createAgentPool({ db, main: mainAdapter, mainId: mainAgent(db).id });
  // Added agents of a kind that joins the workspace itself hold their own key here: only its hash is
  // stored, so each is given a new one when it is attached (on start and when it is connected).
  const ownKeys = new Map();
  const attached = new Map(); // agent id -> { made, opts }
  const agentsHub = {
    // Its connection's fields and live test come from its kind of adapter, as the main agent's do.
    define(a) {
      const k = a.kind || kind;
      if (AGENT_CONNECTIONS[k]) connections.define({ key: agentKey(a.key), name: a.name, gives: '', ...AGENT_CONNECTIONS[k] });
    },
    // Its own adapter, with its own address and key; nothing of the main agent's host add-ons.
    attach(a) {
      const cfg = connections.config(agentKey(a.key));
      const k = a.kind || kind;
      if (!cfg) {
        attached.delete(a.id);
        adapter.setAgent(a.id, null);
        return null;
      }
      if (joinsItself(k)) ownKeys.set(a.id, issueAgentKey(db, a.id));
      const opts = optionsFor(cfg, () => ownKeys.get(a.id) || '');
      // Its outages are logged under its own name, told apart from the main agent's.
      const made = createAgent({ ...agentEnv, AGENT: k, AGENT_URL: cfg.url, AGENT_KEY: cfg.key, LABEL_SSH_KEY: '', LABEL_SSH_HOST: '' }, { ...opts, ...(k === 'hermes' ? { agentName: a.name } : {}) });
      adapter.setAgent(a.id, made);
      attached.set(a.id, { made, opts });
      joinItself(made, opts, `${a.name}, attached`);
      return made;
    },
    // A new key for an added agent of a kind that joins itself: it is given straight to it, so
    // nothing is pasted (the others get it in the instruction shown on the page).
    keyIssued(a, key) {
      if (!joinsItself(a.kind || kind)) return;
      ownKeys.set(a.id, key);
      const at = attached.get(a.id);
      if (at) joinItself(at.made, at.opts, `${a.name}, new key`);
    },
    detach: (a) => {
      attached.delete(a.id);
      ownKeys.delete(a.id);
      adapter.setAgent(a.id, null);
    },
  };
  for (const a of listAgents(db)) {
    if (isMainAgent(a)) continue;
    agentsHub.define(a);
    agentsHub.attach(a);
    console.log(`agent ${a.name}: ${adapter.hasAgent(a.id) ? 'connected' : 'not connected yet'}${a.paused_at ? ', paused' : ''}`);
  }
  connections.onChange((key) => {
    const a = listAgents(db).find((x) => !isMainAgent(x) && agentKey(x.key) === key);
    if (a) agentsHub.attach(a);
  });
  // Freshly worded steps: the page showing that session refreshes (task, worker or routine run).
  const labelled = (sid) => {
    const t = db.prepare('SELECT id FROM tasks WHERE session_id = ?').get(sid);
    if (t) return tasks.changed(t.id);
    const m = String(sid).match(/^(claude_code|codex):(.+)$/);
    const w = m
      ? db.prepare('SELECT task_id FROM workers WHERE kind = ? AND source_id = ?').get(m[1], m[2])
      : db.prepare("SELECT task_id FROM workers WHERE (kind IN ('hermes_subagent', 'hermes_session') AND source_id = ?) OR (kind = 'process' AND run_session = ?)").get(sid, sid);
    if (w) return tasks.changed(w.task_id);
    const run = db.prepare('SELECT cron_job_id FROM cron_runs WHERE session_id = ?').get(sid);
    if (run) tasks.routinesChanged([run.cron_job_id]);
  };
  const labeller = createLabeller({ db, adapter, onLabelled: (sid) => labelled(sid), noAccount: () => aiReady.prompt() });
  // Telegram alerts: the bot from Connections; each person's chat from their My settings.
  const telegram = createTelegram({ token: () => connections.config('telegram')?.bot_token, chatId: () => readPrefs(db, null).telegram.chat });
  const baseUrl = () => names.baseUrl;
  // Word a task's new steps as soon as its run ends, so they are ready when the owner looks.
  let review = null;
  const onRunEnd = (taskId) => {
    review?.soon();
    const t = getTaskById(db, taskId);
    if (t?.session_id) labeller.request(t.session_id, `Task "${t.title}": ${t.brief}`, { brief: true });
    updateStrip({ db, adapter, files, workers, changed: tasks.changed }, t).catch((e) => console.error(`strip ${t?.ref}: ${e.message}`));
  };
  let workers = null;
  // Email: the 'Email' connection (alerts by email, Forgot password, invites).
  const mailer = createMailer({ settings: () => connections.config('email') });
  // Notifications in the phone apps go through the push relay (PUSH_RELAY_URL; 'off' = none).
  const relay = createRelay({ url: env.PUSH_RELAY_URL });
  console.log(relay.on ? `phone app notifications: through ${relay.url}` : 'phone app notifications: off (PUSH_RELAY_URL)');
  const notifier = createNotifier({ db, telegram, mailer, baseUrl, vapid: { ...secrets.vapid, subject: env.VAPID_SUBJECT }, relay });
  // A run that ends while helpers it just started are going is not "nothing running": look for them first.
  const workersRunning = async (taskId) => {
    if (!workers) return false;
    await workers.discover().catch(() => {});
    return workers.running(taskId).length > 0;
  };
  // Whether the agent has an AI account to work with (aiready.js): read from Admin settings > AI
  // accounts once that is made below.
  const aiReady = createAiReady({ db, log: console });
  // The same for each added agent the install's command serves (AGENT_COMMANDS_FOR).
  const aiAgents = new Map(commandAgents(env.AGENT_COMMANDS_FOR).map((key) => [key, { ready: createAiReady({ db, agent: key, log: console }), accounts: createAiAccounts({ command: env.AI_ACCOUNTS_COMMAND || '', agent: key, log: console }) }]));
  const aiReadyOf = (agentId) => aiAgents.get(agentById(db, agentId)?.key)?.ready || null;
  // UPDATING_FILE: there while whoever runs this server is updating it (src/tasks.js, updateLine).
  const updating = () => !!env.UPDATING_FILE && fs.existsSync(env.UPDATING_FILE);
  const tasks = createTaskService({ updating, aiReady, aiReadyOf, db, adapter, telegram, notifier, baseUrl, onRunEnd, workersRunning, slotsOn: env.RUN_SLOTS !== 'off', estimateSweepOn: env.ESTIMATE_SWEEP !== 'off', usage: () => usage?.peek() || null, onRunEvent: (taskId, ev) => workers?.fromEvent(taskId, ev), images: async (ids) => (await files.attachments(ids, names.baseUrl))?.images || [], errors });
  for (const [key, x] of aiAgents) {
    const id = () => listAgents(db).find((a) => a.key === key)?.id ?? -1;
    x.ready.onConnected(() => tasks.aiConnected(id()));
    x.ready.onRetry(() => tasks.aiRetry(id()));
  }
  // Urgent requests: pushed through the notifier; an answer no agent call collected goes to
  // its task's own session as the owner's message, which resumes the task.
  const urgent = createUrgent({ db, notifier, changed: () => tasks.hub.emit('any', { type: 'urgent' }), deliver: (task, text) => tasks.message(task.ref, text, { via: 'Urgent request', now: true }), report: (task, text) => tasks.note(task.ref, text, { source: 'Urgent action' }) });
  if (background) urgent.resume();
  const stripAt = new Map(); // a worker's new activity refreshes its task's strip, at most once a minute
  // Background process workers (by PID on the agent's host) are read through the host's read-only
  // process bridge (ttu_proc_serve.py) with its own key (PROCS_SSH_KEY; host defaults to FILES_SSH_HOST).
  const procsHost = env.PROCS_SSH_HOST || agentHost();
  workers = createWorkers({
    db,
    adapter,
    cronWaiting: (jobId) => !!tasks.slots?.routineWaiting(jobId),
    procs: procsHost && env.PROCS_SSH_KEY ? sshProcsReader({ host: procsHost, key: env.PROCS_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    procShow: procsHost && env.PROCS_SSH_KEY ? sshProcShow({ host: procsHost, key: env.PROCS_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    procUnit: procsHost && env.PROCS_SSH_KEY ? sshUnitReader({ host: procsHost, key: env.PROCS_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    // Hermes turns' heartbeats and declared progress files, through the same bridge.
    turns: procsHost && env.PROCS_SSH_KEY ? sshTurnsReader({ host: procsHost, key: env.PROCS_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    progressFiles: procsHost && env.PROCS_SSH_KEY ? sshProgressReader({ host: procsHost, key: env.PROCS_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    // Work came back for a task with nothing running: its session gets a turn (tasks.resumeForWorkers).
    onSettle: (taskId, info) => tasks.resumeForWorkers(taskId, info),
    onChange: (taskId) => {
      tasks.changed(taskId);
      if (Date.now() - (stripAt.get(taskId) || 0) < 60_000) return;
      stripAt.set(taskId, Date.now());
      updateStrip({ db, adapter, files, workers, changed: tasks.changed }, getTaskById(db, taskId)).catch(() => {});
    },
  });
  if (background) workers.start();
  // Jobs that repeat on a task: before the turns a restart cut are started again, as it checks those too.
  const repeats = createRepeats({ db, tasks, on: /^(on|1|true|yes)$/i.test(String(env.REPEATING_JOBS || '').trim()) });
  // The run slots: what held one before the restart holds it still, then the turns it cut start again.
  if (background) tasks.slots?.start();
  if (background) tasks.resume();
  if (background) repeats.startTimer();
  // Scheduled jobs: a quick look every 30s, a full sync when something moved (and every
  // 5 minutes regardless); each change refreshes the open routine pages and the tasks watching them.
  const cron = createCronSync({ db, adapter, onChange: (jobIds) => tasks.routinesChanged(jobIds) });
  // Routines come from the agent's scheduled jobs (the jobs capability); none without it.
  if (background && adapter.jobs) cron.start();
  // Every run on every agent with what it used, and other agents' routines: read from
  // the agents' host over ssh with its own read-only key (RUNS_SSH_KEY; host defaults to FILES_SSH_HOST).
  const runsHost = env.RUNS_SSH_HOST || agentHost();
  let liveSig = '';
  const runSync = runsHost && env.RUNS_SSH_KEY
    ? createRunSync({
        db,
        read: sshRunsReader({ host: runsHost, key: env.RUNS_SSH_KEY.replace(/^~/, os.homedir()) }),
        onChange: (jobIds, r) => {
          if (jobIds.length) tasks.routinesChanged(jobIds);
          // Routine runs became tasks or finished: every list refreshes.
          if (r?.runTasks) tasks.broadcast('task');
          // A routine run a Hermes restart cut off carries on in its own run task.
          tasks.carryOnCutRuns().catch((e) => console.error(`carry on cut runs: ${e.message}`));
          // Lists refresh when what is running changes (Runs and limits), not every minute.
          const sig = [...new Set(liveRuns(db).map((r) => r.owner_key))].sort().join(',');
          if (sig !== liveSig) {
            liveSig = sig;
            tasks.hub.emit('any', { type: 'runs' });
          }
        },
      })
    : null;
  if (background && runSync) runSync.start();
  // One periodic mechanism reviews all open tasks from their real live state.
  review = createReview({ db, tasks });
  if (background) review.start();
  tasks.hub.on('review_requested', () => review.soon());
  // Snoozes and delays end on the minute (and straight away after a restart, for any that ended while down).
  if (background) {
    const wake = () => {
      try {
        tasks.wakeSnoozed();
      } catch (e) {
        console.error(`snooze: ${e.message}`);
      }
      // Hold all work ends when its end time passes; then delays that have ended carry on.
      tasks.wakeHold().catch((e) => console.error(`hold: ${e.message}`)).finally(() => tasks.wakePaused().catch((e) => console.error(`delay: ${e.message}`)));
      // A stop its agent hasn't taken yet goes again.
      tasks.sweepStops().catch((e) => console.error(`stops: ${e.message}`));
      // Open-ended pauses whose hold check is due come back to the owner.
      tasks.wakeHolds().catch((e) => console.error(`hold check: ${e.message}`));
      // Routine notes held while a task was paused or had questions open go to it now.
      tasks.flushNotes().catch((e) => console.error(`notes: ${e.message}`));
      // Urgent requests out of time (a safety pass; each also has its own timer).
      urgent.expireDue();
      // Notifications for anything handled without an event (e.g. a snooze or delay ending) leave the tray.
      notifier.sweep();
    };
    wake();
    setInterval(wake, 60_000).unref();
  }
  // (files is made below; the ask only reaches it once a request comes in)
  const ask = createAsk({ db, adapter, baseUrl, tasks, attachments: (ids) => files.attachments(ids, names.baseUrl), claim: (ids, taskId, sentWith) => files.claim(ids, taskId, sentWith) });
  // The agents' keys: the MCP key and the helper key, either replaceable in Admin settings > Agents.
  const agentKeys = createAgentKeys({ dir: dataDir, db, mcp: secrets.mcpToken, urgent: env.URGENT_TOKEN || '', log: console });
  // Keys for the agent: AGENT_KEYS_DELIVER is the command that puts a key into the agent's settings (keyasks.js).
  const keyAsks = createKeyAsks({ db, deliver: env.AGENT_KEYS_DELIVER || '', agents: commandAgents(env.AGENT_COMMANDS_FOR), log: console });
  // AI accounts: AI_ACCOUNTS_COMMAND is the command that signs the agent in to Claude and ChatGPT (aiaccounts.js).
  const aiAccounts = createAiAccounts({ command: env.AI_ACCOUNTS_COMMAND || '', log: console });
  aiReady.use(aiAccounts);
  if (background) aiReady.start();
  for (const x of aiAgents.values()) {
    x.ready.use(x.accounts);
    if (background) x.ready.start();
  }
  // A replaced MCP key reaches an agent that joins the workspace itself at once.
  const reissue = agentKeys.reissue;
  agentKeys.reissue = async (which) => {
    const k = await reissue(which);
    if (which === 'mcp') joinItself(mainAdapter, mainOpts, 'new key');
    return k;
  };
  // Changes must come from the app's public address when one is set (scheme included).
  const auth = createAuth({ db, bearer: agentKeys.mcp, agentBearer: (t) => agentOfKey(db, t), runBearer: (t) => runKey(t), publicOrigin: () => (baseUrlOf(db, env).from === 'default' ? null : names.baseUrl) });
  // Files from where the assistant runs: the Agent's files connection (over SSH, or folders on this
  // machine when the app runs where the agent does).
  // The Agent's files connection, read at each use (it can change while the app runs); one fetcher
  // per setting, so the ssh connection it shares is kept between reads.
  let filesNow = { key: null, fetcher: null };
  const fetcher = () => {
    const cfg = connections.config('files');
    const key = JSON.stringify(cfg || null);
    if (key !== filesNow.key) filesNow = { key, fetcher: filesFetcherOf(cfg) };
    return filesNow.fetcher;
  };
  // Voice notes typed up: the 'Voice notes typed up' connection.
  const transcriber = createTranscriber({ db, settings: () => connections.config('transcribe') });
  // Files: FILES_DIR, else the checkout's data/files where an install already keeps them, else beside
  // the database (the container image and the install script keep the code read-only apart from data).
  const filesDir = env.FILES_DIR || [path.join(ROOT, 'data', 'files')].find((d) => fs.existsSync(d)) || path.join(dataDir, 'files');
  const files = createFiles({ db, dir: filesDir, fetcher, transcriber });
  // Uploads never sent, a day on, are deleted (files.js sweepUnsent): at start and every 15 minutes.
  if (background) {
    const sweepUploads = () => {
      try {
        const gone = files.sweepUnsent();
        if (gone) console.log(`unsent uploads deleted: ${gone}`);
      } catch (e) {
        console.error(`unsent uploads: ${e.message}`);
      }
    };
    sweepUploads();
    setInterval(sweepUploads, 15 * 60_000).unref();
    // Tasks deleted 30 days ago go for good.
    setInterval(() => tasks.purge(DELETED_DAYS), 60 * 60_000).unref();
  }
  // Linked Google files show their own names: asked of the agent's host over ssh with
  // its own read-only key (DOCNAMES_SSH_KEY; host defaults to FILES_SSH_HOST); YouTube titles
  // from YouTube itself. A task that showed a name not known yet refreshes when it lands.
  const docNamesHost = env.DOCNAMES_SSH_HOST || agentHost();
  const linkNames = createLinkNames({
    db,
    drive: docNamesHost && env.DOCNAMES_SSH_KEY ? sshDriveNames({ host: docNamesHost, key: env.DOCNAMES_SSH_KEY.replace(/^~/, os.homedir()) }) : null,
    youtube: youtubeNames(),
    onChange: (taskIds) => taskIds.forEach((id) => tasks.changed(id)),
  });
  // A voice note typed up after its message went shows its words in the thread as they arrive.
  // An answer saved while its voice note was being typed up gets the words now.
  transcriber.onChange = (taskId, fileId) => {
    tasks.changed(taskId);
    if (fileId) tasks.voiceTyped(fileId, files.lineFor(fileId, names.baseUrl)).catch((e) => console.error(`voice answer ${fileId}: ${e.message}`));
    // A message whose wait for this note ran out gets its words now.
    if (fileId) voiceSends.typed(fileId).catch((e) => console.error(`voice send ${fileId}: ${e.message}`));
  };
  // Messages with a voice note are written down at once and go when its words are ready.
  const voiceSends = createVoiceSends({ db, tasks, files, baseUrl, onChange: (taskId) => tasks.changed(taskId) });
  if (background) console.log(`voice notes being typed up again: ${transcriber.resume()}`);
  // Typed up while the app was stopping: those answers get their words now.
  // Held when the app last stopped: sent now (their notes are being typed up again above).
  if (background) voiceSends.recover().then((n) => console.log(`voice messages resumed: ${n}`)).catch((e) => console.error(`voice messages: ${e.message}`));
  if (background) tasks.voiceSweep((id) => files.row(id), (id) => files.lineFor(id, names.baseUrl)).catch((e) => console.error(`voice answers: ${e.message}`));
  // Asks still being answered when the app last stopped (a release restart) are watched again.
  if (background) console.log(`asks resumed: ${ask.resume()}`);
  if (background && files.enabled) {
    // Cards whose strip may be out of date, once at start (one task at a time): never worked out,
    // or the task changed since. After that each run keeps it current. (Every task's whole history
    // on every restart was hundreds of heavy reads from the assistant each release.)
    (async () => {
      for (const { id } of db.prepare('SELECT id FROM tasks WHERE strip_at IS NULL OR updated_at > strip_at ORDER BY updated_at DESC').all()) {
        await updateStrip({ db, adapter, files, workers, changed: tasks.changed }, getTaskById(db, id)).catch((e) => console.error(`strip ${id}: ${e.message}`));
      }
      console.log(`strips: ${db.prepare('SELECT COUNT(*) n FROM tasks WHERE recent_files IS NOT NULL').get().n} tasks with images`);
    })();
  }
  // Model usage for the indicator above Account: read from the agent's host over ssh with its
  // own read-only key (USAGE_SSH_KEY; host defaults to FILES_SSH_HOST).
  const usageHost = env.USAGE_SSH_HOST || agentHost();
  const usage = createUsage({ read: usageHost && env.USAGE_SSH_KEY ? sshUsageReader({ host: usageHost, key: env.USAGE_SSH_KEY.replace(/^~/, os.homedir()) }) : null });
  // Token usage per call from the host's usage ledger, with its own read-only key (LEDGER_SSH_KEY;
  // host defaults to FILES_SSH_HOST): the Usage page.
  const ledgerHost = env.LEDGER_SSH_HOST || agentHost();
  const tokens = createTokenUse({ db, read: ledgerHost && env.LEDGER_SSH_KEY ? sshLedgerReader({ host: ledgerHost, key: env.LEDGER_SSH_KEY.replace(/^~/, os.homedir()) }) : null });
  if (background) tokens.start();
  // Feedback tab: filed under FEEDBACK_BRAND (and FEEDBACK_PROJECT); unset = no tab.
  // Send later: messages held until their time, sent then (and any that fell due while down, at start).
  const later = createLater({
    db,
    ask,
    tasks,
    attachments: (ids) => files.attachments(ids, names.baseUrl),
    claim: (ids, taskId) => files.claim(ids, taskId),
    discard: (id) => files.discard(id),
    onChange: (kind, taskId) => (kind === 'message' && taskId ? tasks.changed(taskId) : tasks.hub.emit('any', { type: 'later' })),
  });
  if (background) later.start();
  // A tapped yes waits a few seconds, with Undo, before it starts anything. One left waiting by a restart still goes.
  const heldYes = createHeldYes({ db, send: { answer: answerSender({ db, tasks }) }, onChange: (r) => r.task_id && tasks.changed(r.task_id) });
  tasks.heldYesBy(heldYes);
  const feedback = createAppFeedback({ db, tasks, files, baseUrl, brand: env.FEEDBACK_BRAND || '', project: env.FEEDBACK_PROJECT || '' });
  // Help & feedback to the TechTeamUp project (HELP_RELAY_URL; 'off' = no button).
  // HELP_PRIVATE without the socket has nobody to read it: no button then, never GitHub instead.
  const nobodyReads = wantsPrivate(env.HELP_PRIVATE) && !env.OPERATOR_SOCKET;
  if (nobodyReads) console.error('HELP_PRIVATE needs OPERATOR_SOCKET: Help & feedback is off');
  const help = createHelp({ db, adapter, files, relayUrl: nobodyReads ? 'off' : env.HELP_RELAY_URL ?? DEFAULT_RELAY, version, baseUrl, names, keepPrivate: wantsPrivate(env.HELP_PRIVATE) && !!env.OPERATOR_SOCKET });
  if (background) help.resume();
  // Voice calls with the assistant: the app's own voice service beside it.
  const voice = createVoice({ db, tasks, adapter, auth, settings: () => connections.config('voice') });
  // The call socket is listened for only while voice calls are set up (voice.js refresh).
  connections.onChange((key) => key === 'voice' && voice.refresh());
  v.setCalls(() => voice.on);
  // Add-ons that read the agent's own machine over ssh, each with its own key in the env file: shown
  // (on or off) at the foot of Admin settings > Connections, so an admin can see they exist.
  const addons = [
    ['Model usage left', 'USAGE_SSH_KEY', 'The usage figure above Account.', !!usage?.enabled],
    ['Every run on the agent\'s machine', 'RUNS_SSH_KEY', 'Runs and limits (the cog on Tasks), with runs that belong to no task.', !!runSync],
    ['Usage ledger', 'LEDGER_SSH_KEY', 'The Usage page: tokens and cost per call.', !!(ledgerHost && env.LEDGER_SSH_KEY)],
    ['Background processes', 'PROCS_SSH_KEY', 'Whether a long command attached to a task is still running.', !!(procsHost && env.PROCS_SSH_KEY)],
    ['Google file names', 'DOCNAMES_SSH_KEY', 'The real names on Google Docs and Sheets links in tasks.', !!(docNamesHost && env.DOCNAMES_SSH_KEY)],
    ['Lean step labels', 'LABEL_SSH_KEY', 'Steps worded through a lighter call, using fewer tokens.', !!(agentEnv.LABEL_SSH_HOST || agentEnv.FILES_SSH_HOST) && !!env.LABEL_SSH_KEY],
  ].map(([name, key, what, on]) => ({ name, key, what, on }));
  // The approvals record, a line at a time beside the database, for a copy kept off this server
  // (APPROVALS_LOG names another place; "off" writes none).
  const approvalsFile = env.APPROVALS_LOG || path.join(dataDir, 'approvals.jsonl');
  const gateShip = approvalsFile === 'off' ? null : recordFile(db, approvalsFile);
  const browserGate = browserGates(env);
  const outGate = outGates(env);
  const systems = createSystems({ command: env.CONNECT_COMMAND || '', agents: commandAgents(env.AGENT_COMMANDS_FOR) });
  const whatsapp = createWhatsApp({ db, url: env.WHATSAPP_READER_URL || '', key: env.WHATSAPP_READER_KEY || '' });
  if (background && whatsapp.on) {
    whatsapp.tidy();
    setInterval(() => whatsapp.tidy(), 60 * 60_000).unref();
  }
  const knows = startKnows({ db, tasks, ask, files, adapter, baseUrl });
  const app = createApp({ aiEach: /^(on|1|true|yes)$/i.test(String(env.AI_ACCOUNTS_EACH || '').trim()), diskCopy: () => walSync.copy(), operatorLogins: String(env.OPERATOR_LOGINS || '').toLowerCase().split(/[\s,]+/).filter(Boolean), systems, whatsapp, browserGate, outGate, gateShip, gateBox: createSecretBox(master.key), trustProxy: env.TRUST_PROXY, voice, voiceSends, db, tasks, adapter, labeller, ask, later, repeats, heldYes, workers, notifier, auth, files, linkNames, errors, usage, tokens, feedback, runSync, urgent, agentKeys, keyAsks, aiAccounts, aiAgents, mailer, addons, version, stalls, connections, help, relay, knows, setup: { dataDir, addressFixed: address.from === 'env', joinHelp: AGENT_CONNECTIONS[kind]?.joinHelp || null, agentsHub, kind, kindFromEnv: !!String(env.AGENT || '').trim(), restart: supervised(env) ? () => process.kill(process.pid, 'SIGTERM') : null } });
  if (background) heldYes.start();
  // Any line of the record the copy missed last time.
  gateShip?.().catch((e) => console.error(`approvals log: not copied at start: ${e.message}`));
  // Heavy libraries are loaded now, before the stall watch starts: loaded later by the first job that
  // needs them, their synchronous file reads froze the app's thread for over a second after each release.
  await loadSharp().catch((e) => console.error(`image library not loaded: ${e.message}`));
  if (kind === 'claude-code') await loadClaudeSdk().catch((e) => console.error(e.message));
  const server = listen(app, port, host, () => {
    console.log(`techteamup ${version} on ${host}:${port}`);
    stalls.start();
    // A new install: the one-time link that creates the owner's login (firstrun.js).
    const code = setupCode(db, { dir: dataDir });
    if (code) console.log(setupLogLine({ baseUrl: names.baseUrl, file: path.join(dataDir, 'setup-code') }));
  });
  voice.attach(server);
  const operator = env.OPERATOR_SOCKET ? operatorSocket({ file: env.OPERATOR_SOCKET, errors, agents: () => agentsHeard(db), help: help.private ? help : null, changed: () => tasks.broadcast?.('errors') }) : null;
  const shutdown = () => {
    // First: programs killed by this stop (ssh bridge calls, the AI accounts command) are the restart, not faults.
    markStopping();
    stoppingDb = true;
    // A debugger left attached (a live profile) makes Node wait for it to disconnect before it can
    // exit, so a release restart hung 90 s until systemd killed it: close it first.
    closeInspector();
    stalls.stop();
    aiReady.stop();
    voice.stop();
    voiceSends.stop();
    transcriber.stop();
    tasks.stop();
    workers.stop();
    cron.stop();
    runSync?.stop();
    review.stop();
    ask.stop();
    later.stop();
    heldYes.stop();
    repeats.stopTimer();
    tokens.stop();
    operator?.close();
    // With the database in memory the app's connection is never closed (walsync.js, stop).
    const end = () => walSync.stop().finally(() => {
      if (!ram) db.close();
      process.exit(0);
    });
    server.close(end);
    setTimeout(ram ? end : () => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Closes the inspector if one is open (kill -USR1 opens it); never throws.
export function closeInspector(insp = inspector) {
  try {
    if (!insp.url()) return false;
    insp.close();
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
