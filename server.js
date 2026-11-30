require('dotenv').config();
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3'), sharp = require('sharp');
const Sentry = process.env.SENTRY_DSN ? require('@sentry/node') : null; Sentry?.init({ dsn: process.env.SENTRY_DSN, environment: process.env.NODE_ENV });
const express = require('express'), helmet = require('helmet'), cors = require('cors'), rateLimit = require('express-rate-limit'),
  jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs'), multer = require('multer'), { Pool } = require('pg'),
  { z } = require('zod'), path = require('path'), fs = require('fs'), crypto = require('crypto');

const { DATABASE_URL, JWT_SECRET, CORS_ORIGIN = '', PORT = 3000 } = process.env;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
if (!DATABASE_URL || !JWT_SECRET || JWT_SECRET.length < 32) { console.error('Set DATABASE_URL and a JWT_SECRET of 32+ characters'); process.exit(1); }
if (process.env.NODE_ENV === 'production') {
  const miss = ['TWILIO_SID', 'TWILIO_TOKEN', 'TWILIO_FROM', 'S3_BUCKET', 'S3_PUBLIC_URL'].filter(k => !process.env[k]);
  if (process.env.SMS_PROVIDER !== 'twilio' || miss.length) { console.error('Production needs SMS_PROVIDER=twilio and: ' + miss.join(', ')); process.exit(1); }
}
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
const q = (t, p) => pool.query(t, p);
const httpErr = (status, error) => Object.assign(new Error(error), { status });
const h = fn => (req, res, next) => fn(req, res, next).catch(next);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const { RZP_KEY_ID, RZP_KEY_SECRET, RZP_WEBHOOK_SECRET } = process.env;
const rzp = async (method, p, body) => {
  const r = await fetch('https://api.razorpay.com/v1' + p, { method, signal: AbortSignal.timeout(8000), body: JSON.stringify(body),
    headers: { Authorization: 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64'), 'Content-Type': 'application/json' } });
  if (!r.ok) { console.error('razorpay', r.status, await r.text()); throw httpErr(502, 'Payment provider error. Try again.'); }
  return r.json();
};
// Images are re-encoded (strips metadata, rejects fake image files) then stored in S3, or on disk in development.
const s3 = process.env.S3_BUCKET ? new S3Client({ region: process.env.S3_REGION || 'ap-south-1', endpoint: process.env.S3_ENDPOINT || undefined, forcePathStyle: !!process.env.S3_ENDPOINT }) : null;
async function saveImage(buf) {
  let out; try { out = await sharp(buf).rotate().resize(800, 800, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer(); } catch { throw httpErr(400, 'That file is not a valid image'); }
  const name = crypto.randomUUID() + '.webp';
  if (s3) { await s3.send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: 'items/' + name, Body: out, ContentType: 'image/webp', CacheControl: 'public,max-age=31536000,immutable' })); return `${process.env.S3_PUBLIC_URL.replace(/\/$/, '')}/items/${name}`; }
  fs.writeFileSync(path.join(UPLOAD_DIR, name), out); return '/uploads/' + name;
}

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: CORS_ORIGIN.split(',').filter(Boolean) }));
app.post('/api/webhooks/razorpay', express.raw({ type: '*/*', limit: '100kb' }), h(async (req, res) => {   // raw body is needed to check the signature
  if (!RZP_WEBHOOK_SECRET) throw httpErr(503, 'Webhook not configured');
  if (!safeEq(req.headers['x-razorpay-signature'] || '', crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(req.body).digest('hex'))) throw httpErr(400, 'Bad signature');
  const ev = JSON.parse(req.body), p = ev.payload?.payment?.entity;
  if (p && ev.event === 'payment.captured') await q(`update payments set status='paid',paid_at=now(),razorpay_payment_id=$2 where razorpay_order_id=$1 and status='pending'`, [p.order_id, p.id]);
  res.sendStatus(200);
}));
app.use(express.json({ limit: '100kb' }));
app.use('/api', rateLimit({ windowMs: 15 * 60e3, limit: 600, standardHeaders: true, legacyHeaders: false }));
const authLimit = rateLimit({ windowMs: 15 * 60e3, limit: 10, standardHeaders: true, legacyHeaders: false });
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', setHeaders: r => r.set('X-Content-Type-Options', 'nosniff') }));
if (fs.existsSync(path.join(__dirname, 'public'))) app.use(express.static(path.join(__dirname, 'public')));

