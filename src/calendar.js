// Add-to-calendar endpoints. No storage: everything comes from the query string.
//   GET /ics?title=&start=20260314T170000Z&end=20260314T180000Z&join=<url>   the .ics file
//   GET /add?...same...                                                       a small picker page
import { json } from './util.js';

const TS = /^\d{8}T\d{6}Z$/;

// RFC 5545 TEXT escaping
export const escText = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Lines longer than 75 octets are folded: CRLF plus one space. Counted in UTF-8 bytes,
// and never splitting a character.
export function fold(line) {
  const enc = new TextEncoder();
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

// Same event in, same UID out: adding it twice updates the calendar entry instead of duplicating it.
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildIcs({ title, start, end, join, host, now = new Date() }) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const desc = join ? `Your personal join link: ${join}` : '';
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//event-automation-worker//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${hash(`${title}|${start}|${join}`)}@${host}`,
    `DTSTAMP:${stamp}`, `DTSTART:${start}`, `DTEND:${end}`,
    fold(`SUMMARY:${escText(title)}`),
    ...(join ? [fold(`LOCATION:${escText(join)}`), fold(`URL:${join}`)] : []), // URL is a URI value: no TEXT escaping
    ...(desc ? [fold(`DESCRIPTION:${escText(desc)}`)] : []),
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', fold(`DESCRIPTION:${escText(title)}`), 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

export function calendarRoute(req, url) {
  const g = k => url.searchParams.get(k) || '';
  const title = g('title') || 'Live session', start = g('start'), end = g('end'), join = g('join');
  if (!TS.test(start) || !TS.test(end) || end <= start) return json({ error: 'start and end must be YYYYMMDDTHHMMSSZ, end after start' }, 400);
  if (join && !/^https:\/\//.test(join)) return json({ error: 'join must be an https link' }, 400);

  if (url.pathname === '/ics') {
    return new Response(buildIcs({ title, start, end, join, host: url.host }), {
      headers: { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="event.ics"' },
    });
  }

  // /add: Android has no Apple Calendar, so it goes straight to Google Calendar. Everyone else
  // gets a choice. webcal:// hands the file to the system calendar app, which is the one way
  // that works inside in-app browsers on iOS.
  const enc = encodeURIComponent;
  const qs = url.search;
  const gcal = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${enc(title)}&dates=${start}/${end}&location=${enc(join)}`;
  const ua = req.headers.get('user-agent') || '';
  if (/Android/i.test(ua)) return Response.redirect(gcal, 302);
  const webcal = `webcal://${url.host}/ics${qs}`;
  const button = (href, label) => `<p><a href="${escHtml(href)}">${label}</a></p>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)}</title></head><body><h1>${escHtml(title)}</h1>
${button(gcal, 'Google Calendar')}${button(webcal, 'Apple Calendar')}${button(`/ics${qs}`, 'Download .ics file')}
</body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}
