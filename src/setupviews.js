// The quick setup after a new install (firstrun.js has the state, server.js the routes).
// First the owner's login, on a page of its own (nobody is signed in yet), then three short
// steps inside the app, each one skippable and open again later from Admin settings: connect the
// agent, choose where alerts go, and join the agent to the workspace with one pasted instruction.
import { asset, connectionCard, copyBox, esc, plainHttpWarning, themeBoot } from './views.js';
import { names } from './names.js';
import { appClock, zoned } from './clock.js';

const shell = (title, body) => `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
${themeBoot()}
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · TechTeamUp</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/static/brand/ttu-icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="stylesheet" href="${asset('app.css')}">
</head><body class="p-login p-setup">
<main class="login setup-first">
  <img class="login-logo only-light" src="/static/brand/ttu-logo-reversed.svg" alt="TechTeamUp" width="200">
  <img class="login-logo only-dark" src="/static/brand/ttu-logo-dark.svg" alt="TechTeamUp" width="200">
  ${body}
</main>
</body></html>`;

// Step 1, before anyone can sign in: the owner's login. The address field is filled from the
// browser (public/setup.js) unless the server's env file fixes it.
export function setupOwnerPage({ code, error = '', values = {}, address = '', addressFixed = false, plain = false }) {
  const addr = addressFixed
    ? ''
    : `<label>This app's address<input name="address" type="url" value="${esc(values.address || '')}" placeholder="${esc(address)}" data-origin autocomplete="off" spellcheck="false"><span class="set-note">Used in links in alerts and by your agent. Filled in from this browser. Change it if people reach the app at another address.</span><span class="setup-warn" data-loopback hidden>Only this machine can use that address. If you open the app from other devices, or your agent runs on another machine, give the address they reach it at.</span></label>`;
  return shell('Set up', `<div class="setup-intro"><h1>Welcome to TechTeamUp</h1><p>Create your admin login. Then connect your agent and choose where alerts go, or skip those and come back to them later.</p></div>
  ${plainHttpWarning(plain)}
  <form method="post" action="/setup" class="login-form">
    <input type="hidden" name="code" value="${esc(code)}">
    <label>Your name<input name="name" value="${esc(values.name || '')}" autocomplete="name" maxlength="80" required autofocus></label>
    <label>Email<input name="email" type="email" value="${esc(values.email || '')}" autocomplete="username" required></label>
    <label>Password<input name="password" type="password" autocomplete="new-password" minlength="12" required><span class="set-note">At least 12 characters.</span></label>
    ${addr}
    ${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ''}
    <button class="btn primary">Create my login</button>
  </form>
  <script type="module" src="${asset('setup.js')}"></script>`);
}

// The setup link opened from another site: one hop from this site, so the browser sends the setup
// cookie (SameSite=Strict) it was just given. No script: a plain refresh, with a link as well.
export const setupHop = () => shell('Set up', '<meta http-equiv="refresh" content="0;url=/setup"><div class="setup-intro"><h1>Opening the setup</h1><p><a href="/setup">Carry on</a></p></div>');

// No owner yet, and no (or a wrong) setup code: where to find the link.
export function setupCodePage({ dataDir, wrong = false, plain = false }) {
  return shell('Set up', `<div class="setup-intro"><h1>Open your setup link</h1>
  <p>${wrong ? 'That setup link has an old or mistyped code. ' : ''}A new TechTeamUp is set up from the link it printed when it started, which has a one-time code in it.</p>
  <ul class="setup-where">
    <li>Installed with the install script: it printed the link at the end. Run it again to see it.</li>
    <li>Running in Docker: <code>docker compose exec techteamup cat /data/setup-code</code> shows the code; open this page's address with <code>?code=</code> and the code after it.</li>
    <li>On the server itself the code is in <code>${esc(dataDir)}/setup-code</code>. The app's log (<code>journalctl --user -u techteamup</code> or <code>docker compose logs techteamup</code>) names that file but never shows the code.</li>
  </ul></div>
  ${plainHttpWarning(plain)}`);
}

