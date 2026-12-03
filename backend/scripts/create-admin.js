// Usage: npm run create-admin -- you@example.com 'a-long-password'
// (or set ADMIN_EMAIL / ADMIN_PASSWORD). Creates the admin, or resets the password if the email exists.
import bcrypt from 'bcryptjs';
import { pool, q } from '../src/db.js';
import { runMigrations } from '../src/lib/migrate.js';

const email = (process.argv[2] || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const password = process.argv[3] || process.env.ADMIN_PASSWORD || '';

try {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Provide a valid email address.');
  if (password.length < 10) throw new Error('Password must be at least 10 characters.');
  await runMigrations();
  const hash = await bcrypt.hash(password, 12);
  await q(
    `INSERT INTO admins (email, password_hash) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, failed_attempts = 0, locked_until = NULL`,
    [email, hash]
  );
  console.log(`Admin ready: ${email}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
