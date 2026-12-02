// The quick setup after a new install (firstrun.js has the state, server.js the routes).
// First the owner's login, on a page of its own (nobody is signed in yet), then three short
// steps inside the app, each one skippable and open again later from Admin settings: connect the
// agent, choose where alerts go, and join the agent to the workspace with one pasted instruction.
import { asset, connectionCard, copyBox, esc, plainHttpWarning, themeBoot } from './views.js';
import { names } from './names.js';
import { appClock, zoned } from './clock.js';

const shell = (title, body) => `<!doctype html>
<html lang="en"><head>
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

function agentStep({ agent, conn, done }) {
  const card = conn
    ? connectionCard({ ...conn, name: 'Connection', gives: 'TechTeamUp talks to your agent through its own API. Nothing is installed in the agent.' }, { action: '/setup/agent', people: '' })
    : '<section class="set-card"><p class="set-note">This agent is set up in the server\'s env file: its adapter has no connection settings here.</p></section>';
  const name = agent
    ? `<form method="post" action="/setup/agent/name" class="set-card setup-name"><h3 class="sec-h">Its name</h3><label class="set-field">What do you call your agent?<input name="name" value="${esc(agent.name)}" maxlength="40" required autocomplete="off"><span class="set-note">How the app shows it, e.g. "${esc(agent.name)} is on it".</span></label><div class="set-acts"><button class="btn secondary">Save the name</button></div></form>`
    : '';
  return `<h2 class="setup-h">Connect your agent</h2>
  <p class="setup-lead">The agent does the work on every task. ${done ? 'It is connected and answering.' : 'Connect it now, or skip and do it later in Admin settings > Agents. Work you add before then waits for it.'}</p>
  ${card}${name}
  <div class="setup-acts">${done ? next('agent') : skip('agent')}</div>`;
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

function joinStep({ instruction, joinedAt, agentName }) {
  const when = joinedAt ? `${zoned({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(joinedAt))} ${appClock.label}` : '';
  return `<h2 class="setup-h">Join your agent to the workspace</h2>
  <p class="setup-lead">Copy this and send it to ${esc(agentName || 'your agent')} in your usual chat with it. It tells the agent where the workspace is and how to check it can see it. The key in it is a secret, so send it only to your agent.</p>
  ${copyBox(instruction, 'Instruction for your agent')}
  <p class="setup-joined" data-joined="${joinedAt ? '1' : ''}" role="status">${joinedAt ? `<span class="pill h-ok"><i></i>Joined</span> Your agent first reached the workspace ${esc(when)}.` : '<span class="pill h-needs"><i></i>Waiting</span> This changes as soon as your agent reaches the workspace.'}</p>
  <form method="post" action="/setup/done" class="setup-acts"><button class="btn primary">Go to my tasks</button></form>`;
}

export function setupWizard({ step, state, agent, conn, telegram, chat, pushOn, secure, instruction, ok = '', error = '' }) {
  const done = state.steps;
  const body = step === 'agent' ? agentStep({ agent, conn, done: done.agent })
    : step === 'alerts' ? alertsStep({ telegram, chat, done: done.alerts, pushOn, secure })
      : joinStep({ instruction, joinedAt: state.joinedAt, agentName: agent?.name });
  const msg = error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ok ? `<p class="set-msg set-ok" role="status">${esc(ok)}</p>` : '';
  return `<div class="widepage setup-page"><h1 class="headline">Quick setup</h1>
  <p class="setup-sub">Hello ${esc(names.owner || 'there')}. Your login is ready, and three short steps are left. Skip any of them and come back here later from Admin settings.</p>
  ${stepNav(step, done)}${msg}
  <div class="setup-body">${body}</div></div>
  <script type="module" src="${asset('setup.js')}"></script>`;
}
