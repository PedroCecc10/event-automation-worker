// Thin clients for the three outside services. Each one is a plain REST call with a bearer token;
// swap the paths and payloads for whatever your meeting provider, CRM and email tool expect.
import { sleep } from './util.js';

async function call(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 200) }; }
  return { ok: res.ok, status: res.status, body };
}

const headers = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

// ---------- meeting provider (video meetings with per-person join links) ----------

export async function getEvent(env, eventId) {
  const r = await call(`${env.MEETING_API_BASE}/events/${encodeURIComponent(eventId)}`, { headers: headers(env.MEETING_API_TOKEN) });
  if (!r.ok) throw new Error(`event ${eventId} not found (HTTP ${r.status})`);
  if (!r.body.start_time) throw new Error(`event ${eventId} has no start_time`);
  return {
    topic: String(r.body.topic || 'Live session'),
    start_time: r.body.start_time,
    duration_min: Number(r.body.duration_min) || 60,
  };
}

// Registers one person and returns their personal join link.
// - A busy provider (429) or a provider error (5xx) gets one more try after a short wait.
// - Some events require a last name. People who gave none are retried once with a placeholder.
// So there are never more than three registration calls per sign-up.
export async function registerPerson(env, eventId, person, { retryDelayMs = 1000 } = {}) {
  const url = `${env.MEETING_API_BASE}/events/${encodeURIComponent(eventId)}/registrants`;
  let transientRetries = 1;
  const post = async payload => {
    for (;;) {
      const r = await call(url, { method: 'POST', headers: headers(env.MEETING_API_TOKEN), body: JSON.stringify(payload) });
      if ((r.status === 429 || r.status >= 500) && transientRetries-- > 0) {
        await sleep(retryDelayMs);
        continue;
      }
      return r;
    }
  };
  const payload = { email: person.email, first_name: person.firstName || 'Guest' };
  if (person.lastName) payload.last_name = person.lastName;

  let r = await post(payload);
  if (!r.ok && !person.lastName && /last.?name/i.test(String(r.body.message || ''))) {
    r = await post({ ...payload, last_name: '-' });
  }
  if (!r.ok) throw new Error(r.body.message || `HTTP ${r.status}`);
  return { join_url: r.body.join_url || '', registrant_id: String(r.body.registrant_id || r.body.id || '') };
}

// ---------- CRM ----------

export async function upsertContact(env, contact) {
  const r = await call(`${env.CRM_API_BASE}/contacts/upsert`, {
    method: 'POST', headers: headers(env.CRM_API_TOKEN), body: JSON.stringify(contact),
  });
  if (!r.ok) throw new Error(`crm upsert HTTP ${r.status}`);
}

// ---------- email tool (events that trigger email flows) ----------

// unique_id makes the call safe to repeat: the email tool drops a second event with the same id.
export async function trackEvent(env, event) {
  const r = await call(`${env.EMAIL_API_BASE}/events`, {
    method: 'POST', headers: headers(env.EMAIL_API_TOKEN), body: JSON.stringify(event),
  });
  if (!r.ok) throw new Error(`email event HTTP ${r.status}`);
}

export async function trackEventsBulk(env, events) {
  const r = await call(`${env.EMAIL_API_BASE}/events/bulk`, {
    method: 'POST', headers: headers(env.EMAIL_API_TOKEN), body: JSON.stringify({ events }),
  });
  if (!r.ok) throw new Error(`email bulk HTTP ${r.status}`);
}
