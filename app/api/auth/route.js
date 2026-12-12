import bcrypt from 'bcryptjs';
import { db } from '@/lib/db';
import { setSession, getSession, clearSession } from '@/lib/auth';
export const dynamic = 'force-dynamic';
const J = (b, status = 200) => Response.json(b, { status });

export async function GET() {
  const s = await getSession();
  if (!s) return J({ error: 'unauthenticated' }, 401);
  const sql = db();
  const [a] = await sql`SELECT id, name, currency_code, currency_epoch FROM accounts WHERE id=${s.aid}`;
  const [u] = await sql`SELECT name FROM users WHERE id=${s.uid}`;
  if (!a || !u) return J({ error: 'unauthenticated' }, 401);
  return J({ user: { name: u.name, role: s.role }, account: a });
}

export async function POST(req) {
  const b = await req.json();
  const sql = db();
  if (b.action === 'logout') { await clearSession(); return J({ ok: true }); }
  const email = String(b.email || '').trim().toLowerCase();
  if (b.action === 'register') {
    const cur = String(b.currency || '').toUpperCase();
    if (!email.includes('@') || String(b.password || '').length < 8 || !b.name || !b.company)
      return J({ error: 'Enter your name, company, a valid email and a password of 8+ characters.' }, 400);
    if (!Intl.supportedValuesOf('currency').includes(cur)) return J({ error: 'Choose a valid currency.' }, 400);
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits;
    const cname = new Intl.DisplayNames('en', { type: 'currency' }).of(cur);
    const aid = crypto.randomUUID(), uid = crypto.randomUUID();
    const hash = await bcrypt.hash(b.password, 10);
    try {
      await sql.transaction([
        sql`INSERT INTO currencies (code,name,minor_unit_digits) VALUES (${cur},${cname},${digits}) ON CONFLICT DO NOTHING`,
        sql`INSERT INTO accounts (id,name,currency_code) VALUES (${aid},${b.company},${cur})`,
        sql`INSERT INTO users (id,email,name,password_hash) VALUES (${uid},${email},${b.name},${hash})`,
        sql`INSERT INTO memberships (account_id,user_id,role) VALUES (${aid},${uid},'owner')`,
      ]);
    } catch (e) {
      return J({ error: e.code === '23505' ? 'That email is already registered. Log in instead.' : 'Could not create the account.' }, e.code === '23505' ? 409 : 500);
    }
    await setSession({ uid, aid, role: 'owner' });
    return J({ ok: true });
  }
  if (b.action === 'login') {
    const [u] = await sql`SELECT u.id, u.password_hash, m.account_id, m.role FROM users u
      JOIN memberships m ON m.user_id=u.id AND m.status='active' WHERE u.email=${email} LIMIT 1`;
    if (!u || !u.password_hash || !(await bcrypt.compare(String(b.password || ''), u.password_hash)))
      return J({ error: 'Email or password is incorrect.' }, 401);
    await setSession({ uid: u.id, aid: u.account_id, role: u.role });
    return J({ ok: true });
  }
  return J({ error: 'bad request' }, 400);
}
