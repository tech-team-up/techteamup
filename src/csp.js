// The app pages' Content-Security-Policy. Scripts run only from the app itself ('self') and the one
// inline script each page has (the theme boot, views.js themeBoot), which carries this
// response's own random nonce, so markup that ever slipped past escaping could not run a script.
// No plugins, no <base> elsewhere, forms post only to the app, and no other site may frame it (the app
// frames its own pages during a voice call, public/call.js, so its own origin may).
// Served files (/files) set their own, stricter policy.
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

export const newNonce = () => crypto.randomBytes(16).toString('base64');
// Images only from the app itself (and data:/blob: for previews it makes in the page), plus
// YouTube's own thumbnails for video links: a picture another site serves never loads by itself,
// so nobody learns when or from where a page was read. Outside pictures show as links.
export const IMG_SRC = "img-src 'self' data: blob: https://i.ytimg.com";
// What the app's pages may use of the browser: the microphone, for the app itself only (voice notes
// and calls); no camera, location, payments or USB for the app or anything it ever shows.
export const PERMISSIONS_POLICY = 'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)';
// A page on another site that the app opens (or that opens the app) gets no handle on its window.
export const OPENER_POLICY = 'same-origin';
export const pagePolicy = (nonce) => `script-src 'self' 'nonce-${nonce}'; ${IMG_SRC}; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`;

// Runs the rest of the request with its nonce, and sets the header that allows it.
export function cspMiddleware(req, res, next) {
  const nonce = newNonce();
  res.setHeader('Content-Security-Policy', pagePolicy(nonce));
  store.run({ nonce }, next);
}

// This response's nonce, for an inline script the app writes itself ('' outside a request).
export const scriptNonce = () => store.getStore()?.nonce || '';
export const nonceAttr = () => {
  const n = scriptNonce();
  return n ? ` nonce="${n}"` : '';
};
