// Whose what is kept in this browser is. Words not sent yet, files attached to them, recordings and the Ask box's
// cards stay on the device, and one device can have several people: each thing is kept under the person whose page it
// was written on (data-me on the page), and nobody else's page reads or sends it. Without accounts there is one
// person, and the keys are as they were.
const html = document.documentElement;
const HERE = 'here'; // whose page was last drawn in this browser; 'nobody' once the sign-in page shows (src/views.js signedOut)
const here = () => {
  try {
    return localStorage.getItem(HERE);
  } catch {
    return null; // storage unavailable: nothing is kept either
  }
};
// A page drawn for the last person can come up again: the browser's own copy on Back, or, with no connection, one kept
// for opening offline (data-kept, public/sw.js). It is out of sight from the start (src/views.js notTheirs) and
// belongs to nobody: nothing of theirs is put in it and nothing goes from it. Back's is asked for again.
const theirs = !!html.dataset.me && !!here() && here() !== html.dataset.me;
const kept = theirs && 'kept' in html.dataset;
const copy = kept || (theirs && performance.getEntriesByType('navigation')[0]?.type === 'back_forward');
const again = () => {
  html.style.visibility = 'hidden';
  location.replace(location.pathname + location.search); // not reload(): that puts back what was typed in its boxes
};
// It waits to be asked: doing it by itself when the connection is back could take over the page being opened next.
if (kept) {
  const p = document.createElement('p');
  p.className = 'kept-off';
  p.append('You’re offline. Try this page again once you’re connected. ', Object.assign(document.createElement('button'), { type: 'button', textContent: 'Try again', onclick: again }));
  document.body.append(p);
  addEventListener('pageshow', (e) => e.persisted && again());
} else if (copy) again();
export const ME = copy ? 'nobody' : html.dataset.me || '';
export const mineKey = (k) => (ME ? `${k}@${ME}` : k);

// --- Somebody else signs in here while a page of the last person's is still open ------------------------
// That page would go on showing the last person's words, and keep what the next one types as theirs. It is drawn
// again, for whoever is signed in now, as soon as another tab says so or it is come back to.
if (ME && !copy) {
  try {
    const was = here();
    // What this tab remembers for itself (the last search, the way back) was the last person's.
    const tab = sessionStorage.getItem(HERE);
    if ((tab ?? was ?? ME) !== ME) sessionStorage.clear();
    sessionStorage.setItem(HERE, ME);
    if (was !== ME) localStorage.setItem(HERE, ME);
  } catch {
    // storage unavailable: nothing is kept either
  }
  const check = () => {
    try {
      if (!here() || here() === ME) return;
      // Once in ten seconds: offline, a page kept for opening offline can come back as the last person's.
      if (Date.now() - Number(sessionStorage.getItem('here-at') || 0) < 10_000) return;
      sessionStorage.setItem('here-at', String(Date.now()));
      again();
    } catch {
      // storage unavailable
    }
  };
  addEventListener('storage', (e) => e.key === HERE && check());
  addEventListener('pageshow', (e) => e.persisted && check());
  document.addEventListener('visibilitychange', () => document.hidden || check());
}

// --- Kept before they had a person on them ---------------------------------------------------------------
// Shown to nobody unless they are known to be this person's. data-signed says how long ago they signed in here, or
// 'all' when nobody else has an account: a thing made since then, in this browser, is theirs. The time is counted
// back on this device's own clock, which is the one that stamped it.
const signed = copy ? '' : html.dataset.signed || ''; // on a hidden page nothing is known to be anybody's
const all = signed === 'all';
const since = all ? 0 : signed === '' ? Infinity : Date.now() - Number(signed);
export const wasMine = (at) => all || Number(at) >= since;
export const OLD_MS = 30 * 86400_000;

const list = (k) => {
  try {
    const l = JSON.parse(localStorage.getItem(k) || '[]');
    return Array.isArray(l) ? l.filter(Boolean) : [];
  } catch {
    return [];
  }
};
function claim() {
  const cards = list('asks');
  if (cards.length) {
    const mine = list(mineKey('asks'));
    const ours = cards.filter((c) => wasMine(c.started) && !mine.some((m) => m.id === c.id));
    if (ours.length) localStorage.setItem(mineKey('asks'), JSON.stringify([...ours, ...mine]));
    const rest = cards.filter((c) => !wasMine(c.started) && c.started > Date.now() - OLD_MS);
    if (rest.length) localStorage.setItem('asks', JSON.stringify(rest));
    else localStorage.removeItem('asks');
  }
  // Drafts carry no time, so with several people nobody can say whose one is. It goes, and the page says that.
  for (const k of Object.keys(localStorage).filter((x) => /^(draft|qdraft|qdraft-for):[^@]+$/.test(x))) {
    const files = k.endsWith(':files') && k.slice(0, -6);
    const to = files ? `${mineKey(files)}:files` : mineKey(k);
    const has = localStorage.getItem(to);
    const old = localStorage.getItem(k);
    if (!all) localStorage.setItem('old-drafts', '1');
    else if (!has) localStorage.setItem(to, old);
    else if (files) localStorage.setItem(to, JSON.stringify([...list(to), ...list(k)]));
    else if (!k.startsWith('qdraft-for:') && has !== old) localStorage.setItem(to, `${has}\n\n${old}`);
    localStorage.removeItem(k);
  }
}
if (ME && signed) {
  try {
    claim();
  } catch {
    // storage full or unavailable: what is there stays, and is asked about again on the next page
  }
}
// True once after a draft was let go.
export function draftsLetGo() {
  try {
    const was = localStorage.getItem('old-drafts') === '1';
    localStorage.removeItem('old-drafts');
    return was;
  } catch {
    return false;
  }
}
