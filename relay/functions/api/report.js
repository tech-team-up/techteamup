// The TechTeamUp feedback relay: reports from the Help & feedback button of any TechTeamUp install
// (src/help.js) are posted to the project on GitHub with the project's own GitHub App, so no install
// holds a GitHub token. Runs as a Cloudflare Pages function (relay/README.md).
//
// POST /api/report {kind: problem|idea|question, title, body, version}
//   problem  -> an issue labelled bug + from-app (the Bug report form's sections)
//   idea     -> a post in Discussions > Ideas, labelled from-app
//   question -> a post in Discussions > Q&A, labelled from-app
// Answers {url, number} or {error}. Private details are taken out again here (src/scrub.js) before
// anything is posted, whatever the install sent.
//
// Secrets (Pages > Settings > Variables, encrypted): GITHUB_APP_ID, GITHUB_INSTALLATION_ID,
// GITHUB_APP_KEY (the app's private key, PKCS#8 PEM). Plain: GITHUB_REPO (owner/name).
import { scrub } from '../../../src/scrub.js';

const KINDS = { problem: 'Bug report', idea: 'Ideas', question: 'Q&A' };
const LABEL = 'from-app';
const PER_IP_HOUR = 6;
const ALL_HOUR = 40;

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let tokenCache = null; // { token, until }
let repoCache = null; // { id, categories: {name: id}, labelId }

async function appJwt(env) {
  const pem = String(env.GITHUB_APP_KEY).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64url(enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(env.GITHUB_APP_ID) })));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claims}`));
  return `${head}.${claims}.${b64url(sig)}`;
}

async function gh(env, method, path, body, auth) {
  const r = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${auth || (await installationToken(env))}`, accept: 'application/vnd.github+json', 'user-agent': 'techteamup-feedback-relay', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(`GitHub ${method} ${path} answered ${r.status}: ${JSON.stringify(j.errors || j.message || j).slice(0, 300)}`);
  return j;
}

async function installationToken(env) {
  if (tokenCache && tokenCache.until > Date.now() + 60_000) return tokenCache.token;
  const j = await gh(env, 'POST', `/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`, null, await appJwt(env));
  tokenCache = { token: j.token, until: Date.parse(j.expires_at) };
  return j.token;
}

const graphql = (env, query, variables) => gh(env, 'POST', '/graphql', { query, variables }).then((j) => j.data);

async function repo(env) {
  if (repoCache) return repoCache;
  const [owner, name] = String(env.GITHUB_REPO || 'tech-team-up/techteamup').split('/');
  const d = await graphql(env, 'query($o:String!,$n:String!,$l:String!){repository(owner:$o,name:$n){id discussionCategories(first:25){nodes{id name}} label(name:$l){id}}}', { o: owner, n: name, l: LABEL });
  repoCache = { owner, name, id: d.repository.id, labelId: d.repository.label?.id || null, categories: Object.fromEntries(d.repository.discussionCategories.nodes.map((c) => [c.name, c.id])) };
  return repoCache;
}

// Rate limits: per address (this data centre's cache, good enough to stop a loop) and across every
// install (how many from-app posts GitHub already has from the last hour).
async function overLimit(env, ip) {
  const cache = caches.default;
  const key = new Request(`https://relay.invalid/rl/${encodeURIComponent(ip)}/${Math.floor(Date.now() / 3_600_000)}`);
  const hit = await cache.match(key);
  const n = hit ? Number(await hit.text()) || 0 : 0;
  if (n >= PER_IP_HOUR) return 'Too many reports from your address in the last hour. Try again later.';
  await cache.put(key, new Response(String(n + 1), { headers: { 'cache-control': 'max-age=3600' } }));
  const r = await repo(env);
  const since = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19);
  const q = `repo:${r.owner}/${r.name} label:${LABEL} created:>${since}`;
  const d = await graphql(env, 'query($a:String!,$b:String!){a:search(query:$a,type:ISSUE,first:1){issueCount} b:search(query:$b,type:DISCUSSION,first:1){discussionCount}}', { a: q, b: q });
  if (d.a.issueCount + d.b.discussionCount >= ALL_HOUR) return 'The TechTeamUp team has had a lot of reports in the last hour. Try again later.';
  return null;
}

// The same report sent twice (a retry after a lost answer) gets the first post back.
async function dedupeKey(kind, title, body) {
  const h = await crypto.subtle.digest('SHA-256', enc.encode(`${kind}\n${title}\n${body}`));
  return new Request(`https://relay.invalid/dup/${b64url(h)}`);
}

export async function onRequestPost({ request, env }) {
  let b;
  try {
    b = await request.json();
  } catch {
    return json(400, { error: 'Send the report as JSON.' });
  }
  const kind = KINDS[b?.kind] ? b.kind : null;
  if (!kind) return json(422, { error: 'kind must be problem, idea or question.' });
  const version = String(b.version || '').replace(/[^\w.+-]/g, '').slice(0, 40);
  const title = scrub(String(b.title || '').replace(/\s+/g, ' ').trim()).slice(0, 120);
  const text = scrub(String(b.body || '').replace(/\r/g, '').trim());
  if (title.length < 3 || text.length < 3) return json(422, { error: 'The report needs a title and some words.' });
  if (text.length > 8000) return json(422, { error: 'The report is too long (8,000 characters at most).' });
  if (!env.GITHUB_APP_KEY || !env.GITHUB_APP_ID || !env.GITHUB_INSTALLATION_ID) return json(503, { error: 'The feedback service is not set up yet.' });
  try {
    const dup = await dedupeKey(kind, title, text);
    const seen = await caches.default.match(dup);
    if (seen) return json(200, await seen.json());
    const why = await overLimit(env, request.headers.get('cf-connecting-ip') || 'unknown');
    if (why) return json(429, { error: why });
    const body = `${text}\n\n---\n_Sent from the Help & feedback button in TechTeamUp${version ? ` ${version}` : ''}, written up by the sender's agent. Private details are taken out before it is posted._`;
    const r = await repo(env);
    let out;
    if (kind === 'problem') {
      const j = await gh(env, 'POST', `/repos/${r.owner}/${r.name}/issues`, { title, body, labels: ['bug', LABEL] });
      out = { url: j.html_url, number: j.number, type: 'issue' };
    } else {
      const cat = r.categories[KINDS[kind]];
      if (!cat) throw new Error(`no ${KINDS[kind]} discussion category`);
      const d = await graphql(env, 'mutation($r:ID!,$c:ID!,$t:String!,$b:String!){createDiscussion(input:{repositoryId:$r,categoryId:$c,title:$t,body:$b}){discussion{id url number}}}', { r: r.id, c: cat, t: title, b: body });
      const disc = d.createDiscussion.discussion;
      if (r.labelId) await graphql(env, 'mutation($i:ID!,$l:[ID!]!){addLabelsToLabelable(input:{labelableId:$i,labelIds:$l}){clientMutationId}}', { i: disc.id, l: [r.labelId] }).catch(() => {});
      out = { url: disc.url, number: disc.number, type: 'discussion' };
    }
    await caches.default.put(dup, new Response(JSON.stringify(out), { headers: { 'cache-control': 'max-age=86400', 'content-type': 'application/json' } }));
    return json(201, out);
  } catch (e) {
    console.error(e.stack || e.message);
    return json(502, { error: 'GitHub could not take the report just now. Try again in a minute.' });
  }
}

export const onRequestOptions = () => new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' } });
export const onRequestGet = () => json(405, { error: 'POST a report here. See https://github.com/tech-team-up/techteamup/tree/main/relay' });