// ---- auth -------------------------------------------------------------
const auth = (...roles) => h(async (req, res, next) => {
  let p; try { p = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), JWT_SECRET); } catch { throw httpErr(401, 'Please log in'); }
  const { rows } = await q('select id, role, extract(epoch from pwd_changed_at) pc from users where id=$1 and is_active', [p.id]);   // deactivated users lose access at once
  if (!rows[0] || p.iat < Math.floor(rows[0].pc)) throw httpErr(401, 'Please log in again');   // a password reset signs out older sessions
  if (roles.length && !roles.includes(rows[0].role)) throw httpErr(403, 'Not allowed');
  req.u = rows[0]; next();
});
const sign = u => jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '12h' });
const phone = z.string().regex(/^\d{10,15}$/, 'Phone must be 10-15 digits');
const pass = z.string().min(8).max(72);
const pub = u => ({ id: u.id, role: u.role, name: u.full_name });

const hashOtp = (ph, purpose, code) => crypto.createHmac('sha256', JWT_SECRET).update(`${ph}:${purpose}:${code}`).digest('hex');
async function sendSms(to, text) {   // swap this one function to use MSG91, Fast2SMS, etc.
  if ((process.env.SMS_PROVIDER || 'console') === 'console') return console.log(`[SMS to ${to}] ${text}`);
  const { TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM, DEFAULT_COUNTRY_CODE = '91' } = process.env;
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, { method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: '+' + (to.length === 10 ? DEFAULT_COUNTRY_CODE : '') + to, From: TWILIO_FROM, Body: text }) });
  if (!r.ok) { console.error('sms', r.status); throw httpErr(502, 'Could not send the SMS. Try again shortly.'); }
}
async function checkOtp(ph, purpose, code) {
  const r = (await q(`select id,code_hash,attempts from otp_codes where phone=$1 and purpose=$2 and consumed_at is null and expires_at>now() order by id desc limit 1`, [ph, purpose])).rows[0];
  if (!r || r.attempts >= 5) throw httpErr(400, 'Code expired. Ask for a new one.');
  if (!safeEq(r.code_hash, hashOtp(ph, purpose, code))) { await q('update otp_codes set attempts=attempts+1 where id=$1', [r.id]); throw httpErr(400, 'Wrong code'); }
  await q('update otp_codes set consumed_at=now() where id=$1', [r.id]);
}
const otp6 = z.string().regex(/^\d{6}$/, 'Code is 6 digits');
app.post('/api/auth/otp/request', authLimit, h(async (req, res) => {
  const b = z.object({ phone, purpose: z.enum(['register', 'reset']) }).parse(req.body);
  const exists = (await q('select 1 from users where phone=$1', [b.phone])).rowCount > 0;
  if ((b.purpose === 'register') === exists) return res.sendStatus(202);   // same reply either way, so numbers cannot be probed
  const r = (await q(`select count(*)::int n, max(created_at) last from otp_codes where phone=$1 and created_at>now()-interval '24 hours'`, [b.phone])).rows[0];
  if (r.n >= 10 || (r.last && Date.now() - new Date(r.last) < 60e3)) throw httpErr(429, 'Please wait a minute before asking for another code');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await q(`insert into otp_codes(phone,purpose,code_hash,expires_at) values($1,$2,$3,now()+interval '10 minutes')`, [b.phone, b.purpose, hashOtp(b.phone, b.purpose, code)]);
  await sendSms(b.phone, `Your Mohalla Mart code is ${code}. It expires in 10 minutes. Do not share it.`);
  res.sendStatus(202);
}));
app.post('/api/auth/register', authLimit, h(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), phone, password: pass, otp: otp6 }).parse(req.body);
  await checkOtp(b.phone, 'register', b.otp);
  try {
    const { rows } = await q(`insert into users(role,full_name,phone,password_hash) values('customer',$1,$2,$3) returning id,role,full_name`, [b.name, b.phone, await bcrypt.hash(b.password, 12)]);
    res.status(201).json({ token: sign(rows[0]), user: pub(rows[0]) });
  } catch (e) { throw e.code === '23505' ? httpErr(409, 'This number is already registered') : e; }
}));
app.post('/api/auth/password/reset', authLimit, h(async (req, res) => {
  const b = z.object({ phone, otp: otp6, password: pass }).parse(req.body);
  await checkOtp(b.phone, 'reset', b.otp);
  await q('update users set password_hash=$1, pwd_changed_at=now() where phone=$2 and is_active', [await bcrypt.hash(b.password, 12), b.phone]);
  res.sendStatus(204);
}));
app.post('/api/auth/login', authLimit, h(async (req, res) => {
  const b = z.object({ login: z.string().max(60), password: z.string().max(72) }).parse(req.body);
  const { rows } = await q('select * from users where (phone=$1 or username=$1) and is_active', [b.login]);
  if (!rows[0] || !(await bcrypt.compare(b.password, rows[0].password_hash))) throw httpErr(401, 'Wrong login or password');
  res.json({ token: sign(rows[0]), user: pub(rows[0]) });
}));

