import { closeDb, getDb } from '../src/db';
import { sql } from 'drizzle-orm';

try {
  const result = await getDb().execute<{ fresh: boolean }>(
    sql`select exists(select 1 from worker_heartbeat where id='primary' and updated_at>now()-interval '3 minutes') as fresh`,
  );
  if (!result.rows[0]?.fresh) throw new Error('No recent worker heartbeat');
} catch {
  process.exitCode = 1;
} finally {
  await closeDb();
}
