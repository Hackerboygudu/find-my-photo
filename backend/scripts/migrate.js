import { runMigrations } from '../src/lib/migrate.js';
import { pool } from '../src/db.js';

runMigrations()
  .then(() => console.log('Migrations are up to date.'))
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => pool.end());
