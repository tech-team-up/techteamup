/**
 * External links open in a new tab (a house rule).
 *
 * Every link to another website gets target="_blank" rel="noopener noreferrer"; links to this app, its subdomains
 * and the brand's own domains stay in the same tab. Installed once per page, it handles every <a> on
 * the page as it appears: hard-coded links, components, rich text, report blocks and anything a user typed, so a
 * new screen can't drift. Loaded by app.js on every signed-in page. A link can opt out with data-same-tab, and download links are left alone.
 */

/** Public suffixes with two labels that we meet in links (enough to find a registrable domain). */
const TWO_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'sch.uk', 'nhs.uk', 'police.uk',
  'ts.net', 'com.au', 'net.au', 'org.au', 'gov.au', 'co.nz', 'org.nz', 'co.za', 'com.br', 'co.jp', 'com.cn', 'co.in', 'com.mx',
]);

/** The registrable domain of a host name: app.example.co.uk -> example.co.uk. */
export function siteOf(host) {
  const h = host.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!h.includes('.') || /^\d+(\.\d+){3}$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.');
  const last2 = parts.slice(-2).join('.');
  return parts.length >= 3 && TWO_LABEL_SUFFIXES.has(last2) ? parts.slice(-3).join('.') : last2;
}

/** True when href points at another website (absolute or protocol-relative http(s) to a site not in ownSites). */
export function isExternalHref(href, ownSites) {
  const m = /^\s*(?:https?:)?\/\/([^/?#\s]+)/i.exec(href || '');
  if (!m) return false; // relative, #anchor, mailto:, tel:, blob:, data:
  const host = m[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '');
  return !ownSites.map(siteOf).includes(siteOf(host));
}

/** Sets target/rel on one link when it goes to another website. Returns true when it is external. */
export function applyExternalLink(a, ownSites) {
  if (a.hasAttribute('data-same-tab') || a.hasAttribute('download')) return false;
  if (!isExternalHref(a.getAttribute('href') || '', ownSites)) return false;
  if (a.getAttribute('target') !== '_blank') a.setAttribute('target', '_blank');
  const rel = new Set((a.getAttribute('rel') || '').split(/\s+/).filter(Boolean).map((r) => r.toLowerCase()));
  if (!rel.has('noopener') || !rel.has('noreferrer')) {
    rel.add('noopener'); rel.add('noreferrer');
    a.setAttribute('rel', [...rel].join(' '));
  }
  return true;
}

/** Every external link inside root (and root itself) opens in a new tab. */
export function applyExternalLinks(root, ownSites) {
  if (root.tagName === 'A') applyExternalLink(root, ownSites);
  root.querySelectorAll?.('a[href]').forEach((a) => applyExternalLink(a, ownSites));
}

/** Watches the page for good: links added later or whose href changes are handled as they appear. */
export function installExternalLinks(brandDomains, doc = document) {
  const ownSites = [doc.location?.hostname || '', ...brandDomains].filter(Boolean);
  applyExternalLinks(doc, ownSites);
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') applyExternalLink(r.target, ownSites);
      else r.addedNodes.forEach((n) => { if (n.nodeType === 1) applyExternalLinks(n, ownSites); });
    }
  });
  observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['href'] });
  return () => observer.disconnect();
}
