import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { runReminders } from '../src/reminders.js';
import { PENDING, SENT, SKIPPED, buildSchedule, dayOfSendTime } from '../src/schedule.js';
import { handleSignup } from '../src/signup.js';
import { installFetch, makeEnv, signupBody } from './helpers/fake-services.mjs';

const PEOPLE = [
  ['mira.okafor@example.com', 'Mira'], ['jonas.lindqvist@example.com', 'Jonas'], ['tessa.varga@example.com', 'Tessa'],
  ['leo.marchetti@example.com', 'Leo'], ['ines.duarte@example.com', 'Ines'], ['sam.whitlock@example.com', 'Sam'],
];

async function seed(env, people = PEOPLE) {
  for (const [email, first] of people) {
    await handleSignup(env, signupBody({ email, first_name: first, tz: '' }), { live: true, now: () => new Date('2026-03-01T12:00:00Z') });
  }
}

let net;
afterEach(() => net?.restore());

describe('reminder schedule', () => {
  it('sends the day-of reminder at 09:00 local time', () => {
    const start = Date.parse('2026-07-02T16:00:00Z'); // 12:00 in New York (UTC-4 in July)
    assert.equal(new Date(dayOfSendTime(start, 'America/New_York')).toISOString(), '2026-07-02T13:00:00.000Z');
  });

  it('falls back to 2 hours before when the zone is unknown or 09:00 is too late', () => {
    const start = Date.parse('2026-07-02T07:30:00Z'); // 09:30 in Paris: 09:00 is under an hour before
    assert.equal(new Date(dayOfSendTime(start, 'Europe/Paris')).toISOString(), '2026-07-02T05:30:00.000Z');
    assert.equal(new Date(dayOfSendTime(start, 'Not/AZone')).toISOString(), '2026-07-02T05:30:00.000Z');
  });

  it('only arms the 10-minute reminder when the event is 30+ minutes away', () => {
    const start = '2026-07-02T16:00:00Z';
    assert.equal(buildSchedule(start, new Date('2026-07-02T15:19:00Z')).sent['10min'], PENDING);
    assert.equal(buildSchedule(start, new Date('2026-07-02T15:21:00Z')).sent['10min'], SKIPPED);
  });
});

describe('reminder cron', () => {
  it('sends due reminders in one bulk call and marks them sent', async () => {
    const env = makeEnv();
    net = installFetch();
    await seed(env);
    const res = await runReminders(env, new Date('2026-03-13T17:01:00Z')); // just after the 1-day mark
    assert.deepEqual(res, { sent: 6, skipped: 0 });
    assert.equal(net.count('POST', '/events/bulk'), 1);
    const bulk = net.calls.find(c => c.path === '/events/bulk').body.events;
    assert.equal(bulk[0].metric, 'Event Reminder 1 Day');
    assert.match(bulk[0].unique_id, /^rem-\d+-1day-2026-03-14T17:00:00Z$/);
    assert.ok(env.DB.rows().every(r => r.sent_1day === SENT && r.sent_dayof === PENDING));

    // A second run in the same window sends nothing again
    assert.deepEqual(await runReminders(env, new Date('2026-03-13T17:06:00Z')), { sent: 0, skipped: 0 });
  });

  it('leaves rows pending when the bulk call fails, and sends them on the next run', async () => {
    const env = makeEnv();
    net = installFetch();
    await seed(env);
    net.restore();
    net = installFetch({ 'POST /events/bulk': () => ({ status: 503, body: {} }) });
    const failed = await runReminders(env, new Date('2026-03-13T17:01:00Z'));
    assert.equal(failed.sent, 0);
    assert.deepEqual(failed.errors, ['email bulk HTTP 503']);
    assert.ok(env.DB.rows().every(r => r.sent_1day === PENDING));

    net.restore();
    net = installFetch();
    assert.equal((await runReminders(env, new Date('2026-03-13T17:06:00Z'))).sent, 6);
  });

  it('skips reminders that would arrive too late', async () => {
    const env = makeEnv();
    net = installFetch();
    await seed(env, PEOPLE.slice(0, 2));
    // The cron was down for a day: at 17:20 the event started 20 minutes ago.
    const res = await runReminders(env, new Date('2026-03-14T17:20:00Z'));
    assert.deepEqual(res, { sent: 0, skipped: 6 });
    assert.equal(net.count('POST', '/events/bulk'), 0);
  });

  it('splits bulk calls and stays under the 100-parameter limit for big events', async () => {
    const env = makeEnv();
    net = installFetch();
    const many = Array.from({ length: 150 }, (_, i) => [`guest${i}@example.com`, 'Guest']);
    await seed(env, many);
    const res = await runReminders(env, new Date('2026-03-13T17:01:00Z'), { bulkMax: 100 });
    assert.equal(res.sent, 150);
    assert.equal(net.count('POST', '/events/bulk'), 2);
    assert.ok(env.DB.rows().every(r => r.sent_1day === SENT));
  });
});
