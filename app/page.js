'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ldb, NEXT, getMeta, setMeta, saveCheque, moveStatus, sync } from '@/lib/local';

const ORDER = ['open', 'deposited', 'in_clearing', 'cleared', 'returned', 'stopped', 'cancelled', 'expired'];
const LABEL = { open: 'Open', deposited: 'Deposited', in_clearing: 'In clearing', cleared: 'Cleared', returned: 'Returned', stopped: 'Stopped', cancelled: 'Cancelled', expired: 'Expired', draft: 'Draft' };
const lbl = (s, d) => (s === 'open' && d !== 'all' ? (d === 'issued' ? 'Issued' : 'Received') : LABEL[s]);
const today = () => new Date().toLocaleDateString('en-CA');

function makeMoney(code) {
  const f = new Intl.NumberFormat(undefined, { style: 'currency', currency: code });
  const dg = f.resolvedOptions().maximumFractionDigits;
  return { fmt: (m) => f.format(m / 10 ** dg), toMinor: (t) => Math.round(parseFloat(t) * 10 ** dg) };
}

async function enter(setMe, setAcct) {
  const r = await fetch('/api/auth');
  if (!r.ok) return false;
  const d = await r.json();
  const old = await getMeta('aid');
  if (old && old !== d.account.id) { await ldb.cheques.clear(); await ldb.outbox.clear(); await setMeta('cursor', 0); }
  await setMeta('aid', d.account.id); await setMeta('me', d.user); await setMeta('account', d.account);
  setMe(d.user); setAcct(d.account);
  return true;
}

