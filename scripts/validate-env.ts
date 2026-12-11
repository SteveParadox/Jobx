import { assertRuntime, env } from '../src/lib/config';
assertRuntime();
if (process.argv.includes('--connect')) {
  const { closeDb, getDb } = await import('../src/db');
  const { getRedis } = await import('../src/lib/http');
  const { sql } = await import('drizzle-orm');
  const redis = getRedis();
  try {
    const result = await getDb().execute<{ unsafe: boolean }>(
      sql`select exists(select 1 from users where id in ('demo-candidate','demo-employer','demo-admin')) or exists(select 1 from employers where is_demo=true) as unsafe`,
    );
    if (env.APP_ENV === 'production' && result.rows[0]?.unsafe)
      throw new Error('Production database contains demo accounts or employers');
    await redis.ping();
    console.log('Database and Redis connectivity verified.');
  } finally {
    redis.disconnect();
    await closeDb();
  }
}
console.log(
  'Core environment valid for ' +
    env.APP_ENV +
    '. Optional provider connectivity and permissions require staging verification.',
);