const STEPS = [
  ['owner', 'Your login'],
  ['agent', 'Your agent'],
  ['alerts', 'Alerts'],
  ['join', 'Join'],
];
export const SETUP_STEPS = STEPS.map(([k]) => k);

const stepNav = (step, done) => `<ol class="setup-steps">${STEPS.map(([k, l], i) => {
  const cls = `${k === step ? 'on' : ''}${done[k] ? ' done' : ''}`.trim();
  const inner = `<span class="setup-n" aria-hidden="true">${done[k] ? '&#10003;' : i + 1}</span><span>${esc(l)}</span>`;
  return `<li${cls ? ` class="${cls}"` : ''}>${k === 'owner' ? `<span class="setup-s">${inner}</span>` : `<a class="setup-s" href="/setup?step=${k}"${k === step ? ' aria-current="step"' : ''}>${inner}</a>`}</li>`;
}).join('')}</ol>`;

const nextOf = (step) => SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1] || null;
const skip = (step) => {
  const n = nextOf(step);
  return n ? `<a class="btn link" href="/setup?step=${n}">Skip for now</a>` : '';
};
const next = (step, label = 'Next') => {
  const n = nextOf(step);
  return n ? `<a class="btn primary" href="/setup?step=${n}">${esc(label)}</a>` : '';
};

// Which agent: asked first, when the app has adapters for more than one. Picking another kind
// restarts the app on it (server.js switchKind), so it is its own small form per choice.
function kindPicker({ kinds, kind, action, picked = true }) {
  if (!kinds || kinds.length < 2) return '';
  const row = (k) => `<li class="kind-row"><span class="kind-body"><span class="kind-name">${esc(k.name)}${k.by ? ` <span class="kind-by">${k.by === 'open source' ? 'open source' : `by ${esc(k.by)}`}</span>` : ''}</span><span class="set-note">${esc(k.blurb)} <a href="${esc(k.docs)}" target="_blank" rel="noopener">How to set it up</a></span></span><form method="post" action="${esc(action)}"><input type="hidden" name="kind" value="${esc(k.id)}"><button class="btn secondary">Use ${esc(k.name)}</button></form></li>`;
  // Once chosen, the choice folds to one line so the connection form comes straight after it.
  if (picked && kind) {
    const others = kinds.filter((k) => k.id !== kind.id);
    return `<section class="set-card setup-kinds"><div class="svc-head"><h3 class="sec-h">You use ${esc(kind.name)}</h3><span class="pill h-ok"><i></i>Chosen</span></div><details class="kind-other"><summary class="btn link">Use another agent</summary><ul class="kind-list">${others.map(row).join('')}</ul></details></section>`;
  }
  return `<section class="set-card setup-kinds"><h3 class="sec-h">Which agent do you use?</h3><p class="set-note">TechTeamUp works with any of these. Not sure? A Claude plan works with Claude Code and a ChatGPT plan works with Codex, and OpenCode has free models that need no account.</p><ul class="kind-list">${kinds.map(row).join('')}</ul></section>`;
}

