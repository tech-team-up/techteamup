// A routine's schedule in plain words ("Weekdays at 07:20"), never the timer code. The time shown is the
// next run's on the install's clock where it runs once on its days, since the code is in the host's.
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const nums = (f, lo, hi) => {
  if (f === '*') return null;
  const out = new Set();
  for (const part of f.split(',')) {
    const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) return undefined;
    const a = m[1] === '*' ? lo : +m[1];
    const b = m[2] != null ? +m[2] : m[1] === '*' || m[3] ? hi : a;
    for (let i = a; i <= b; i += +(m[3] || 1)) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
};
const nth = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
const and = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

export function scheduleWords(schedule, time = '') {
  const s = String(schedule || '').trim();
  if (!s) return '';
  const every = s.match(/^every (\d+)\s*(m|h|d)$/i);
  if (every) {
    let n = +every[1];
    let unit = { m: 'minute', h: 'hour', d: 'day' }[every[2].toLowerCase()];
    if (unit === 'minute' && n >= 60 && n % 60 === 0) [n, unit] = [n / 60, 'hour'];
    return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  }
  if (/^once at /i.test(s)) return 'Once';
  const f = s.split(/\s+/);
  if (f.length !== 5) return s;
  const [min, hour, dom, mon, dow] = [nums(f[0], 0, 59), nums(f[1], 0, 23), nums(f[2], 1, 31), nums(f[3], 1, 12), nums(f[4], 0, 7)];
  if ([min, hour, dom, mon, dow].includes(undefined)) return s;
  // Certain months only: a day in each ("On 4 January"), and anything odder as it is written.
  if (mon) return dom && !dow && hour?.length === 1 && min?.length === 1 ? `Every year on ${and(mon.flatMap((m) => dom.map((d) => `${d} ${MONTHS[m - 1]}`)))}${time ? ` at ${time}` : ''}` : s;
  const wd = dow && [...new Set(dow.map((d) => d % 7))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const all = !wd || wd.length === 7;
  const weekdays = !all && wd.length === 5 && !wd.includes(0) && !wd.includes(6);
  const run = dom?.length > 2 && dom.every((d, i) => !i || d === dom[i - 1] + 1);
  const days = dom ? `On the ${run ? `${nth(dom[0])} to ${nth(dom.at(-1))}` : and(dom.map(nth))} of the month` : all ? 'Every day' : weekdays ? 'Weekdays' : `${and(wd.map((d) => `${DAYS[d]}s`))}`;
  const on = dom ? `, ${days.replace(/^O/, 'o')}` : all ? '' : weekdays ? ', on weekdays' : `, on ${days}`;
  if (hour?.length === 1 && min?.length === 1) return `${days}${time ? ` at ${time}` : ''}`;
  if (min?.length === 1) {
    const step = f[1].match(/^\*(?:\/(\d+))?$/);
    if (step) return `${step[1] ? `Every ${step[1]} hours` : 'Every hour'}${on}`;
    return `${hour.length === 2 ? 'Twice' : `${hour.length} times`} a day${on}`;
  }
  const gap = min ? min[1] - min[0] : 1;
  const even = !min || min.every((m, i) => !i || m - min[i - 1] === gap);
  const often = even ? (gap === 1 ? 'Every minute' : `Every ${gap} minutes`) : 'Several times an hour';
  return `${often}${hour && hour.length < 20 ? ' in part of the day' : ''}${on}`;
}
