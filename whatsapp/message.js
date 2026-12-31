// What is kept of one WhatsApp message: who, when and the words. Pictures, voice notes and files are named, not kept.
const inner = (m) => m?.ephemeralMessage?.message || m?.documentWithCaptionMessage?.message || m?.deviceSentMessage?.message || m?.editedMessage?.message || null;
const ONCE = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];

// A sign-in code sent over WhatsApp would let whoever reads it in, so its words are never kept.
const CODE = /\b(?:\d{3}[ -]?\d{3}|\d{4,8})\b/;
const ABOUT_CODE = /\b(?:code|passcode|otp|one[- ]time|verification|verify|2fa|two[- ]step|pin)\b/i;
export const isSignInCode = (text) => String(text || '').length < 400 && ABOUT_CODE.test(text) && CODE.test(text);

export function readMessage(raw) {
  const id = raw?.key?.id;
  const chat = raw?.key?.remoteJid;
  if (!id || !chat || !raw.message) return null;
  let m = raw.message;
  // The library can join an edit to its message before either gets here, without saying whose edit it was. The time is
  // then the edit's.
  const joined = !!m.editedMessage?.message && !m.editedMessage.message.protocolMessage;
  for (let next = inner(m); next; next = inner(m)) m = next;
  if (ONCE.some((k) => m[k]) || Object.values(m).some((x) => x?.viewOnce)) return null;
  const mine = !!raw.key.fromMe;
  const who = raw.key.participant || raw.participant || (mine ? '' : chat);
  const p = m.protocolMessage;
  if (p?.key?.id && Number(p.type) === 0) return { kind: 'deleted', chat, id: p.key.id, mine, who };
  if (p?.editedMessage) {
    const text = words(p.editedMessage);
    return text ? { kind: 'edited', chat, id: p.key?.id, text, mine, who, at: Number(p.timestampMs || 0) || Number(raw.messageTimestamp || 0) * 1000 || Date.now() } : null;
  }
  const text = words(m) && `${words(m)}${joined ? ' (edited)' : ''}`;
  if (!text) return null;
  const secs = Number(m.extendedTextMessage?.contextInfo?.expiration || Object.values(m).find((x) => x?.contextInfo?.expiration)?.contextInfo.expiration || 0);
  const at = Number(raw.messageTimestamp || 0) * 1000;
  if (!at) return null;
  return { kind: 'message', joined, chat, id, at, mine, who, name: String(raw.pushName || '').slice(0, 80), text, ends: secs ? at + secs * 1000 : null };
}

function words(m) {
  const plain = m.conversation || m.extendedTextMessage?.text;
  const cap = (x) => (x?.caption ? `: ${x.caption}` : '');
  const text = plain
    || (m.imageMessage && `[Photo]${cap(m.imageMessage)}`)
    || (m.videoMessage && `[Video]${cap(m.videoMessage)}`)
    || (m.audioMessage && (m.audioMessage.ptt ? '[Voice note]' : '[Audio]'))
    || (m.documentMessage && `[File ${m.documentMessage.fileName || 'with no name'}]${cap(m.documentMessage)}`)
    || (m.locationMessage && '[Location]')
    || (m.contactMessage && `[Contact ${m.contactMessage.displayName || ''}]`)
    || (m.pollCreationMessage || m.pollCreationMessageV3 ? `[Poll] ${(m.pollCreationMessage || m.pollCreationMessageV3).name}: ${(m.pollCreationMessage || m.pollCreationMessageV3).options.map((o) => o.optionName).join(', ')}` : '');
  if (!text) return '';
  return isSignInCode(text) ? '[Looks like a sign-in code, so it was left out]' : String(text).slice(0, 20_000);
}
