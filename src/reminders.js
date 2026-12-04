// Cron job (every 5 minutes): send the reminders that are due, as bulk events to the email tool.
import { trackEventsBulk } from './clients.js';
import { PENDING, REMINDERS, SENT, SKIPPED } from './schedule.js';
import { errText, iso } from './util.js';

const BULK_MAX = 1000;     // events per bulk call
const IDS_PER_UPDATE = 90; // D1 refuses statements with more than 100 bound parameters

export async function runReminders(env, now = new Date(), { bulkMax = BULK_MAX } = {}) {
  if (!env.DB || !env.EMAIL_API_BASE) return { skipped: 'not configured' };
  const nowIso = iso(now);

  // Only events starting between an hour ago and two days ahead can have a reminder due.
  // Reading just that range (index on start_time) keeps reads small however long the table grows.
  const { results: rows } = await env.DB.prepare(
    `SELECT * FROM registrations
     WHERE mode='live' AND status IN ('done','partial') AND start_time BETWEEN ?2 AND ?3 AND (
       (sent_1day=0 AND send_1day<=?1) OR (sent_dayof=0 AND send_dayof<=?1) OR (sent_10min=0 AND send_10min<=?1))
     ORDER BY id LIMIT 900`,
  ).bind(nowIso, iso(now.getTime() - 3600e3), iso(now.getTime() + 2 * 864e5)).all();
  if (!rows.length) return { sent: 0, skipped: 0 };

  const marks = { [SENT]: {}, [SKIPPED]: {} }; // state -> kind -> [row ids]
  const mark = (state, kind, id) => (marks[state][kind] ||= []).push(id);
  const toSend = [];
  for (const row of rows) {
    const start = Date.parse(row.start_time);
    for (const kind of Object.keys(REMINDERS)) {
      if (row[`sent_${kind}`] !== PENDING || row[`send_${kind}`] > nowIso) continue;
      // Too late to help: the 1-day and day-of reminders once the event has started,
      // the 10-minute one more than 5 minutes after the start.
      const lateBy = now.getTime() - start;
      if ((kind === '10min' && lateBy > 5 * 60e3) || (kind !== '10min' && lateBy >= 0)) mark(SKIPPED, kind, row.id);
      else toSend.push({ row, kind });
    }
  }

  // start_time is part of unique_id: if an event is moved and a reminder re-armed, the email tool
  // sees a new event rather than dropping it as a duplicate.
  const events = toSend.map(({ row, kind }) => ({
    email: row.email, metric: REMINDERS[kind], unique_id: `rem-${row.id}-${kind}-${row.start_time}`, time: now.toISOString(),
    properties: { first_name: row.first_name, topic: row.topic, start_time: row.start_time, join_url: row.join_url },
    _send: [row.id, kind],
  }));

  // A bulk call that fails leaves its rows pending, so the next run tries them again.
  let sent = 0;
  const errors = [];
  for (let i = 0; i < events.length; i += bulkMax) {
    const chunk = events.slice(i, i + bulkMax);
    try {
      await trackEventsBulk(env, chunk.map(({ _send, ...ev }) => ev));
      for (const ev of chunk) mark(SENT, ev._send[1], ev._send[0]);
      sent += chunk.length;
    } catch (e) {
      errors.push(errText(e));
    }
  }

  const stmts = [];
  for (const state of [SENT, SKIPPED]) {
    for (const [kind, ids] of Object.entries(marks[state])) {
      for (let i = 0; i < ids.length; i += IDS_PER_UPDATE) {
        const part = ids.slice(i, i + IDS_PER_UPDATE);
        stmts.push(env.DB.prepare(`UPDATE registrations SET sent_${kind}=? WHERE id IN (${part.map(() => '?').join(',')})`)
          .bind(state, ...part));
      }
    }
  }
  if (stmts.length) await env.DB.batch(stmts);

  const result = { sent, skipped: Object.values(marks[SKIPPED]).flat().length };
  if (errors.length) result.errors = errors;
  return result;
}
