// Cookie names for this install.
//
// Browsers keep cookies per host name, not per port, so two installs on one host name
// (https://host and https://host:8443) would share them: signing in to one would sign the
// owner out of the other. An install whose public URL (APP_BASE_URL) has its own port adds
// that port to every cookie name; an install on the standard port keeps the plain names, so
// nobody is signed out by this. The page scripts do the same from location.port.
import { names } from './names.js';

export function portSuffix(baseUrl) {
  try {
    const port = new URL(String(baseUrl || '')).port;
    return port ? `_${port}` : '';
  } catch {
    return '';
  }
}

export const cookieName = (base) => `${base}${portSuffix(names.baseUrl)}`;

// The Secure flag, unless the app's own address is plain http (a new install opened at
// http://server:3140 before HTTPS is put in front): browsers drop a Secure cookie sent over http
// from anywhere but localhost, so signing in would silently fail there.
export const secureAttr = () => (/^http:\/\//i.test(String(names.baseUrl || '')) ? '' : ' Secure;');
