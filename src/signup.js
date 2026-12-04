// The sign-up pipeline: one webhook in, one row in the `registrations` table out.
//
//   1. check the person and the event
//   2. duplicate protection (one live registration per person per event)
//   3. CRM contact                       (write; a failure here does not stop the rest)
//   4. read the event from the meeting provider
//   5. register the person, get their join link   (write; a failure here stops the run)
//   6. reminder schedule + calendar links, saved on the row
//   7. "Registered" event to the email tool, which sends the confirmation   (write)
//
// In shadow mode every read still happens, but each write is replaced by a log entry
// ({ planned: <the request it would have sent> }) on the row. The legacy automation does the
// real work in the meantime, and the logged rows can be compared with what it did.
import { getEvent, registerPerson, trackEvent, upsertContact } from './clients.js';
import { buildSchedule, calendarLinks, validTimeZone } from './schedule.js';
import { errText, iso, listFromEnv } from './util.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const INFLIGHT_MS = 2 * 60e3; // a "processing" row younger than this is a run still going
export const STUCK_MS = 10 * 60e3;   // older than this, the run died: shown as an error, retried on the next webhook

export function normalise(body) {
  return {
    email: String(body.email || '').trim().toLowerCase(),
    firstName: String(body.first_name || '').trim(),
    lastName: String(body.last_name || '').trim(),
    eventId: String(body.event_id || '').trim(),
    tz: validTimeZone(body.tz) ? body.tz : '',
  };
}

export async function handleSignup(env, body, { live, now = () => new Date() }) {
  const db = env.DB;
  const steps = {};
  let rowId = null;

  const save = async fields => {
    const cols = Object.keys(fields);
    if (!rowId) {
      const r = await db.prepare(`INSERT INTO registrations (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
        .bind(...cols.map(c => fields[c])).run();
      rowId = r.meta.last_row_id;
    } else {
      await db.prepare(`UPDATE registrations SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`)
        .bind(...cols.map(c => fields[c]), rowId).run();
    }
  };

  const p = normalise(body);
  const base = {
    created_at: iso(now()), mode: live ? 'live' : 'shadow', payload: JSON.stringify(body).slice(0, 4000),
    email: p.email, first_name: p.firstName, last_name: p.lastName, event_id: p.eventId,
  };
  const finish = async (status, error = null) => {
    await save({ ...(rowId ? {} : base), status, error: error && errText(error), steps: JSON.stringify(steps) });
    return { status, rowId };
  };
  // A write step: done for real when live, logged as planned in shadow. Failures are recorded, not thrown.
  const write = async (name, request, fn) => {
    if (!live) { steps[name] = { planned: request }; return; }
    try { await fn(); steps[name] = 'ok'; } catch (e) { steps[name] = errText(e); }
  };

  try {
    // 1. Who and which event
    if (!EMAIL_RE.test(p.email)) return await finish('error', 'invalid email');
    if (!p.eventId) return await finish('error', 'missing event_id');
    if (listFromEnv(env.EXCLUDED_EVENT_IDS).includes(p.eventId)) {
      return await finish('skipped', 'event is excluded from automatic registration'); // not an error
    }

    // 2. Duplicate protection. Webhook senders retry, and people submit forms twice.
    //    - already registered (done / partial): ignore the repeat
    //    - a run for the same person and event started under 2 minutes ago: ignore, it is still going
    //    - an earlier attempt failed, or a run died: retry in place on the same row
    //    The UNIQUE index on idem_key catches two webhooks arriving at the same moment.
    if (live) {
      base.idem_key = `${p.email}|${p.eventId}`;
      const prev = await db.prepare('SELECT id, status, created_at FROM registrations WHERE idem_key=?').bind(base.idem_key).first();
      if (prev && (prev.status === 'done' || prev.status === 'partial')) return { status: 'duplicate', rowId: prev.id };
      if (prev && prev.status === 'processing' && now().getTime() - Date.parse(prev.created_at) < INFLIGHT_MS) {
        return { status: 'duplicate', rowId: prev.id };
      }
      if (prev) rowId = prev.id;
    }
    try {
      await save({ ...base, status: 'processing', error: null });
    } catch (e) {
      if (/UNIQUE/i.test(errText(e))) return { status: 'duplicate', rowId: null };
      throw e;
    }

    // 3. CRM contact, independent of everything else
    const contact = { email: p.email, ...(p.firstName ? { first_name: p.firstName } : {}) };
    await write('crm_contact', contact, () => upsertContact(env, contact));

    // 4. Event details (a read, so it runs in shadow too)
    let event;
    try { event = await getEvent(env, p.eventId); steps.event_lookup = 'ok'; }
    catch (e) { steps.event_lookup = errText(e); return await finish('error', e); }

    // 5. Registration. Everything after this needs the personal join link.
    let reg = { join_url: '', registrant_id: '' };
    if (live) {
      try {
        reg = await registerPerson(env, p.eventId, p, { retryDelayMs: Number(env.RETRY_DELAY_MS ?? 1000) });
        steps.register = 'ok';
      } catch (e) {
        steps.register = errText(e);
        return await finish('error', `registration failed: ${errText(e)}`);
      }
    } else {
      steps.register = { planned: { event_id: p.eventId, email: p.email, first_name: p.firstName || 'Guest' } };
    }

    // 6. Reminder schedule and calendar links
    const startMs = Date.parse(event.start_time);
    const endMs = startMs + event.duration_min * 60e3;
    const plan = buildSchedule(event.start_time, now(), p.tz);
    const links = calendarLinks(env, { title: event.topic, startMs, endMs, joinUrl: reg.join_url });
    await save({
      topic: event.topic, start_time: iso(startMs), end_time: iso(endMs), person_tz: p.tz || null,
      join_url: reg.join_url, registrant_id: reg.registrant_id,
      send_1day: iso(plan.send['1day']), send_dayof: iso(plan.send.dayof), send_10min: iso(plan.send['10min']),
      sent_1day: plan.sent['1day'], sent_dayof: plan.sent.dayof, sent_10min: plan.sent['10min'],
    });

    // 7. Confirmation. The row id in unique_id means a retried run never sends a second confirmation.
    const confirmation = {
      email: p.email, metric: 'Registered for Event', unique_id: `reg-${rowId}`,
      properties: { first_name: p.firstName, topic: event.topic, start_time: iso(startMs), join_url: reg.join_url, ...links },
    };
    await write('email_registered', confirmation, () => trackEvent(env, confirmation));

    const failed = Object.entries(steps).filter(([, v]) => typeof v === 'string' && v !== 'ok').map(([k]) => k);
    return await finish(failed.length ? 'partial' : 'done', failed.length ? `failed: ${failed.join(', ')}` : null);
  } catch (e) {
    return finish('error', e).catch(() => ({ status: 'error', rowId }));
  }
}