function agentStep({ agent, conn, done, kinds, kind, picked = true }) {
  const what = kind?.name || 'your agent';
  // Nothing to connect until the owner has said which agent they use.
  const choose = kinds?.length > 1 && !picked;
  const card = choose ? '' : conn
    ? connectionCard({ ...conn, name: `Connect ${what}`, docs: conn.docs || kind?.docs || '', gives: conn.gives || (conn.local ? `TechTeamUp runs ${what} on this machine for each task, through its makers' own software for programs.` : `TechTeamUp works with ${what} through its own API. Nothing is installed in it.`) }, { action: '/setup/agent', people: '' })
    : '<section class="set-card"><p class="set-note">This agent is set up in the server\'s env file: its adapter has no connection settings here.</p></section>';
  const name = agent && !choose
    ? `<form method="post" action="/setup/agent/name" class="set-card setup-name"><h3 class="sec-h">Its name</h3><label class="set-field">What do you call your agent?<input name="name" value="${esc(agent.name)}" maxlength="40" required autocomplete="off"><span class="set-note">How the app shows it, e.g. "${esc(agent.name)} is on it".</span></label><div class="set-acts"><button class="btn secondary">Save the name</button></div></form>`
    : '';
  return `<h2 class="setup-h">Connect your agent</h2>
  <p class="setup-lead">The agent does the work on every task. ${done ? 'It is connected and answering.' : choose ? 'Pick the one you use, then connect it. You can also skip this and do it later in Admin settings > Agents.' : 'Connect it now, or skip and do it later in Admin settings > Agents. Work you add before then waits for it.'}</p>
  ${kindPicker({ kinds, kind, action: '/setup/agent/kind', picked: !choose })}${card}${name}
  <div class="setup-acts">${done ? next('agent') : skip('agent')}</div>`;
}

// Shown while the app restarts on another kind of agent (setup.js waits for it, then carries on).
export function switchingPage({ name, next: to, started, restarts }) {
  return restarts
    ? `<div class="widepage setup-page"><h1 class="headline">Switching to ${esc(name)}</h1><section class="set-card setup-switch" data-restart="${esc(String(started))}" data-next="${esc(to)}" role="status"><p class="setup-lead">TechTeamUp is restarting to work with ${esc(name)}. This takes a few seconds and the page carries on by itself.</p><p class="set-note setup-switch-slow" hidden>Still restarting. If this stays here for more than a minute, check the app's service is running, then <a href="${esc(to)}">carry on</a>.</p></section></div>
  <script type="module" src="${asset('setup.js')}"></script>`
    : `<div class="widepage setup-page"><h1 class="headline">${esc(name)} is chosen</h1><section class="set-card"><p class="setup-lead">Restart TechTeamUp to switch to ${esc(name)}: stop it and start it again. Run as a service (systemd or Docker) it restarts by itself.</p><p><a class="btn primary" href="${esc(to)}">Carry on</a></p></section></div>`;
}

function alertsStep({ telegram, chat, done, pushOn, secure }) {
  const tgOn = telegram?.on && telegram?.test_ok !== false;
  return `<h2 class="setup-h">Choose where alerts go</h2>
  <p class="setup-lead">When a task needs you, or is ready for your review, you get an alert. Pick one or more. ${done ? 'Alerts are set up.' : ''}</p>
  <section class="set-card setup-choice"><div class="svc-head"><h3 class="sec-h">App notifications</h3>${pushOn ? '<span class="pill h-ok"><i></i>On for a device</span>' : ''}</div>
    <p class="set-note">On this computer or phone. On a phone, add the app to your home screen first for the best results.${secure ? '' : ' Browsers only allow these on a secure (https) address or on localhost, so put the app behind HTTPS to use them from other devices.'}</p>
    <div class="push-cta setup-push" hidden><button type="button" class="btn secondary">Turn on notifications on this device</button></div>
    <p class="set-note setup-push-none" hidden>Notifications are on for this device, or this browser can't show them here.</p>
  </section>
  <section class="set-card setup-choice"><div class="svc-head"><h3 class="sec-h">Telegram</h3>${tgOn ? '<span class="pill h-ok"><i></i>Connected</span>' : ''}</div>
    <p class="set-note">Alerts as messages from your own Telegram bot. Make one with @BotFather and paste its token. For your chat ID, message @userinfobot and copy the number it replies with, then message your bot once so it can reach you.</p>
    <form method="post" action="/setup/telegram" class="svc-form">
      <label class="set-field">Bot token<input name="bot_token" type="password" autocomplete="new-password" placeholder="${tgOn ? '••••••••' : '123456789:ABC...'}"${tgOn ? '' : ' required'} spellcheck="false">${tgOn ? '<span class="svc-saved">Saved (hidden). Leave blank to keep it.</span>' : ''}</label>
      <label class="set-field">Your chat ID<input name="chat" inputmode="numeric" value="${esc(chat || '')}" placeholder="123456789" required autocomplete="off"></label>
      <div class="set-acts"><button class="btn secondary">Test and save</button><span class="set-note">A test message is sent first. Nothing is saved unless it arrives.</span></div>
    </form>
  </section>
  <section class="set-card setup-choice"><div class="svc-head"><h3 class="sec-h">Only in the app</h3></div>
    <p class="set-note">No notifications. What needs you waits in Tasks, under Needs you.</p>
    <form method="post" action="/setup/alerts"><button class="btn secondary">Just use the app</button></form>
  </section>
  <p class="set-note">Each person sets their own alerts and quiet hours later, in Account > My settings.</p>
  <div class="setup-acts">${done ? next('alerts') : skip('alerts')}</div>`;
}

