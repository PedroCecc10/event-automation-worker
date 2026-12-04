import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SKIPPED, PENDING } from '../src/schedule.js';
import { handleSignup } from '../src/signup.js';
import { installFetch, makeEnv, signupBody } from './helpers/fake-services.mjs';

const NOW = () => new Date('2026-03-10T12:00:00Z');
let net;
afterEach(() => net?.restore());

describe('live sign-up', () => {
  let env;
  beforeEach(() => { env = makeEnv(); });

  it('registers the person, saves the schedule and sends one confirmation', async () => {
    net = installFetch();
    const res = await handleSignup(env, signupBody(), { live: true, now: NOW });
    assert.equal(res.status, 'done');

    const [row] = env.DB.rows();
    assert.equal(row.idem_key, 'mira.okafor@example.com|4401');
    assert.equal(row.registrant_id, 'r1');
    assert.equal(row.start_time, '2026-03-14T17:00:00Z');
    assert.equal(row.end_time, '2026-03-14T18:00:00Z');
    assert.equal(row.send_1day, '2026-03-13T17:00:00Z');
    assert.equal(row.send_dayof, '2026-03-14T08:00:00Z'); // 09:00 in Berlin (UTC+1 in March)
    assert.equal(row.sent_10min, PENDING);

    assert.equal(net.count('POST', '/contacts/upsert'), 1);
    assert.equal(net.count('POST', '/events/4401/registrants'), 1);
    const confirmation = net.calls.find(c => c.path === '/events');
    assert.equal(confirmation.body.unique_id, `reg-${row.id}`);
    assert.match(confirmation.body.properties.join_url, /^https:\/\/meetings\.example\.com\/j\/4401/);
    assert.match(confirmation.body.properties.ics_url, /^https:\/\/events\.example\.com\/ics\?title=Pricing/);
  });

  it('ignores a repeat webhook once the person is registered', async () => {
    net = installFetch();
    await handleSignup(env, signupBody(), { live: true, now: NOW });
    const again = await handleSignup(env, signupBody({ email: ' Mira.Okafor@Example.com ' }), { live: true, now: NOW });
    assert.equal(again.status, 'duplicate');
    assert.equal(net.count('POST', '/events/4401/registrants'), 1);
    assert.equal(env.DB.rows().length, 1);
  });

  it('lets only one of two simultaneous webhooks through', async () => {
    net = installFetch();
    const results = await Promise.all([
      handleSignup(env, signupBody(), { live: true, now: NOW }),
      handleSignup(env, signupBody(), { live: true, now: NOW }),
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), ['done', 'duplicate']);
    assert.equal(net.count('POST', '/events/4401/registrants'), 1);
  });

  it('retries a failed attempt on the same row', async () => {
    let fail = true;
    net = installFetch({
      'POST /events/4401/registrants': () => (fail
        ? { status: 400, body: { message: 'Registration is closed' } }
        : { body: { registrant_id: 'r9', join_url: 'https://meetings.example.com/j/4401?pwd=x' } }),
    });
    const first = await handleSignup(env, signupBody(), { live: true, now: NOW });
    assert.equal(first.status, 'error');
    assert.match(env.DB.rows()[0].error, /Registration is closed/);

    fail = false;
    const second = await handleSignup(env, signupBody(), { live: true, now: NOW });
    assert.equal(second.status, 'done');
    const rows = env.DB.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].registrant_id, 'r9');
    assert.equal(rows[0].error, null);
  });

  it('retries once when the provider is busy', async () => {
    let n = 0;
    net = installFetch({
      'POST /events/4401/registrants': () => (++n === 1
        ? { status: 429, body: { message: 'Too many requests' } }
        : { body: { registrant_id: 'r2', join_url: 'https://meetings.example.com/j/4401?pwd=y' } }),
    });
    const res = await handleSignup(env, signupBody(), { live: true, now: NOW });
    assert.equal(res.status, 'done');
    assert.equal(n, 2);
  });

  it('adds a placeholder last name when the event requires one', async () => {
    net = installFetch({
      'POST /events/4401/registrants': ({ body }) => (body.last_name
        ? { body: { registrant_id: 'r3', join_url: 'https://meetings.example.com/j/4401?pwd=z' } }
        : { status: 400, body: { message: 'Last name is required' } }),
    });
    const res = await handleSignup(env, signupBody({ last_name: '' }), { live: true, now: NOW });
    assert.equal(res.status, 'done');
    assert.equal(net.count('POST', '/events/4401/registrants'), 2);
  });

  it('marks the row partial when the CRM fails, but still registers', async () => {
    net = installFetch({ 'POST /contacts/upsert': () => ({ status: 500, body: {} }) });
    const res = await handleSignup(env, signupBody(), { live: true, now: NOW });
    assert.equal(res.status, 'partial');
    const [row] = env.DB.rows();
    assert.equal(row.error, 'failed: crm_contact');
    assert.equal(row.registrant_id, 'r1');
  });

  it('skips excluded events and rejects bad input without calling anything', async () => {
    net = installFetch();
    env.EXCLUDED_EVENT_IDS = '4401, 5502';
    assert.equal((await handleSignup(env, signupBody(), { live: true, now: NOW })).status, 'skipped');
    assert.equal((await handleSignup(env, signupBody({ email: 'not-an-email' }), { live: true, now: NOW })).status, 'error');
    assert.equal(net.calls.length, 0);
  });

  it('skips reminders whose time has already passed', async () => {
    net = installFetch();
    await handleSignup(env, signupBody(), { live: true, now: () => new Date('2026-03-14T16:45:00Z') });
    const [row] = env.DB.rows();
    assert.equal(row.sent_1day, SKIPPED);
    assert.equal(row.sent_dayof, SKIPPED);
    assert.equal(row.sent_10min, SKIPPED); // under 30 minutes away: would clash with the confirmation
  });
});

describe('shadow sign-up', () => {
  it('reads, but only logs the writes it would have made', async () => {
    const env = makeEnv({ MODE: 'shadow' });
    net = installFetch();
    const res = await handleSignup(env, signupBody({ email: 'jonas.lindqvist@example.com', first_name: 'Jonas' }), { live: false, now: NOW });
    assert.equal(res.status, 'done');

    // Only the read went out
    assert.deepEqual(net.calls.map(c => `${c.method} ${c.path}`), ['GET /events/4401']);

    const [row] = env.DB.rows();
    assert.equal(row.mode, 'shadow');
    assert.equal(row.idem_key, null);
    const steps = JSON.parse(row.steps);
    assert.deepEqual(steps.crm_contact, { planned: { email: 'jonas.lindqvist@example.com', first_name: 'Jonas' } });
    assert.equal(steps.register.planned.event_id, '4401');
    assert.equal(steps.email_registered.planned.metric, 'Registered for Event');
    assert.equal(steps.event_lookup, 'ok');
  });
});
