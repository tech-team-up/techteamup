// Admin settings > Logo and colours: the page (branding.js holds the logo and colours themselves).
import { asset, esc } from './views.js';
import { brandLogo, hasLogo, LOGO_ACCEPT } from './branding.js';
import { brandTones } from '../public/brandcolours.js';

const vars = (o) => Object.entries(o).map(([k, v]) => `${k}:${v}`).join(';');
// What the colours come out as, in light and in dark whichever this device is in; public/branding.js draws
// them again as a colour is picked. The two pills show what a brand never changes.
const preview = (name, cls, tones) => `<div class="look-prev ${cls}" data-look="${cls === 'in-dark' ? 'dark' : 'light'}" style="${vars(tones)}" role="img" aria-label="How it looks in ${name}"><i></i>
      <span class="look-nav">Tasks</span>
      <span class="look-mine"><b>You</b>Can you send the quote today?</span>
      <span class="look-row"><span class="btn primary">Send</span><span class="look-link">Open the quote</span></span>
      <span class="look-row"><span class="pill s-needs_you"><i></i>Needs you</span><span class="pill s-working"><i></i>Working</span></span></div>`;
const colour = (name, label, note, value, shown) => `<label class="set-field">${label}<span class="look-col"><input type="color" value="${esc(value || shown)}" data-look-pick="${name}" aria-label="${label}, pick"><input type="text" name="${name}" value="${esc(value || '')}" placeholder="${name === 'main' ? '#1D4ED8' : 'Same as the main colour'}" maxlength="24" autocomplete="off" autocapitalize="off" spellcheck="false" data-look-code></span><span class="set-note">${note}</span></label>`;

export function brandPage({ main, second, logo }) {
  const tones = brandTones({ main, second });
  const on = (v) => `--logo-bg:${v || 'transparent'}`;
  return `<section class="set-card" id="logo">
    <h2 class="sec-h">Logo</h2>
    ${hasLogo() ? `<div class="look-shown"><div class="in-light" style="${on(logo.light)}">${brandLogo({ height: 56, alt: 'Your logo in light mode' })}</div><div class="in-dark" style="${on(logo.dark)}">${brandLogo({ height: 56, alt: 'Your logo in dark mode' })}</div></div>` : ''}
    <p class="set-note">Shown at the top of the app, on the sign-in page and in emails. SVG, PNG, JPG or WebP, up to 5 MB.</p>
    <p class="set-msg set-err" role="alert" data-look-err hidden></p>
    <div class="set-acts"><label class="btn ${hasLogo() ? 'secondary' : 'primary'} look-pick"><span>${hasLogo() ? 'Change the logo' : 'Choose a logo'}</span><input type="file" accept="${LOGO_ACCEPT}" data-look-file></label>${hasLogo() ? '<button class="btn secondary" form="logo-off">Remove it</button>' : ''}</div>
    <form method="post" action="/admin/look/logo/remove" id="logo-off" data-confirm="Remove your logo? The app shows TechTeamUp's again." hidden></form>
  </section>
  <form method="post" action="/admin/look/colours" class="set-card" id="colours">
    <h2 class="sec-h">Colours</h2>
    <div class="look-cols">${colour('main', 'Main colour', 'Buttons and links.', main, '#06748a')}${colour('second', 'Second colour (optional)', 'Highlights and your own messages.', second, main || '#07b2d0')}</div>
    <div class="look-prevs">${preview('light mode', 'in-light', tones.light)}${preview('dark mode', 'in-dark', tones.dark)}</div>
    <p class="set-note">Words that would be hard to read in your colour show in a lighter or darker shade of it.</p>
    <div class="set-acts"><button class="btn primary">Save colours</button>${main || second ? '<button class="btn secondary" name="reset" value="1">Use TechTeamUp\'s colours</button>' : ''}</div>
  </form>
  <script type="module" src="${asset('branding.js')}"></script>`;
}
