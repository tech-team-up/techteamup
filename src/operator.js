// A door for whoever runs the server, not for people signed in or agents: a socket file (OPERATOR_SOCKET)
// that only the app's own user and root can open, which the file's permissions decide. A host that looks
// after installs closes entries in the app's error log here, since with teams on the agents' account key may
// not (mcp.js commonGate) and nothing outside the app writes to its database. No setting, no socket.
//   POST /errors/mark {ids, status, note}  ->  {errors: [{id, status, note}], not_found: [id]}, as stored after
//   GET /agents  ->  {up, agents: [{key, heard}]}: seconds this app has run, and seconds since each agent last
//                    got an answer from the workspace's tools (null: not since this start)
//   GET /help        ->  {reports: [{id, kind, words, page, device, at, name, email, picture, version}]}: private
//                        Help & feedback reports waiting for an answer (HELP_PRIVATE, src/help.js). One the person has
//                        written on since also has reply (the id of the last of it), parts [{id, words}] (each thing
//                        not answered yet; id null: the report itself) and earlier [{from, words, at}]
//   GET /help/picture/<id>  ->  the picture sent with one (picture: true), as a JPEG
//   POST /help/answer {id, answer, reply}  ->  {id, answer}, as stored after; it shows on that person's own page for it.
//                        reply: as GET /help gave it. Refused when they have written again since
import fs from 'node:fs';
import http from 'node:http';

export function operatorSocket({ file, errors, agents = () => [], help = null, changed = () => {}, log = console }) {
  const answer = (res, code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(`${JSON.stringify(body)}\n`);
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/agents') return answer(res, 200, { up: Math.round(process.uptime()), agents: agents() });
      if (help && req.method === 'GET' && req.url === '/help') return answer(res, 200, { reports: help.inbox() });
      const pic = help && req.method === 'GET' && /^\/help\/picture\/(\d+)$/.exec(req.url);
      if (pic) {
        const jpeg = help.inboxPicture(pic[1]);
        return jpeg ? res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpeg) : answer(res, 404, { refused: 'That report has no picture.' });
      }
      const answering = help && req.url === '/help/answer';
      if (req.method !== 'POST' || !(answering || req.url === '/errors/mark')) return answer(res, 404, { refused: 'Only POST /errors/mark and GET /agents are here, and GET /help and POST /help/answer where help is private.' });
      let text = '';
      for await (const part of req.setEncoding('utf8')) if ((text += part).length > 64_000) return answer(res, 413, { refused: 'Too long.' });
      if (answering) {
        const b = JSON.parse(text);
        const said = help.answer(b.id, b.answer, b.reply);
        log.log(`operator: help report ${said.id} answered`);
        return answer(res, 200, said);
      }
      const { ids, status, note } = JSON.parse(text);
      const { not_found = [] } = errors.mark(ids, { status, note });
      changed();
      const now = [ids].flat().map((id) => errors.group(id)).filter(Boolean).map((g) => ({ id: g.id, status: g.status, note: g.note }));
      log.log(`operator: errors ${now.map((g) => `${g.id} ${g.status}`).join(', ') || 'none'}${not_found.length ? `; not found ${not_found.join(', ')}` : ''}`);
      return answer(res, 200, { errors: now, not_found });
    } catch (e) {
      return answer(res, 400, { refused: e.message });
    }
  });
  // A fault here never stops the app.
  server.on('error', (e) => log.error(`operator socket ${file}: ${e.message}`));
  try {
    // One left by a crash is in the way; anything else at that path is not ours to delete.
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(file);
    // Made private from the start, not a moment later.
    const was = process.umask(0o177);
    try {
      server.listen(file);
    } finally {
      process.umask(was);
    }
  } catch (e) {
    server.emit('error', e);
  }
  return server;
}
