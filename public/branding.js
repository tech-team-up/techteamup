// Admin settings > Logo and colours: the picker and the code follow each other, the preview follows both, and
// a chosen logo goes straight up.
import { brandTones, readColour } from './brandcolours.js';

const form = document.getElementById('colours');
const code = (name) => form.querySelector(`[name="${name}"]`);
const pick = (name) => form.querySelector(`[data-look-pick="${name}"]`);
const NAMES = ['main', 'second'];

function draw() {
  const [main, second] = NAMES.map((n) => readColour(code(n).value));
  // A blank box shows what is used instead, as its hint says.
  pick('main').value = main || '#06748a';
  pick('second').value = second || main || '#06748a';
  const tones = brandTones({ main, second });
  for (const box of form.querySelectorAll('[data-look]')) {
    box.removeAttribute('style');
    for (const [k, v] of Object.entries(tones[box.dataset.look])) box.style.setProperty(k, v);
  }
}
for (const n of NAMES) {
  pick(n).addEventListener('input', () => {
    code(n).value = pick(n).value;
    draw();
  });
  for (const on of ['input', 'change']) code(n).addEventListener(on, draw);
}

const file = document.querySelector('[data-look-file]');
const err = document.querySelector('[data-look-err]');
const label = file.previousElementSibling;
const words = label.textContent;
file.addEventListener('change', async () => {
  const f = file.files[0];
  if (!f) return;
  err.hidden = true;
  file.disabled = true;
  label.textContent = 'Saving…';
  let why;
  try {
    if (f.size > 5 * 1024 * 1024) why = 'That file is over 5 MB. Use a smaller one.';
    else {
      const res = await fetch('/admin/look/logo', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' }, body: f });
      if (res.ok) {
        location.assign(`/admin/look?saved=logo&t=${Date.now()}#logo`);
        return;
      }
      why = (await res.json().catch(() => null))?.error || "The logo didn't save. Try again.";
    }
  } catch {
    why = "The logo didn't save: no connection. Try again.";
  }
  err.textContent = why;
  err.hidden = false;
  file.disabled = false;
  file.value = '';
  label.textContent = words;
});
