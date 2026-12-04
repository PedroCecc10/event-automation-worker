// When each reminder goes out, and the add-to-calendar links that go into the emails.

export const PENDING = 0, SENT = 1, SKIPPED = 2;
export const REMINDERS = { '1day': 'Event Reminder 1 Day', dayof: 'Event Reminder Day Of', '10min': 'Event Reminder 10 Minutes' };

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DAY_OF_LOCAL_HOUR = 9;     // the day-of reminder goes at 09:00 in the person's own time zone...
const DAY_OF_FALLBACK = 2 * HOUR; // ...or 2 hours before the start when the zone is unknown or 09:00 is too late

export function validTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const fmtCache = new Map();
function localParts(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}

// UTC time of a wall-clock hour in a time zone. Two correction passes cover daylight-saving edges.
function localToUtc(y, m, d, h, tz) {
  const target = Date.UTC(y, m - 1, d, h);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const p = localParts(guess, tz);
    guess += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  return guess;
}

export function dayOfSendTime(startMs, tz) {
  if (!validTimeZone(tz)) return startMs - DAY_OF_FALLBACK;
  const p = localParts(startMs, tz);
  const morning = localToUtc(p.year, p.month, p.day, DAY_OF_LOCAL_HOUR, tz);
  return morning >= startMs - HOUR ? startMs - DAY_OF_FALLBACK : morning;
}

// send_* = when each reminder is due; sent_* = its starting state. A reminder whose time has
// already passed at sign-up is skipped, and the 10-minute one only goes out when the event is
// at least 30 minutes away, so it never lands on top of the confirmation email.
export function buildSchedule(startIso, now, tz = '') {
  const start = Date.parse(startIso);
  const nowMs = new Date(now).getTime();
  const send = { '1day': start - DAY, dayof: dayOfSendTime(start, tz), '10min': start - 10 * MIN };
  const sent = {
    '1day': send['1day'] <= nowMs ? SKIPPED : PENDING,
    dayof: send.dayof <= nowMs ? SKIPPED : PENDING,
    '10min': send['10min'] - nowMs >= 30 * MIN ? PENDING : SKIPPED,
  };
  return { send, sent };
}

const compact = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20260314T170000Z

export function calendarLinks(env, { title, startMs, endMs, joinUrl }) {
  const enc = encodeURIComponent;
  const details = joinUrl ? `Your personal join link: ${joinUrl}` : '';
  const q = `title=${enc(title)}&start=${compact(startMs)}&end=${compact(endMs)}&join=${enc(joinUrl)}`;
  return {
    gcal_url: `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${enc(title)}`
      + `&dates=${compact(startMs)}/${compact(endMs)}&details=${enc(details)}&location=${enc(joinUrl)}`,
    outlook_url: 'https://outlook.office.com/calendar/0/deeplink/compose?path=%2Fcalendar%2Faction%2Fcompose&rru=addevent'
      + `&subject=${enc(title)}&startdt=${enc(new Date(startMs).toISOString())}&enddt=${enc(new Date(endMs).toISOString())}`
      + `&location=${enc(joinUrl)}&body=${enc(details)}`,
    ics_url: `${env.PUBLIC_BASE_URL}/ics?${q}`,
    add_url: `${env.PUBLIC_BASE_URL}/add?${q}`,
  };
}
