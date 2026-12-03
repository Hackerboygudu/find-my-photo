import pg from 'pg';
import { config } from './config.js';

// Return numbers/dates in friendly shapes instead of strings.
pg.types.setTypeParser(20, (v) => parseInt(v, 10)); // int8 / count(*)
pg.types.setTypeParser(1700, (v) => parseFloat(v)); // numeric / sum(bigint)
pg.types.setTypeParser(1082, (v) => v); // date -> 'YYYY-MM-DD'

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
});
pool.on('error', (err) => console.error('[db] idle client error', err.message));

export const q = (text, params) => pool.query(text, params);

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}
