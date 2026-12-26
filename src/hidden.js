// Characters nobody can see (zero-width, direction-changing, control, odd spaces), marked for someone who is about to say
// yes. Only for showing: what is hashed, sent or copied keeps every one. Emoji, flags and scripts that need a joiner
// between their letters read as they were written.
const JOINED = String.raw`[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}]`;
const FINE = String.raw`\p{RGI_Emoji}|\p{Extended_Pictographic}[\uFE0E\uFE0F]|\p{Script=Han}[\u{FE00}-\u{FE02}\u{E0100}-\u{E01EF}]|\p{Script=Mongolian}[\u180B-\u180D\u180F]|(?<=${JOINED})[\u200C\u200D](?=${JOINED})|[ \n\t]`;
const spot = (hidden) => new RegExp(`(${FINE})|(${hidden})`, 'gv');
const ALL = spot(String.raw`[\p{C}\p{Z}\p{DI}\u2800]`);
// In a card's words: an ordinary non-breaking or wide space there hides nothing.
const WORDS = spot(String.raw`[\p{C}\p{Zl}\p{Zp}\p{DI}\u2800]`);
const code = (c) => c.codePointAt(0).toString(16).padStart(4, '0');

export const showHidden = (s, mark = (c) => `[${c}]`) => String(s ?? '').replace(/\r\n/g, '\n').replace(ALL, (m, fine) => fine ?? mark(code(m)));
export const hasHidden = (s) => showHidden(s) !== String(s ?? '').replace(/\r\n/g, '\n');
// In finished HTML, on the words and never inside a tag. The character stays beside its mark, so copying gives the exact text.
export const markHidden = (html) => String(html ?? '').split(/(<[^>]*>)/).map((x, i) => (i % 2 ? x : x.replace(WORDS, (m, fine) => fine ?? (m === '\r' ? m : `<span class="hid" data-c="[${code(m)}]">${m}</span>`)))).join('');