// ---- public catalogue -------------------------------------------------
app.get('/api/categories', h(async (_, res) => res.json((await q('select id,name from categories order by name')).rows)));
app.get('/api/vendors', h(async (_, res) => res.json((await q('select id,shop_name,area from vendors where is_active order by shop_name')).rows)));
app.get('/api/items', h(async (req, res) => {
  const { vendor = null, category = null, q: s = '' } = req.query;
  res.json((await q(`select i.id,i.name,i.price,i.image_url,i.stock_qty,c.name category,v.id vendor_id,v.shop_name from items i
    join vendors v on v.id=i.vendor_id join categories c on c.id=i.category_id
    where v.is_active and i.is_available and ($1::bigint is null or i.vendor_id=$1) and ($2::int is null or i.category_id=$2) and i.name ilike $3
    order by i.name limit 200`, [vendor, category, `%${String(s).slice(0, 50).replace(/[%_]/g, '')}%`])).rows);
}));

// ---- admin ------------------------------------------------------------
const mkUser = (c, role, b) => bcrypt.hash(b.password, 12).then(hash => c.query(`insert into users(role,full_name,phone,username,password_hash) values($1,$2,$3,$4,$5) returning id`, [role, b.owner_name || b.name, b.phone, b.username, hash]));
app.post('/api/admin/vendors', auth('admin'), h(async (req, res) => {
  const b = z.object({ shop_name: z.string().trim().min(2).max(120), owner_name: z.string().trim().min(2).max(120), phone, username: z.string().regex(/^[a-z0-9_]{3,40}$/), password: pass, area: z.string().trim().min(2).max(120), address: z.string().max(300).optional(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional() }).parse(req.body);
  const c = await pool.connect();
  try {
    await c.query('begin');
    const u = (await mkUser(c, 'vendor', b)).rows[0];
    const v = (await c.query('insert into vendors(user_id,shop_name,area,address,latitude,longitude,created_by) values($1,$2,$3,$4,$5,$6,$7) returning id', [u.id, b.shop_name, b.area, b.address, b.lat, b.lng, req.u.id])).rows[0];
    await c.query('commit'); res.status(201).json({ vendorId: v.id });
  } catch (e) { await c.query('rollback'); throw e.code === '23505' ? httpErr(409, 'Phone or username already used') : e; } finally { c.release(); }
}));
app.post('/api/admin/riders', auth('admin'), h(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), phone, username: z.string().regex(/^[a-z0-9_]{3,40}$/), password: pass }).parse(req.body);
  try { res.status(201).json({ riderId: (await mkUser(pool, 'rider', b)).rows[0].id }); } catch (e) { throw e.code === '23505' ? httpErr(409, 'Phone or username already used') : e; }
}));
app.get('/api/admin/vendors', auth('admin'), h(async (_, res) => res.json((await q('select v.id,v.shop_name,v.area,v.is_active,u.full_name owner,u.phone from vendors v join users u on u.id=v.user_id order by v.id')).rows)));
app.patch('/api/admin/vendors/:id/active', auth('admin'), h(async (req, res) => {
  const { active } = z.object({ active: z.boolean() }).parse(req.body);
  await q('update vendors set is_active=$1 where id=$2', [active, req.params.id]); res.sendStatus(204);
}));
app.get('/api/admin/summary', auth('admin'), h(async (_, res) => res.json((await q('select * from v_admin_summary')).rows[0])));

