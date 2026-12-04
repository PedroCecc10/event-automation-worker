// Worker entry point: routes HTTP requests and runs the reminder cron.
//
//   POST /hooks/signup        registration webhook (header x-webhook-key)
//   GET  /admin?view=...      read-only look at the registrations table (header x-admin-key)
//   GET  /ics, GET /add       add-to-calendar file and picker page (public)
//   cron every 5 minutes      due reminders
import { calendarRoute } from './calendar.js';
import { runReminders } from './reminders.js';
import { STUCK_MS, handleSignup } from './signup.js';
import { iso, json, listFromEnv, readMode, safeEqual } from './util.js';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/hooks/signup') return signupRoute(req, env, ctx);
    if (url.pathname === '/admin') return adminRoute(req, env, url);
    if (url.pathname === '/ics' || url.pathname === '/add') return calendarRoute(req, url);
    return json({ error: 'not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminders(env, new Date(event.scheduledTime || Date.now())));
  },
};

async function signupRoute(req, env, ctx) {
  if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
  if (!env.WEBHOOK_KEY || !safeEqual(req.headers.get('x-webhook-key'), env.WEBHOOK_KEY)) return json({ error: 'forbidden' }, 403);
  const raw = await req.text();
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return json({ error: 'invalid JSON body' }, 400); }

  // LIVE_EVENT_IDS run live whatever MODE says, so the new path can be tried on one test event first.
  const { mode } = readMode(env);
  const live = mode === 'live' || listFromEnv(env.LIVE_EVENT_IDS).includes(String(body.event_id || ''));

  // Until cutover the legacy automation does the real work. It gets the webhook exactly as received.
  // If that relay fails, answer with an error so the sender retries instead of losing the sign-up.
  if (!live) {
    if (!env.LEGACY_HOOK_URL) return json({ error: 'LEGACY_HOOK_URL is not set' }, 503);
    const fr = await fetch(env.LEGACY_HOOK_URL, {
      method: 'POST', headers: { 'content-type': req.headers.get('content-type') || 'application/json' }, body: raw,
    }).catch(e => ({ ok: false, status: String(e.message || e) }));
    if (!fr.ok) return json({ error: `legacy relay failed: ${fr.status}` }, 502);
    if (mode === 'forward') return json({ ok: true, mode });
  }

  // Answer the sender at once; the pipeline keeps running after the response.
  ctx.waitUntil(handleSignup(env, body, { live }));
  return json({ ok: true, mode: live ? 'live' : mode }, 202);
}

const ADMIN_COLS = 'id, created_at, mode, status, error, steps, email, event_id, topic, start_time, person_tz, '
  + 'send_1day, sent_1day, send_dayof, sent_dayof, send_10min, sent_10min';

async function adminRoute(req, env, url) {
  if (!env.ADMIN_KEY || !safeEqual(req.headers.get('x-admin-key'), env.ADMIN_KEY)) return json({ error: 'forbidden' }, 403);
  const view = url.searchParams.get('view') || 'recent';
  const now = new Date();
  const queries = {
    recent: [`SELECT ${ADMIN_COLS} FROM registrations ORDER BY id DESC LIMIT 50`, []],
    errors: [`SELECT ${ADMIN_COLS} FROM registrations WHERE status IN ('error','partial')
              OR (status='processing' AND created_at < ?) ORDER BY id DESC LIMIT 100`, [iso(now.getTime() - STUCK_MS)]],
    shadow: [`SELECT ${ADMIN_COLS} FROM registrations WHERE mode='shadow' ORDER BY id DESC LIMIT 100`, []],
    due: [`SELECT ${ADMIN_COLS} FROM registrations WHERE mode='live' AND start_time > ?
           AND (sent_1day=0 OR sent_dayof=0 OR sent_10min=0) ORDER BY start_time LIMIT 100`, [iso(now)]],
  };
  if (!queries[view]) return json({ error: 'view must be recent, errors, shadow or due' }, 400);
  const [sql, params] = queries[view];
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  return json({ view, mode: readMode(env), rows: results.map(r => ({ ...r, steps: r.steps ? JSON.parse(r.steps) : null })) });
}
