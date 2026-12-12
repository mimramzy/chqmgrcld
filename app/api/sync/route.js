import { db } from '@/lib/db';
import { getSession } from '@/lib/auth';
export const dynamic = 'force-dynamic';
const J = (b, status = 200) => Response.json(b, { status });
const DIRS = ['issued', 'received'];

export async function GET(req) {
  const s = await getSession();
  if (!s) return J({ error: 'unauthenticated' }, 401);
  const cursor = Number(new URL(req.url).searchParams.get('cursor') || 0);
  const sql = db();
  const [account] = await sql`SELECT name, currency_code, currency_epoch FROM accounts WHERE id=${s.aid}`;
  const rows = await sql`SELECT id, direction, cheque_no, amount_minor, to_char(cheque_date,'YYYY-MM-DD') AS cheque_date,
      status, party_name, notes, is_post_dated, needs_review, version, server_seq, deleted_at
    FROM cheques WHERE account_id=${s.aid} AND server_seq > ${cursor} ORDER BY server_seq LIMIT 500`;
  const cheques = rows.map((r) => ({ ...r, amount_minor: Number(r.amount_minor), server_seq: Number(r.server_seq) }));
  return J({ account, cheques, cursor: cheques.length ? cheques[cheques.length - 1].server_seq : cursor, more: rows.length === 500 });
}

export async function POST(req) {
  const s = await getSession();
  if (!s) return J({ error: 'unauthenticated' }, 401);
  if (s.role === 'viewer') return J({ error: 'read-only' }, 403);
  const { mutations = [] } = await req.json();
  const sql = db();
  const [acc] = await sql`SELECT currency_epoch FROM accounts WHERE id=${s.aid}`;
  const results = [];
  for (const m of mutations) {
    try {
      const seen = await sql`SELECT 1 FROM sync_mutations WHERE idempotency_key=${m.key}`;
      if (seen.length) { results.push({ key: m.key, ok: true }); continue; }
      const c = m.data;
      if (m.op === 'upsert') {
        if (!DIRS.includes(c.direction) || !String(c.cheque_no || '').trim() || !Number.isSafeInteger(c.amount_minor) || c.amount_minor < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(c.cheque_date))
          throw Object.assign(new Error('Invalid cheque data'), { code: 'bad' });
        const stale = Number(m.epoch) < acc.currency_epoch;
        await sql`INSERT INTO cheques (id,account_id,direction,cheque_no,amount_minor,cheque_date,status,party_name,notes,is_post_dated,created_epoch,needs_review,created_by,updated_by)
          VALUES (${c.id},${s.aid},${c.direction},${String(c.cheque_no).trim()},${c.amount_minor},${c.cheque_date},${c.status || 'open'},${c.party_name || null},${c.notes || null},${!!c.is_post_dated},${Number(m.epoch) || 1},${stale},${s.uid},${s.uid})
          ON CONFLICT (id) DO UPDATE SET direction=EXCLUDED.direction, cheque_no=EXCLUDED.cheque_no, amount_minor=EXCLUDED.amount_minor,
            cheque_date=EXCLUDED.cheque_date, party_name=EXCLUDED.party_name, notes=EXCLUDED.notes, is_post_dated=EXCLUDED.is_post_dated,
            needs_review = cheques.needs_review OR EXCLUDED.needs_review, updated_by=EXCLUDED.updated_by
          WHERE cheques.account_id = EXCLUDED.account_id`;
      } else if (m.op === 'status') {
        const r = await sql`UPDATE cheques SET status=${c.status}, updated_by=${s.uid} WHERE id=${c.id} AND account_id=${s.aid} AND deleted_at IS NULL RETURNING id`;
        if (!r.length) throw Object.assign(new Error('Cheque not found'), { code: 'bad' });
      } else throw Object.assign(new Error('Unknown operation'), { code: 'bad' });
      await sql`INSERT INTO sync_mutations (idempotency_key,account_id,device_id) VALUES (${m.key},${s.aid},${m.device})`;
      results.push({ key: m.key, ok: true });
    } catch (e) {
      const error = e.code === 'CH001' ? 'invalid_transition' : e.code === '23505' ? 'duplicate_cheque_no' : e.code === 'bad' ? 'invalid' : 'error';
      results.push({ key: m.key, ok: false, error, message: e.message });
    }
  }
  return J({ results });
}
