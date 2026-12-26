// Which card is on the screen. A tap or an approval carries the key of the card it was made on, and counts
// only while that is still the card: the same button can come back with other words above it (a changed
// email behind "Send the email", a second result behind Approve), and a yes to one is not a yes to the
// other. Made from what the card shows, so the same card put up again keeps its key.
import crypto from 'node:crypto';

export const CARD_CHANGED = 'That card changed before your tap arrived, so nothing was sent. Check the card now on screen.';

// '' when nothing waits on the owner. A summary changing under a result, or under a question, is not a new card.
export function cardKey(t) {
  if (!t || !['needs_you', 'review'].includes(t.status)) return '';
  const shows = t.status === 'review' ? [t.result || t.summary, t.purpose, t.context] : [t.needs, t.context, t.action, t.options, t.grant_offer];
  return crypto.createHash('sha1').update(JSON.stringify([t.status, ...shows.map((x) => x || '')])).digest('base64url').slice(0, 16);
}

// The same for a project sent for review.
export const projectCard = (p) => cardKey({ status: p.status, result: p.result });
