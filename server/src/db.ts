import pg from 'pg';
import { logger } from './utils/logger.js';

const parsedPoolMax = parseInt(process.env.DB_POOL_MAX || '10', 10);
const maxPoolSize = Number.isFinite(parsedPoolMax)
  ? Math.min(Math.max(parsedPoolMax, 1), 100)
  : 10;

const poolConfig: pg.PoolConfig = process.env.PGHOST
  ? {
      host: process.env.PGHOST,
      port: parseInt(process.env.PGPORT || '5432', 10) || 5432,
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD,
      database: process.env.PGDATABASE,
      max: maxPoolSize,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
    }
  : {
      connectionString: process.env.DATABASE_URL,
      max: maxPoolSize,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
    };

const pool = new pg.Pool(poolConfig);

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected database pool error');
});

export const db = {
  query: (text: string, params?: unknown[]) => pool.query(text, params),
  connect: () => pool.connect(),
  end: () => pool.end(),
};

const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '20270102_01_composite_idempotency_pk_and_cleanup',
    sql: `
      DROP INDEX IF EXISTS idx_api_keys_key_hash;

      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
          WHERE tc.table_name = 'sipwise_idempotency_keys'
            AND tc.constraint_type = 'PRIMARY KEY'
          GROUP BY tc.constraint_name
          HAVING COUNT(*) = 1
        ) THEN
          ALTER TABLE sipwise_idempotency_keys DROP CONSTRAINT sipwise_idempotency_keys_pkey;
          ALTER TABLE sipwise_idempotency_keys ADD PRIMARY KEY (user_id, key);
        END IF;
      END $$;

      DELETE FROM sipwise_push_subscriptions WHERE user_id IS NULL;
      ALTER TABLE sipwise_push_subscriptions ALTER COLUMN user_id SET NOT NULL;

      CREATE OR REPLACE FUNCTION public.handle_updated_at()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      SET search_path = public, pg_temp
      AS $$
      BEGIN
        NEW.updated_at = now();
        RETURN NEW;
      END;
      $$;

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_trigger WHERE tgname = 'set_sipwise_user_data_updated_at'
        ) THEN
          CREATE TRIGGER set_sipwise_user_data_updated_at
            BEFORE UPDATE ON sipwise_user_data
            FOR EACH ROW
            EXECUTE FUNCTION public.handle_updated_at();
        END IF;
      END $$;
    `,
  },
];

/**
 * Applies idempotent schema migrations for self-hosted Docker Postgres instances
 * (where docker-entrypoint-initdb.d only runs on a fresh volume).
 */
export async function runMigrations(): Promise<void> {
  let client: pg.PoolClient | null = null;
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      client = await pool.connect();
      break;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      logger.warn({ attempt, err }, 'Database not ready yet for migrations; retrying...');
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (!client) throw new Error('Unable to acquire DB client for migrations');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS sipwise_schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query('SELECT id FROM sipwise_schema_migrations');
    const applied = new Set(rows.map((r: { id: string }) => r.id));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO sipwise_schema_migrations (id) VALUES ($1)', [migration.id]);
        await client.query('COMMIT');
        logger.info({ migrationId: migration.id }, 'Applied database migration');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
