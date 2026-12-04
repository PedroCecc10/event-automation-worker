// Small helpers shared by the routes.

// ISO time without milliseconds: 2026-03-14T17:00:00Z. Stored in this form so that
// SQL string comparisons ("send_1day <= now") order correctly.
export const iso = d => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const errText = e => String((e && e.message) || e).slice(0, 300);

export const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { 'content-type': 'application/json' } });

export const listFromEnv = v => String(v || '').split(/[\s,]+/).filter(Boolean);

export const sleep = ms => new Promise(ok => setTimeout(ok, ms));

// Constant-time string compare, so a wrong key takes as long to reject as a nearly right one.
export function safeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// MODE decides who does the work while the old automations are still running:
//   forward  relay every webhook to the legacy automation and do nothing else
//   shadow   relay, then dry-run the whole pipeline: reads happen, writes are only logged
//   live     the worker does everything, nothing is relayed
// An unset or misspelt value runs live: after cutover the legacy automation is switched off,
// so relaying to it would silently drop sign-ups.
export function readMode(env) {
  const raw = String(env.MODE ?? '').trim().toLowerCase();
  return ['forward', 'shadow', 'live'].includes(raw) ? { mode: raw, known: true } : { mode: 'live', known: false };
}
