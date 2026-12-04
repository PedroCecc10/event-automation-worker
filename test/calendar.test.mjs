import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIcs, escText, fold } from '../src/calendar.js';
import worker from '../src/index.js';

const BASE = 'https://events.example.com';
const Q = 'title=Pricing%2C%20Part%202%3B%20Q%26A&start=20260314T170000Z&end=20260314T180000Z'
  + '&join=https%3A%2F%2Fmeetings.example.com%2Fj%2F4401';
const get = (path, ua = 'Mozilla/5.0 (Macintosh)') =>
  worker.fetch(new Request(`${BASE}${path}`, { headers: { 'user-agent': ua } }), {}, { waitUntil() {} });

describe('ics file', () => {
  it('escapes text values', () => {
    assert.equal(escText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  });

  it('folds long lines at 75 bytes without splitting characters', () => {
    const line = 'SUMMARY:' + 'Ünïcödé '.repeat(20);
    const parts = fold(line).split('\r\n');
    assert.ok(parts.length > 1);
    for (const p of parts) assert.ok(new TextEncoder().encode(p).length <= 75);
    assert.equal(parts.map((p, i) => (i ? p.slice(1) : p)).join(''), line);
  });

  it('gives the same event the same UID', () => {
    const ev = { title: 'Office hours', start: '20260314T170000Z', end: '20260314T180000Z', join: '', host: 'events.example.com' };
    const uid = s => s.match(/^UID:.*$/m)[0];
    assert.equal(uid(buildIcs(ev)), uid(buildIcs({ ...ev, now: new Date('2027-01-01') })));
    assert.notEqual(uid(buildIcs(ev)), uid(buildIcs({ ...ev, start: '20260321T170000Z' })));
  });

  it('serves the file with CRLF line endings', async () => {
    const res = await get(`/ics?${Q}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/calendar/);
    const body = await res.text();
    assert.ok(body.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.match(body, /SUMMARY:Pricing\\, Part 2\\; Q&A\r\n/);
    assert.match(body, /DTSTART:20260314T170000Z\r\n/);
  });

  it('refuses bad times and non-https join links', async () => {
    assert.equal((await get('/ics?start=2026-03-14&end=20260314T180000Z')).status, 400);
    assert.equal((await get('/ics?start=20260314T180000Z&end=20260314T170000Z')).status, 400);
    assert.equal((await get('/ics?start=20260314T170000Z&end=20260314T180000Z&join=javascript%3Aalert(1)')).status, 400);
  });
});

describe('add-to-calendar page', () => {
  it('sends Android straight to Google Calendar', async () => {
    const res = await get(`/add?${Q}`, 'Mozilla/5.0 (Linux; Android 15)');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^https:\/\/calendar\.google\.com\//);
  });

  it('offers a webcal link elsewhere and escapes the title', async () => {
    const res = await get('/add?title=%3Cb%3EHi%3C%2Fb%3E&start=20260314T170000Z&end=20260314T180000Z');
    const html = await res.text();
    assert.match(html, /href="webcal:\/\/events\.example\.com\/ics\?/);
    assert.ok(!html.includes('<b>Hi'));
  });
});
