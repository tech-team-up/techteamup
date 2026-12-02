// Alerts go to a person's own chat via Bot API sendMessage only. Never call getUpdates: the bot may
// belong to an agent whose own gateway polls it.
// token and chatId may be values or functions read at each send (the Telegram connection and the
// account owner's chat in My settings can change while the app runs). send(text, chat)
// goes to that chat; without one, to chatId (the account owner's).
export function createTelegram({ token, chatId, fetchImpl = fetch, log = console }) {
  const read = (x) => String((typeof x === 'function' ? x() : x) || '');
  return {
    get on() {
      return !!read(token);
    },
    async send(text, chat = null) {
      const t = read(token);
      const to = chat == null || chat === '' ? read(chatId) : String(chat);
      if (!t || !to) return false;
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${t}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: to, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) log.error(`telegram sendMessage failed: ${res.status}`);
        return res.ok;
      } catch (e) {
        log.error(`telegram sendMessage failed: ${e.message}`);
        return false;
      }
    },
  };
}

export function alertText(task, baseUrl) {
  const link = `${baseUrl}/t/${task.ref}`;
  if (task.status === 'needs_you') return `${oneLine(task.title)} needs you: ${oneLine(needsLine(task))}\n${link}`;
  if (task.status === 'review') return `${oneLine(task.title)} is ready for your review: ${oneLine(task.summary || task.result || '')}\n${link}`;
  return `${oneLine(task.title)} is done: ${oneLine(task.summary || '')}\n${link}`;
}

function oneLine(s) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > 200 ? t.slice(0, 197) + '...' : t;
}

// What a Needs you alert says: the question, or for several questions what they are about.
export function needsLine(task) {
  if (task.q_total > 1) return `${task.q_title} (${task.q_total} questions)`;
  return task.needs || task.summary || '';
}