function joinStep({ instruction, joinedAt, agentName, selfJoin }) {
  const when = joinedAt ? `${zoned({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(joinedAt))} ${appClock.label}` : '';
  if (selfJoin) {
    return `<h2 class="setup-h">Your agent and the workspace</h2>
  <p class="setup-lead">Nothing to send. TechTeamUp gives ${esc(agentName || 'your agent')} the workspace's tools itself, every time it works on a task.</p>
  <p class="setup-joined" data-joined="1" role="status">${joinedAt ? `<span class="pill h-ok"><i></i>Working</span> ${esc(agentName || 'Your agent')} first used the workspace ${esc(when)}.` : `<span class="pill h-ok"><i></i>Ready</span> Add your first task and ${esc(agentName || 'your agent')} starts on it.`}</p>
  <form method="post" action="/setup/done" class="setup-acts"><button class="btn primary">Go to my tasks</button></form>`;
  }
  return `<h2 class="setup-h">Join your agent to the workspace</h2>
  <p class="setup-lead">Copy this and send it to ${esc(agentName || 'your agent')} in your usual chat with it. It tells the agent where the workspace is and how to check it can see it. The key in it is a secret, so send it only to your agent.</p>
  ${copyBox(instruction, 'Instruction for your agent')}
  <p class="setup-joined" data-joined="${joinedAt ? '1' : ''}" role="status">${joinedAt ? `<span class="pill h-ok"><i></i>Joined</span> Your agent first reached the workspace ${esc(when)}.` : '<span class="pill h-needs"><i></i>Waiting</span> This changes as soon as your agent reaches the workspace.'}</p>
  <form method="post" action="/setup/done" class="setup-acts"><button class="btn primary">Go to my tasks</button></form>`;
}

export function setupWizard({ step, state, agent, conn, kinds = [], kind = null, picked = true, selfJoin = false, telegram, chat, pushOn, secure, instruction, ok = '', error = '' }) {
  const done = state.steps;
  const left = ['agent', 'alerts', 'join'].filter((k) => !done[k]).length;
  const body = step === 'agent' ? agentStep({ agent, conn, done: done.agent, kinds, kind, picked })
    : step === 'alerts' ? alertsStep({ telegram, chat, done: done.alerts, pushOn, secure })
      : joinStep({ instruction, joinedAt: state.joinedAt, agentName: agent?.name, selfJoin });
  const msg = error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ok ? `<p class="set-msg set-ok" role="status">${esc(ok)}</p>` : '';
  return `<div class="widepage setup-page"><h1 class="headline">Quick setup</h1>
  <p class="setup-sub">Hello ${esc(names.owner || 'there')}. ${left ? `Your login is ready, and ${left === 1 ? 'one short step is' : `${['', 'one', 'two', 'three'][left] || left} short steps are`} left. Skip any of them and come back here later from Admin settings.` : 'Everything is set up. You can change any of it here or in Admin settings.'}</p>
  ${stepNav(step, done)}${msg}
  <div class="setup-body">${body}</div></div>
  <script type="module" src="${asset('setup.js')}"></script>`;
}
