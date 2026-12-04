// A small stand-in for Cloudflare D1 on Node's built-in SQLite, for tests only.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const stmt = (sql, params = []) => ({
    // D1 refuses more than 100 bound parameters. Node's SQLite allows far more, so without this
    // check a long "IN (?,?,...)" would pass here and fail only in production.
    bind: (...p) => {
      if (p.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${p.length})`);
      return stmt(sql, p);
    },
    async run() {
      const r = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    async all() { return { success: true, results: db.prepare(sql).all(...params) }; },
    async first() { return db.prepare(sql).get(...params) ?? null; },
  });
  return {
    prepare: sql => stmt(sql),
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    rows: (where = '1=1') => db.prepare(`SELECT * FROM registrations WHERE ${where} ORDER BY id`).all(),
  };
}