// ---- vendor items (with image upload) ---------------------------------
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 }, fileFilter: (_, f, cb) => cb(EXT[f.mimetype] ? null : httpErr(400, 'Only JPG, PNG or WebP images'), !!EXT[f.mimetype]) });
const myVendor = async uid => { const r = (await q('select id from vendors where user_id=$1 and is_active', [uid])).rows[0]; if (!r) throw httpErr(403, 'Shop not active'); return r.id; };
app.get('/api/vendor/items', auth('vendor'), h(async (req, res) => res.json((await q('select * from items where vendor_id=$1 order by id desc', [await myVendor(req.u.id)])).rows)));
app.post('/api/vendor/items', auth('vendor'), upload.single('image'), h(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), category_id: z.coerce.number().int().positive(), price: z.coerce.number().positive().max(100000), stock_qty: z.coerce.number().int().min(0).max(100000) }).parse(req.body);
  const url = req.file ? await saveImage(req.file.buffer) : null;
  try {
    res.status(201).json((await q('insert into items(vendor_id,category_id,name,price,stock_qty,image_url) values($1,$2,$3,$4,$5,$6) returning *', [await myVendor(req.u.id), b.category_id, b.name, b.price, b.stock_qty, url])).rows[0]);
  } catch (e) { throw e.code === '23505' ? httpErr(409, 'You already have an item with this name') : e; }
}));
app.patch('/api/vendor/items/:id', auth('vendor'), h(async (req, res) => {
  const b = z.object({ price: z.number().positive().max(100000).optional(), stock_qty: z.number().int().min(0).optional(), is_available: z.boolean().optional() }).parse(req.body);
  const r = await q('update items set price=coalesce($1,price),stock_qty=coalesce($2,stock_qty),is_available=coalesce($3,is_available) where id=$4 and vendor_id=$5 returning *', [b.price, b.stock_qty, b.is_available, req.params.id, await myVendor(req.u.id)]);
  if (!r.rows[0]) throw httpErr(404, 'Item not found'); res.json(r.rows[0]);
}));
app.delete('/api/vendor/items/:id', auth('vendor'), h(async (req, res) => { // hides the item; past orders keep their history
  await q('update items set is_available=false where id=$1 and vendor_id=$2', [req.params.id, await myVendor(req.u.id)]); res.sendStatus(204);
}));

