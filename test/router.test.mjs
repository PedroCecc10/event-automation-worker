import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import worker from '../src/index.js';
import { installFetch, makeCtx, makeEnv, signupBody } from './helpers/fake-services.mjs';

const post = (env, ctx, body, key = env.WEBHOOK_KEY) => worker.fetch(new Request('https://events.example.com/hooks/signup', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-key': key || '' }, body: JSON.stringify(body),
}), env, ctx);

let net;
afterEach(() => net?.restore());

describe('signup webhook', () => {
  it('refuses a missing or wrong key', async () => {
    const env = makeEnv();
    net = installFetch();
    assert.equal((await post(env, makeCtx(), signupBody(), '')).status, 403);
    assert.equal((await post(env, makeCtx(), signupBody(), 'wrong')).status, 403);
    assert.equal(net.calls.length, 0);
  });

  it('forward mode relays the webhook unchanged and does nothing else', async () => {
    const env = makeEnv({ MODE: 'forward' });
    net = installFetch();
    const ctx = makeCtx();
    const res = await post(env, ctx, signupBody());
    await ctx.done();
    assert.equal(res.status, 200);
    assert.deepEqual(net.calls.map(c => `${c.method} ${c.host}${c.path}`), ['POST legacy-automation.example.com/hooks/signup']);
    assert.deepEqual(net.calls[0].body, signupBody());
    assert.equal(env.DB.rows().length, 0);
  });

  it('shadow mode relays, then logs a dry run', async () => {
    const env = makeEnv({ MODE: 'shadow' });
    net = installFetch();
    const ctx = makeCtx();
    const res = await post(env, ctx, signupBody());
    await ctx.done();
    assert.equal(res.status, 202);
    assert.equal(net.count('POST', '/hooks/signup'), 1);
    assert.equal(net.count('POST', '/events/4401/registrants'), 0);
    assert.equal(env.DB.rows()[0].mode, 'shadow');
  });

  it('answers 502 when the relay fails, so the sender retries', async () => {
    const env = makeEnv({ MODE: 'shadow' });
    net = installFetch({ 'POST /hooks/signup': () => ({ status: 500, body: {} }) });
    const res = await post(env, makeCtx(), signupBody());
    assert.equal(res.status, 502);
    assert.equal(env.DB.rows().length, 0);
  });

  it('runs listed test events live while everything else is relayed', async () => {
    const env = makeEnv({ MODE: 'forward', LIVE_EVENT_IDS: '4401' });
    net = installFetch();
    const ctx = makeCtx();
    const res = await post(env, ctx, signupBody());
    await ctx.done();
    assert.equal((await res.json()).mode, 'live');
    assert.equal(net.count('POST', '/hooks/signup'), 0);
    assert.equal(net.count('POST', '/events/4401/registrants'), 1);
  });

  it('runs live when MODE is unset or misspelt', async () => {
    const env = makeEnv({ MODE: ' Liev ' });
    net = installFetch();
    const ctx = makeCtx();
    await post(env, ctx, signupBody({ email: 'tessa.varga@example.com', first_name: 'Tessa' }));
    await ctx.done();
    assert.equal(env.DB.rows()[0].status, 'done');
  });
});

describe('admin view', () => {
  it('needs the admin key and lists shadow rows', async () => {
    const env = makeEnv({ MODE: 'shadow' });
    net = installFetch();
    const ctx = makeCtx();
    await post(env, ctx, signupBody({ email: 'leo.marchetti@example.com', first_name: 'Leo' }));
    await ctx.done();

    const view = key => worker.fetch(new Request('https://events.example.com/admin?view=shadow', { headers: { 'x-admin-key': key } }), env, ctx);
    assert.equal((await view(env.WEBHOOK_KEY)).status, 403);
    const out = await (await view(env.ADMIN_KEY)).json();
    assert.equal(out.rows.length, 1);
    assert.equal(out.rows[0].email, 'leo.marchetti@example.com');
    assert.ok(out.rows[0].steps.register.planned);
  });
});