function AuthForm({ onDone }) {
  const [mode, setMode] = useState('login');
  const [f, setF] = useState({ currency: 'LKR' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const cur = useMemo(() => { const n = new Intl.DisplayNames('en', { type: 'currency' }); return Intl.supportedValuesOf('currency').map((c) => [c, n.of(c)]); }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function submit(e) {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      const r = await fetch('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...f, action: mode }) });
      const d = await r.json();
      if (!r.ok) setErr(d.error); else await onDone();
    } catch { setErr('No internet. Connect once to sign in; after that the app works offline.'); }
    setBusy(false);
  }
  return (
    <div className="wrap">
      <h1>Cheque Manager</h1>
      <p className="sub">Every cheque, by status, even without internet.</p>
      <form className="card" onSubmit={submit}>
        {mode === 'register' && (<>
          <label htmlFor="n">Your name</label><input id="n" required onChange={set('name')} />
          <label htmlFor="c">Company name</label><input id="c" required onChange={set('company')} />
          <label htmlFor="cu">Currency for all amounts</label>
          <select id="cu" value={f.currency} onChange={set('currency')}>{cur.map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}</select>
        </>)}
        <label htmlFor="e">Email</label><input id="e" type="email" required onChange={set('email')} />
        <label htmlFor="p">Password</label><input id="p" type="password" minLength={8} required onChange={set('password')} />
        {err && <p className="msg" role="alert">{err}</p>}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="primary" disabled={busy}>{mode === 'login' ? 'Log in' : 'Create account'}</button>
          <button type="button" onClick={() => setMode(mode === 'login' ? 'register' : 'login')}>{mode === 'login' ? 'New company? Register' : 'Have an account? Log in'}</button>
        </div>
      </form>
    </div>
  );
}

export default function Page() {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState(null);
  const [acct, setAcct] = useState(null);
  const [rows, setRows] = useState([]);
  const [pend, setPend] = useState(new Set());
  const [dir, setDir] = useState('all');
  const [sel, setSel] = useState('open');
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [online, setOnline] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    setRows(await ldb.cheques.toArray());
    setPend(new Set((await ldb.outbox.toArray()).map((m) => m.data.id)));
  }, []);
  const doSync = useCallback(async () => {
    setBusy(true);
    try {
      const r = await sync();
      if (r.auth) setMe(null);
      if (r.conflicts?.length) setMsg(r.conflicts.map((c) => `Cheque ${c.no} was rejected (${c.error.replace('_', ' ')}) and has been reset to the server version.`).join(' '));
      const a = await getMeta('account'); if (a) setAcct((p) => ({ ...p, ...a }));
    } catch (e) { setMsg(e.message); }
    await load(); setBusy(false);
  }, [load]);

  useEffect(() => {
    (async () => {
      if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
      const m = await getMeta('me'), a = await getMeta('account');
      if (m && a) { setMe(m); setAcct(a); }
      setReady(true);
      try { await enter(setMe, setAcct); } catch {}
    })();
    const up = () => setOnline(navigator.onLine);
    up(); addEventListener('online', up); addEventListener('offline', up);
    return () => { removeEventListener('online', up); removeEventListener('offline', up); };
  }, []);
  useEffect(() => {
    if (!me) return;
    load(); doSync();
    const t = setInterval(doSync, 60000);
    addEventListener('online', doSync);
    return () => { clearInterval(t); removeEventListener('online', doSync); };
  }, [me, load, doSync]);

  const money = useMemo(() => (acct ? makeMoney(acct.currency_code) : null), [acct?.currency_code]);
  const inDir = useMemo(() => rows.filter((c) => dir === 'all' || c.direction === dir), [rows, dir]);
  const board = useMemo(() => {
    const b = Object.fromEntries(ORDER.map((s) => [s, { n: 0, t: 0 }]));
    inDir.forEach((c) => { if (b[c.status]) { b[c.status].n++; b[c.status].t += c.amount_minor; } });
    return b;
  }, [inDir]);
  const list = useMemo(() => {
    const k = q.trim().toLowerCase();
    return inDir.filter((c) => (!k && c.status === sel) || (k && `${c.cheque_no} ${c.party_name || ''}`.toLowerCase().includes(k)))
      .sort((a, b) => a.cheque_date.localeCompare(b.cheque_date));
  }, [inDir, sel, q]);

  async function add(e) {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(e.target));
    const amount_minor = money.toMinor(d.amount);
    if (!Number.isFinite(amount_minor) || amount_minor < 0) return setMsg('Enter a valid amount.');
    await saveCheque({ id: crypto.randomUUID(), direction: d.direction, cheque_no: d.cheque_no.trim(), party_name: d.party.trim(),
      amount_minor, cheque_date: d.date, status: 'open', is_post_dated: d.date > today(), notes: d.notes.trim(), needs_review: false, version: 0 }, acct.currency_epoch);
    e.target.reset(); setAdding(false); setMsg(''); await load(); doSync();
  }
  async function move(c, to) {
    try { await moveStatus(c, to, acct.currency_epoch); await load(); doSync(); } catch (e) { setMsg(e.message); }
  }
  async function logout() {
    if (pend.size && !confirm(`${pend.size} change(s) have not synced yet and will be lost. Log out anyway?`)) return;
    try { await fetch('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'logout' }) }); } catch {}
    await Promise.all([ldb.cheques.clear(), ldb.outbox.clear(), ldb.meta.clear()]);
    setMe(null); setAcct(null); setRows([]);
  }

  if (!ready) return null;
  if (!me || !acct) return <AuthForm onDone={() => enter(setMe, setAcct)} />;
  const canEdit = me.role !== 'viewer';

  return (
    <div className="wrap">
      <div className="top">
        <div><h1>{acct.name}</h1><span className="sub">{me.name} · amounts in {acct.currency_code}</span></div>
        <div className="row" style={{ flex: '0 0 auto', alignItems: 'center' }}>
          <span className={'pill' + (online ? '' : ' off')}>{online ? 'Online' : 'Offline'}</span>
          <span className="pill">{pend.size ? `${pend.size} waiting to sync` : 'All synced'}</span>
          <button onClick={doSync} disabled={busy || !online}>{busy ? 'Syncing…' : 'Sync now'}</button>
          <button onClick={logout}>Log out</button>
        </div>
      </div>
      {msg && <p className="msg" role="alert" onClick={() => setMsg('')}>{msg} (tap to dismiss)</p>}

      <div className="seg" role="group" aria-label="Direction">
        {[['all', 'All'], ['issued', 'Issued by us'], ['received', 'Received']].map(([k, t]) => (
          <button key={k} aria-pressed={dir === k} onClick={() => setDir(k)}>{t}</button>))}
      </div>
      <div className="board">
        {ORDER.map((s) => (
          <button key={s} className="tile" aria-pressed={sel === s && !q} onClick={() => { setSel(s); setQ(''); }}>
            <b>{board[s].n}</b>{lbl(s, dir)}<br /><span>{money.fmt(board[s].t)}</span>
          </button>))}
      </div>

      <h2>{q ? 'Search results' : lbl(sel, dir) + ' cheques'}</h2>
      <div className="row">
        <input aria-label="Search by cheque number or name" placeholder="Search cheque number or name" value={q} onChange={(e) => setQ(e.target.value)} />
        {canEdit && <button className="primary" style={{ flex: '0 0 auto' }} onClick={() => setAdding(!adding)}>{adding ? 'Close' : 'Add cheque'}</button>}
      </div>

      {adding && (
        <form className="card" onSubmit={add}>
          <label htmlFor="d">Type</label>
          <select id="d" name="direction"><option value="received">Received (we collect)</option><option value="issued">Issued (we pay)</option></select>
          <div className="row">
            <div><label htmlFor="no">Cheque number</label><input id="no" name="cheque_no" required /></div>
            <div><label htmlFor="am">Amount ({acct.currency_code})</label><input id="am" name="amount" inputMode="decimal" required /></div>
          </div>
          <div className="row">
            <div><label htmlFor="dt">Cheque date</label><input id="dt" name="date" type="date" defaultValue={today()} required /></div>
            <div><label htmlFor="pa">Payer or payee</label><input id="pa" name="party" /></div>
          </div>
          <label htmlFor="nt">Notes</label><textarea id="nt" name="notes" rows={2} />
          <div style={{ marginTop: 12 }}><button className="primary">Save cheque</button></div>
        </form>)}

      {!list.length && <p className="sub">{q ? 'No cheque matches that search.' : `No ${lbl(sel, dir).toLowerCase()} cheques yet.`}</p>}
      {list.map((c) => (
        <div className="chq" key={c.id}>
          <div className="l1"><b>#{c.cheque_no}{c.party_name ? ' · ' + c.party_name : ''}</b><span className="amt">{money.fmt(c.amount_minor)}</span></div>
          <div className="sub">
            {c.direction === 'issued' ? 'Issued' : 'Received'} · dated {c.cheque_date}{c.is_post_dated && c.cheque_date > today() ? ' (post-dated)' : ''}{' '}
            <span className={'chip s-' + c.status}>{LABEL[c.status]}</span>
            {pend.has(c.id) && <> · not synced yet</>}{c.needs_review && <> · check the amount</>}
          </div>
          {c.notes && <div className="sub">{c.notes}</div>}
          {canEdit && NEXT[c.status].length > 0 && (
            <div className="acts">{NEXT[c.status].map((s) => <button key={s} onClick={() => move(c, s)}>Mark {LABEL[s].toLowerCase()}</button>)}</div>)}
        </div>))}
    </div>
  );
}
