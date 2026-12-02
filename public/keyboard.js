// Keeps the phone keyboard up when Chrome's spelling pop-up is closed.
//
// On Android, tapping a misspelt or autocorrected word in a text box opens Chrome's own
// suggestions pop-up. While it is open, the next tap anywhere (in the box, on the keyboard)
// or Back only closes the pop-up, and Chrome closes the keyboard with it: the box stays
// focused, the cursor sits where it was, and it takes another tap to get the keyboard back.
// A plain text box with no script at all does the same (Chrome 145-158, Gboard), and none of
// that last tap reaches the page.
//
// What the page can see: a tap in a box, then, with no typing in between, the keyboard
// closing while the box is still focused. That is put right by taking the focus off the box
// and back (which opens the keyboard again), with the cursor and any selection kept. The tap
// counts whether the keyboard was up or not: on an Android phone the tap that opens the
// pop-up is often the one that brings the keyboard up too. Closing the
// keyboard after typing (Back, the keyboard's own down arrow) is left alone, and it is done at
// most once per tap, so a second Back always closes it. Android only: it is Chrome on Android's
// fault, and an iPhone's Done must simply close the keyboard.
// Self-contained: the same file can be used as it is in any of our web apps.
(function () {
  'use strict';
  var vv = window.visualViewport;
  if (!vv || !window.matchMedia || !matchMedia('(pointer: coarse)').matches || !/Android/i.test(navigator.userAgent)) return;
  var FIELD = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url]';
  var full = vv.height; // the tallest the visible area has been: no keyboard
  var last = vv.height;
  var width = innerWidth;
  var armed = null; // { el, at }: a tap in a box, with no typing since

  document.addEventListener('pointerdown', function (e) {
    var el = e.target && e.target.closest ? e.target.closest(FIELD) : null;
    armed = el && !el.disabled && !el.readOnly ? { el: el, at: Date.now() } : null;
  }, true);
  // Anything typed or sent after the tap means the keyboard was in use: a later close is the owner's.
  ['beforeinput', 'keydown', 'submit'].forEach(function (n) {
    document.addEventListener(n, function () { armed = null; }, true);
  });
  // The box itself losing the focus ends it (another box losing it as this one is tapped does not).
  document.addEventListener('focusout', function (e) { if (armed && e.target === armed.el) armed = null; }, true);
  addEventListener('resize', function () {
    // Turning the phone: the visible area starts again.
    if (innerWidth !== width) { width = innerWidth; full = vv.height; last = vv.height; armed = null; }
  });
  vv.addEventListener('resize', function () {
    var h = vv.height;
    var grew = h - last;
    last = h;
    if (h > full) full = h;
    var tap = armed;
    if (!tap || grew < 150 || h < full - 60) return;
    armed = null;
    var el = tap.el;
    if (document.activeElement !== el || Date.now() - tap.at > 8000 || document.visibilityState !== 'visible') return;
    var start = el.selectionStart;
    var end = el.selectionEnd;
    var dir = el.selectionDirection;
    el.dataset.keyboardBack = '1'; // the box is being given back its keyboard, not left
    el.blur();
    el.focus({ preventScroll: true });
    try { el.setSelectionRange(start, end, dir || 'none'); } catch { /* a box without a caret */ }
    delete el.dataset.keyboardBack;
  });
})();
