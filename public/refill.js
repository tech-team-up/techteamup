// A settings form the server refused comes back as it was typed, with the reason beside its button. The
// server draws the page again from what is saved, with the message at the top: on a long page that was out
// of sight, under an empty form. What was typed is kept in this tab only until the next page has loaded,
// and passwords and keys are never kept. A form saved lands on its card, which says so.
//
// A form marked with what its card held when the page opened (`was`, src/samecard.js) is not refilled: it
// may have been refused because someone else changed it, and typing over that is the reader's own choice.
const KEY = 'ttu-typed';
const SKIP = new Set(['password', 'hidden', 'file', 'submit', 'button']);
const inUse = (e) => e.name && !e.disabled && !SKIP.has(e.type);
const settingsForm = (f) => f instanceof HTMLFormElement && f.method === 'post' && !!f.closest('.set-form, .setup-page, .admin-page');
const path = (f) => new URL(f.action, location.href).pathname;

// On window, after every handler that sends a form without leaving the page.
addEventListener('submit', (e) => {
  if (e.defaultPrevented || !settingsForm(e.target)) return;
  const f = e.target;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ path: path(f), said: f.dataset.said || '', own: !!f.elements.was, fields: [...f.elements].filter(inUse).map((x) => [x.name, x.type, x.value, x.checked === true]) }));
  } catch {
    // storage unavailable: the page comes back as the server drew it
  }
});

function refill(f, fields) {
  const left = [...fields];
  // Twice: a choice (which provider) shows and switches on the boxes that go with it.
  for (const pass of ['select-one', '']) {
    for (const x of [...f.elements].filter(inUse)) {
      if (pass && x.type !== pass) continue;
      const tick = x.type === 'checkbox' || x.type === 'radio';
      const i = left.findIndex(([n, t, v]) => n === x.name && t === x.type && (!tick || v === x.value));
      if (i < 0) continue;
      const [[, , value, checked]] = left.splice(i, 1);
      if (tick) x.checked = checked;
      else x.value = value;
      x.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
}

export function bringBack() {
  let kept;
  try {
    kept = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    sessionStorage.removeItem(KEY);
  } catch {
    return;
  }
  if (!kept) return;
  const msg = document.querySelector('.admin-page .set-msg, .set-form .set-msg, .setup-page .set-msg');
  const f = [...document.forms].find((x) => settingsForm(x) && path(x) === kept.path);
  if (msg?.classList.contains('set-err')) {
    if (!f) return;
    if (!kept.own) refill(f, kept.fields);
    for (let d = f.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
    const by = [...f.querySelectorAll('button')].filter((b) => b.type === 'submit').at(-1);
    (by?.closest('.set-acts') || by || f.lastElementChild)?.before(msg);
    msg.scrollIntoView({ block: 'center' });
    // A password is never kept: the cursor waits in its box.
    [...f.elements].find((x) => x.type === 'password' && !x.disabled && x.required && !x.value)?.focus({ preventScroll: true });
    return;
  }
  // Saved, and the page opened at the card it is about.
  const card = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1)));
  if (!card) return;
  const said = msg || Object.assign(document.createElement('p'), { className: 'set-msg set-ok', textContent: kept.said || 'Saved.' });
  said.setAttribute('role', 'status');
  const h = card.querySelector('.svc-head, .ai-head, h2');
  if (h) h.after(said);
  else card.prepend(said);
  card.scrollIntoView({ block: 'start' });
}
