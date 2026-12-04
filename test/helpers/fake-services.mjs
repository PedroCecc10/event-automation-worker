// Fake meeting provider, CRM, email tool and legacy automation, behind a mocked global fetch.
// Nothing leaves the machine: an unexpected URL fails the test.
import { makeD1 } from './d1.mjs';

// Built at runtime so no test string looks like a real credential.
const fakeSecret = name => ['test', name, 'not', 'a', 'secret'].join('-');

export const EVENT = { id: '4401', topic: 'Pricing Your First Product', start_time: '2026-03-14T17:00:00Z', duration_min: 60 };

export function makeEnv(overrides = {}) {
  return {
    DB: makeD1(),
    MODE: 'live',
    PUBLIC_BASE_URL: 'https://events.example.com',
    MEETING_API_BASE: 'https://meetings.example.com/v1',
    CRM_API_BASE: 'https://crm.example.com/v1',
    EMAIL_API_BASE: 'https://email.example.com/v1',
    LEGACY_HOOK_URL: 'https://legacy-automation.example.com/hooks/signup',
    WEBHOOK_KEY: fakeSecret('webhook'),
    ADMIN_KEY: fakeSecret('admin'),
    MEETING_API_TOKEN: fakeSecret('meetings'),
    CRM_API_TOKEN: fakeSecret('crm'),
    EMAIL_API_TOKEN: fakeSecret('email'),
    RETRY_DELAY_MS: '0',
    ...overrides,
  };
}

// handlers: { 'POST /events/4401/registrants': (req) => ({ status, body }) } overrides the defaults.
export function installFetch(handlers = {}) {
  const calls = [];
  let registrations = 0;
  const defaults = {
    'GET /events/4401': () => ({ body: EVENT }),
    'POST /events/4401/registrants': ({ body }) => ({
      body: { registrant_id: `r${++registrations}`, join_url: `https://meetings.example.com/j/4401?pwd=p${registrations}&who=${body.email}` },
    }),
    'POST /contacts/upsert': () => ({ body: { ok: true } }),
    'POST /events': () => ({ status: 202, body: {} }),
    'POST /events/bulk': () => ({ status: 202, body: {} }),
    'POST /hooks/signup': () => ({ body: { ok: true } }),
  };
  const all = { ...defaults, ...handlers };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input.url || input));
    const method = (init.method || 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/v1/, '');
    let body = init.body;
    try { body = JSON.parse(body); } catch { /* keep as is */ }
    const call = { method, host: url.host, path, body, headers: init.headers || {} };
    calls.push(call);
    const handler = all[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected fetch: ${method} ${url}`);
    const out = await handler(call);
    return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
  };
  return {
    calls,
    count: (method, path) => calls.filter(c => c.method === method && c.path === path).length,
    restore: () => { globalThis.fetch = original; },
  };
}

// Collects ctx.waitUntil promises so a test can wait for background work to finish.
export function makeCtx() {
  const pending = [];
  return { waitUntil: p => pending.push(p), done: () => Promise.all(pending) };
}

export const signupBody = (extra = {}) => ({
  email: 'mira.okafor@example.com', first_name: 'Mira', last_name: 'Okafor', event_id: EVENT.id, tz: 'Europe/Berlin', ...extra,
});
