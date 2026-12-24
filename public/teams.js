// Teams: the pop-ups (who can see a task, who an ask is for) and the people picker on a team's page.
const $ = (s, el = document) => el.querySelector(s);

// A pop-up sits by its button; on a phone it is a sheet from the bottom (app.css).
document.addEventListener('toggle', (e) => {
  const p = e.target;
  if (e.newState !== 'open' || !p.matches?.('.tm-pop, .tm-to-menu')) return;
  const b = $(`[popovertarget="${p.id}"]`).getBoundingClientRect();
  const w = p.offsetWidth;
  p.style.left = `${Math.max(12, p.matches('.tm-pop') ? b.right - w : Math.min(b.left, innerWidth - w - 12))}px`;
  if (p.matches('.tm-to-menu')) {
    p.style.top = 'auto';
    p.style.bottom = `${innerHeight - b.top + 10}px`;
  } else p.style.top = `${b.bottom + 6}px`;
}, true);

// The team chosen shows on the Ask box, with how many people will see it.
function showChosen(d) {
  const r = $('input[name=team]:checked', d);
  if (!r) return;
  d.dataset.chosen = '';
  const o = r.closest('.tm-to-o');
  const small = document.createElement('small');
  // A workspace only you are in has nobody to keep it from, so there the switch is not shown.
  $('.tm-only', d).hidden = 'alone' in r.dataset;
  small.textContent = $('input[name=private]', d).checked ? 'Only you' : $('small', o).textContent;
  $('.tm-to-l', d).replaceChildren($('.ws-icon', o).cloneNode(true), $('b', o).cloneNode(true), small);
}
document.addEventListener('change', (e) => {
  const m = e.target.closest?.('.tm-to-menu');
  if (m) {
    // Private starts as that workspace has it, unless the person has just set it themselves.
    const p = $('input[name=private]', m.closest('.tm-to'));
    if (!('set' in p.dataset)) p.checked = 'own' in e.target.dataset;
    showChosen(m.closest('.tm-to'));
    m.hidePopover();
    $('form.ask textarea')?.focus();
  }
  if (e.target.matches?.('.tm-only input')) {
    e.target.dataset.set = '';
    showChosen(e.target.closest('.tm-to'));
  }
  // Who sees a workspace decides which assistant it starts on, until the person picks one themselves (whosees.js).
  const assist = e.target.form?.querySelector('[data-assist]');
  if (assist && e.target.name === 'agent') assist.dataset.set = '';
  else if (assist && !('set' in assist.dataset) && e.target.name === 'who') {
    const want = e.target.value === 'owners' ? 'main' : assist.dataset.staff;
    for (const r of assist.querySelectorAll('input[name=agent]')) r.checked = r.value === want;
  }
  // Adding someone to a team: they join the list, and Save keeps it.
  if (e.target.matches?.('.tm-addp select') && e.target.value) {
    const o = e.target.selectedOptions[0];
    const li = document.createElement('li');
    const input = Object.assign(document.createElement('input'), { type: 'hidden', name: 'people', value: o.value });
    const x = Object.assign(document.createElement('button'), { type: 'button', textContent: '×', ariaLabel: `Remove ${o.textContent}` });
    x.dataset.out = '';
    li.append(input, o.textContent, x);
    e.target.closest('li').before(li);
    o.remove();
    e.target.value = '';
  }
});
document.addEventListener('click', (e) => {
  const x = e.target.closest?.('.tm-people [data-out]');
  if (!x) return;
  const li = x.closest('li');
  const sel = $('.tm-addp select', li.parentElement);
  sel.append(new Option(li.textContent.replace('×', '').trim(), $('input', li).value));
  li.remove();
  sel.focus();
});

// Nothing is sent before it is known who it is for.
const waits = () => {
  const d = $('form.ask .tm-to');
  return d && !('chosen' in d.dataset) ? d : null;
};
document.addEventListener('submit', (e) => {
  if (!e.target.matches?.('form.ask')) return;
  if (waits()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    return $('#tm-to-pop').showPopover();
  }
}, true);
// Private is for the one ask, sent now or held for later: the next starts as the workspace has it.
document.addEventListener('ask-taken', () => {
  const d = $('form.ask .tm-to');
  if (!d) return;
  const p = $('input[name=private]', d);
  delete p.dataset.set;
  p.checked = 'own' in ($('input[name=team]:checked', d)?.dataset || {});
  showChosen(d);
});
