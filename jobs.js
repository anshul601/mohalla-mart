// Background housekeeping. Safe with several API instances: a transaction-level advisory lock lets only one run at a time.
const HOUR = 3600e3;
async function hourly(pool) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    if (!(await c.query('select pg_try_advisory_xact_lock(7001) ok')).rows[0].ok) return c.query('rollback');
    await c.query(`delete from otp_codes where expires_at < now() - interval '1 day'`);
    await c.query(`delete from rider_locations where recorded_at < now() - interval '30 days'`);
    // online orders never paid within 30 min: cancel and put the stock back
    const stale = await c.query(`select o.id from orders o join payments p on p.order_id=o.id
      where p.method='online' and p.status='pending' and o.status='placed' and o.placed_at < now() - interval '30 minutes' for update of o`);
    for (const { id } of stale.rows) {
      await c.query(`update orders set status='cancelled' where id=$1`, [id]);
      await c.query('update items i set stock_qty=i.stock_qty+oi.quantity from order_items oi where oi.order_id=$1 and oi.item_id=i.id', [id]);
    }
    await c.query('commit');
    if (stale.rowCount) console.log(`jobs: cancelled ${stale.rowCount} unpaid online orders`);
  } catch (e) { await c.query('rollback').catch(() => {}); console.error('jobs failed', e); } finally { c.release(); }
}
async function heartbeat(pool) {          // an uptime service (e.g. healthchecks.io) alerts you when these pings stop
  try { await pool.query('select 1'); if (process.env.HEARTBEAT_URL) await fetch(process.env.HEARTBEAT_URL, { signal: AbortSignal.timeout(8000) }); } catch (e) { console.error('heartbeat failed', e.message); }
}
exports.start = pool => {
  hourly(pool); heartbeat(pool);
  setInterval(() => hourly(pool), HOUR).unref(); setInterval(() => heartbeat(pool), 5 * 60e3).unref();
};
