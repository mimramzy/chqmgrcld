import Dexie from 'dexie';

export const ldb = new Dexie('chequemanager');
ldb.version(1).stores({ cheques: 'id,status,direction,cheque_date', outbox: '++n', meta: 'k' });

// Same workflow rules as the server (db/schema.sql: status_transitions).
export const NEXT = {
  draft: ['open', 'cancelled'], open: ['deposited', 'stopped', 'cancelled', 'expired'],
  deposited: ['in_clearing', 'cleared', 'returned'], in_clearing: ['cleared', 'returned'],
  returned: ['open', 'deposited', 'cancelled'], expired: ['cancelled'], stopped: ['cancelled'],
  cleared: [], cancelled: [],
};
export const getMeta = async (k) => (await ldb.meta.get(k))?.v;
export const setMeta = (k, v) => ldb.meta.put({ k, v });

async function deviceId() {
  let d = await getMeta('device');
  if (!d) { d = crypto.randomUUID(); await setMeta('device', d); }
  return d;
}
export async function saveCheque(c, epoch) {
  await ldb.transaction('rw', ldb.cheques, ldb.outbox, async () => {
    await ldb.cheques.put(c);
    await ldb.outbox.add({ key: crypto.randomUUID(), op: 'upsert', data: c, epoch });
  });
}
export async function moveStatus(c, to, epoch) {
  if (!NEXT[c.status]?.includes(to)) throw new Error('That status change is not allowed.');
  await ldb.transaction('rw', ldb.cheques, ldb.outbox, async () => {
    await ldb.cheques.put({ ...c, status: to });
    await ldb.outbox.add({ key: crypto.randomUUID(), op: 'status', data: { id: c.id, status: to }, epoch });
  });
}

// Push queued changes, then pull everything newer than our cursor.
export async function sync() {
  if (!navigator.onLine) return { offline: true };
  const device = await deviceId();
  const conflicts = [];
  const queue = await ldb.outbox.orderBy('n').toArray();
  if (queue.length) {
    const r = await fetch('/api/sync', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mutations: queue.map((q) => ({ ...q, device })) }) });
    if (r.status === 401) return { auth: true };
    if (!r.ok) throw new Error('Sync failed. Will retry.');
    const { results } = await r.json();
    for (const res of results) {
      const q = queue.find((x) => x.key === res.key);
      if (!q) continue;
      if (res.ok) await ldb.outbox.delete(q.n);
      else if (res.error !== 'error') { await ldb.outbox.delete(q.n); conflicts.push({ no: q.data.cheque_no, error: res.error }); }
    }
  }
  const pending = new Set((await ldb.outbox.toArray()).map((m) => m.data.id));
  let cursor = conflicts.length ? 0 : (await getMeta('cursor')) || 0;
  for (;;) {
    const r = await fetch('/api/sync?cursor=' + cursor);
    if (r.status === 401) return { auth: true };
    if (!r.ok) throw new Error('Sync failed. Will retry.');
    const d = await r.json();
    await setMeta('account', d.account);
    for (const c of d.cheques) {
      if (pending.has(c.id)) continue;
      if (c.deleted_at) await ldb.cheques.delete(c.id); else await ldb.cheques.put(c);
    }
    cursor = d.cursor;
    await setMeta('cursor', cursor);
    if (!d.more) break;
  }
  return { conflicts };
}
