// Passwords sent over plain http from the internet: the login and setup pages say so (views.js
// plainHttpWarning). The app keeps listening on every address by default (like n8n and Open WebUI)
// so a new install can be opened from another machine; this is the nudge to put HTTPS in front
// before it is used from outside (https://techteamup.com/docs/security/#https).
import net from 'node:net';

// Addresses that never cross the internet: this machine, private networks (RFC 1918, IPv6 unique
// local), link-local, and the shared range Tailscale and carrier NAT use (traffic there is the
// tailnet's own, encrypted).
const local = new net.BlockList();
local.addSubnet('127.0.0.0', 8, 'ipv4');
local.addSubnet('10.0.0.0', 8, 'ipv4');
local.addSubnet('172.16.0.0', 12, 'ipv4');
local.addSubnet('192.168.0.0', 16, 'ipv4');
local.addSubnet('169.254.0.0', 16, 'ipv4');
local.addSubnet('100.64.0.0', 10, 'ipv4');
local.addAddress('::1', 'ipv6');
local.addSubnet('fc00::', 7, 'ipv6');
local.addSubnet('fe80::', 10, 'ipv6');

export function localAddress(ip) {
  let a = String(ip || '').trim();
  if (!a) return true; // unknown: not worth a warning
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) a = mapped[1];
  const kind = net.isIP(a);
  if (!kind) return true;
  return local.check(a, kind === 4 ? 'ipv4' : 'ipv6');
}

// True when this request came over plain http (as the app or its trusted proxy saw it) from an
// address on the internet: whatever is typed on the page crosses the internet unencrypted.
export const plainHttpFromOutside = (req) => req.protocol === 'http' && !localAddress(req.ip);