// ---- orders -----------------------------------------------------------
app.post('/api/orders', auth('customer'), h(async (req, res) => {
  const b = z.object({ items: z.array(z.object({ id: z.number().int().positive(), qty: z.number().int().min(1).max(50) })).min(1).max(50),
    address: z.object({ line1: z.string().trim().min(5).max(300), landmark: z.string().max(120).optional(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional() }),
    method: z.enum(['cod', 'upi_on_delivery', 'online']) }).parse(req.body);
  const want = new Map(); b.items.forEach(i => want.set(i.id, (want.get(i.id) || 0) + i.qty));
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows } = await c.query('select i.id,i.vendor_id,i.name,i.price,i.stock_qty from items i join vendors v on v.id=i.vendor_id where i.id=any($1) and i.is_available and v.is_active for update of i', [[...want.keys()]]);
    if (rows.length !== want.size) throw httpErr(400, 'Some items are no longer available');
    const by = {};
    for (const r of rows) { const qty = want.get(Number(r.id)); if (r.stock_qty < qty) throw httpErr(409, `Not enough stock for ${r.name}`); (by[r.vendor_id] ??= []).push({ ...r, qty }); }
    const a = b.address, aid = (await c.query('insert into addresses(customer_id,line1,landmark,latitude,longitude) values($1,$2,$3,$4,$5) returning id', [req.u.id, a.line1, a.landmark, a.lat, a.lng])).rows[0].id;
    const ids = []; let grandPaise = 0;
    for (const [vid, L] of Object.entries(by)) {
      const total = L.reduce((s, x) => s + Math.round(Number(x.price) * 100) * x.qty, 0) / 100; grandPaise += Math.round(total * 100);
      const oid = (await c.query('insert into orders(customer_id,vendor_id,address_id,total_amount) values($1,$2,$3,$4) returning id', [req.u.id, vid, aid, total])).rows[0].id;
      for (const x of L) {
        await c.query('insert into order_items(order_id,item_id,item_name,unit_price,quantity) values($1,$2,$3,$4,$5)', [oid, x.id, x.name, x.price, x.qty]);
        await c.query('update items set stock_qty=stock_qty-$1 where id=$2', [x.qty, x.id]);
      }
      await c.query('insert into payments(order_id,method,amount) values($1,$2,$3)', [oid, b.method, total]); ids.push(oid);
    }
    let razorpay;
    if (b.method === 'online') {   // one Razorpay payment covers every shop in the cart
      if (!RZP_KEY_ID) throw httpErr(503, 'Online payment is not available right now');
      const ro = await rzp('POST', '/orders', { amount: grandPaise, currency: 'INR', receipt: ('o' + ids.join('_')).slice(0, 40) });
      await c.query('update payments set razorpay_order_id=$1 where order_id=any($2)', [ro.id, ids]);
      razorpay = { key_id: RZP_KEY_ID, order_id: ro.id, amount: grandPaise };
    }
    await c.query('commit'); res.status(201).json({ orderIds: ids, razorpay });
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));

app.post('/api/payments/verify', auth('customer'), h(async (req, res) => {   // called by the browser after Razorpay Checkout succeeds
  const b = z.object({ razorpay_order_id: z.string().max(64), razorpay_payment_id: z.string().max(64), razorpay_signature: z.string().max(128) }).parse(req.body);
  if (!safeEq(b.razorpay_signature, crypto.createHmac('sha256', RZP_KEY_SECRET).update(b.razorpay_order_id + '|' + b.razorpay_payment_id).digest('hex'))) throw httpErr(400, 'Payment could not be verified');
  await q(`update payments p set status='paid',paid_at=now(),razorpay_payment_id=$2 from orders o where p.order_id=o.id and o.customer_id=$3 and p.razorpay_order_id=$1 and p.status='pending'`, [b.razorpay_order_id, b.razorpay_payment_id, req.u.id]);
  res.json({ ok: true });
}));

const WHERE = { customer: 'o.customer_id=$1', vendor: 'v.user_id=$1', rider: `(o.status='packed' or o.rider_id=$1)`, admin: 'true' };
app.get('/api/orders', auth(), h(async (req, res) => {
  res.json((await q(`select o.id,o.status,o.total_amount,o.placed_at,v.shop_name,a.line1,a.landmark,a.latitude,a.longitude,p.method,
    (select json_agg(json_build_object('name',oi.item_name,'qty',oi.quantity,'price',oi.unit_price)) from order_items oi where oi.order_id=o.id) lines
    from orders o join vendors v on v.id=o.vendor_id join addresses a on a.id=o.address_id join payments p on p.order_id=o.id
    where ${WHERE[req.u.role]} order by o.placed_at desc limit 100`, req.u.role === 'admin' ? [] : [req.u.id])).rows);
}));

const NEXT = { vendor: { placed: ['accepted', 'cancelled'], accepted: ['packed', 'cancelled'] }, rider: { packed: ['on_the_way'], on_the_way: ['delivered'] }, customer: { placed: ['cancelled'] } };
app.patch('/api/orders/:id/status', auth('customer', 'vendor', 'rider'), h(async (req, res) => {
  const { status } = z.object({ status: z.enum(['accepted', 'packed', 'on_the_way', 'delivered', 'cancelled']) }).parse(req.body);
  const c = await pool.connect();
  try {
    await c.query('begin');
    const o = (await c.query('select o.*,v.user_id vuser from orders o join vendors v on v.id=o.vendor_id where o.id=$1 for update of o', [req.params.id])).rows[0];
    const role = req.u.role, mine = !o ? false : role === 'customer' ? o.customer_id == req.u.id : role === 'vendor' ? o.vuser == req.u.id : (o.rider_id == null || o.rider_id == req.u.id);
    if (!o || !mine) throw httpErr(404, 'Order not found');
    if (!(NEXT[role][o.status] || []).includes(status)) throw httpErr(409, `Cannot change ${o.status} to ${status}`);
    if (role === 'vendor' && status === 'accepted') { const pay = (await c.query('select method,status from payments where order_id=$1', [o.id])).rows[0]; if (pay.method === 'online' && pay.status !== 'paid') throw httpErr(402, 'Waiting for the customer to pay'); }
    await c.query('update orders set status=$1::order_status, rider_id=case when $1::order_status=\'on_the_way\' then $3::bigint else rider_id end where id=$2', [status, o.id, req.u.id]);
    if (status === 'cancelled') {
      await c.query('update items i set stock_qty=i.stock_qty+oi.quantity from order_items oi where oi.order_id=$1 and oi.item_id=i.id', [o.id]);
      const pay = (await c.query('select id,method,status,razorpay_payment_id,amount from payments where order_id=$1', [o.id])).rows[0];
      if (pay && pay.method === 'online' && pay.status === 'paid') {   // paid orders are refunded automatically
        await rzp('POST', `/payments/${pay.razorpay_payment_id}/refund`, { amount: Math.round(Number(pay.amount) * 100) });
        await c.query(`update payments set status='refunded' where id=$1`, [pay.id]);
      }
    }
    await c.query('commit'); res.sendStatus(204);
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));

app.post('/api/orders/:id/location', auth('rider'), h(async (req, res) => {
  const b = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).parse(req.body);
  const r = await q(`insert into rider_locations(order_id,rider_id,latitude,longitude) select id,$2::bigint,$3::numeric,$4::numeric from orders where id=$1 and rider_id=$2 and status='on_the_way'`, [req.params.id, req.u.id, b.lat, b.lng]);
  if (!r.rowCount) throw httpErr(409, 'No active delivery for this order'); res.sendStatus(204);
}));
app.get('/api/orders/:id/track', auth(), h(async (req, res) => {   // the customer app polls this every 5 s
  const o = (await q('select o.id,o.status,o.customer_id,o.rider_id,v.user_id vuser,a.latitude lat,a.longitude lng from orders o join vendors v on v.id=o.vendor_id join addresses a on a.id=o.address_id where o.id=$1', [req.params.id])).rows[0];
  const u = req.u, ok = o && (u.role === 'admin' || o.customer_id == u.id || o.vuser == u.id || o.rider_id == u.id);
  if (!ok) throw httpErr(404, 'Order not found');
  const hist = (await q('select status,changed_at from order_status_history where order_id=$1 order by changed_at', [o.id])).rows;
  const loc = o.status === 'on_the_way' ? (await q('select latitude lat,longitude lng,recorded_at at from rider_locations where order_id=$1 order by recorded_at desc limit 1', [o.id])).rows[0] || null : null;
  res.json({ status: o.status, history: hist, drop: o.lat ? { lat: o.lat, lng: o.lng } : null, rider: loc });
}));

// ---- ops --------------------------------------------------------------
app.get('/healthz', h(async (_, res) => { await q('select 1'); res.json({ ok: true }); }));
app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, _next) => {
  if (err.name === 'ZodError') return res.status(400).json({ error: err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (err.status) return res.status(err.status).json({ error: err.message });
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Image must be under 2 MB' });
  Sentry?.captureException(err); console.error(err); res.status(500).json({ error: 'Something went wrong' });
});
const server = app.listen(PORT, () => console.log('Mohalla Mart API on :' + PORT));
require('./jobs').start(pool);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => pool.end().then(() => process.exit(0))));
