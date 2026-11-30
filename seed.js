require('dotenv').config();
const { Pool } = require('pg'), bcrypt = require('bcryptjs');
(async () => {
  const { ADMIN_PHONE: ph, ADMIN_PASSWORD: pw, DATABASE_URL } = process.env;
  if (!/^\d{10,15}$/.test(ph || '') || (pw || '').length < 12) { console.error('Set ADMIN_PHONE and an ADMIN_PASSWORD of 12+ characters'); process.exit(1); }
  const pool = new Pool({ connectionString: DATABASE_URL });
  const r = await pool.query(`insert into users(role,full_name,phone,username,password_hash) values('admin','Market Admin',$1,'admin',$2) on conflict do nothing`, [ph, await bcrypt.hash(pw, 12)]);
  console.log(r.rowCount ? 'Admin created. Log in with phone or username "admin".' : 'Admin already exists.'); await pool.end();
})();
