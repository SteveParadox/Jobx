import { getDb } from '@/db';
import * as s from '@/db/schema';
import { crawlCareerSeed } from './career-crawler';
import { splitDiscoveryList } from './source-classifier';
import { log } from '@/lib/log';
import { digest } from '@/lib/security';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';

const MAX_SEEDS = 25;
const MAX_CANDIDATES_PER_RUN = 1000;
const MAX_INTERVAL_MINUTES = 10080;

export async function runConfiguredSeedDiscovery(
  seedList: string,
  intervalMinutes: number,
  now = new Date(),
  force = false,
) {
  const parsedSeeds = splitDiscoveryList(seedList);
  if (!parsedSeeds.length) return { skipped: true, reason: 'no_configured_seeds', seedsSeen: 0 };
  if (parsedSeeds.length > MAX_SEEDS)
    return {
      skipped: true,
      reason: 'seed_limit_exceeded',
      seedsSeen: parsedSeeds.length,
      maxSeeds: MAX_SEEDS,
    };
  if (!Number.isFinite(intervalMinutes) || !Number.isInteger(intervalMinutes))
    return { skipped: true, reason: 'invalid_discovery_interval' };
  const seeds = parsedSeeds;

  const db = getDb();
  const interval = Math.max(15, Math.min(MAX_INTERVAL_MINUTES, intervalMinutes));
  const cutoff = new Date(now.getTime() - interval * 60_000);
  const staleRunCutoff = new Date(now.getTime() - 30 * 60_000);
  const hostBudgetRetentionCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60_000);

  // Host budgets are only needed while their reservation is recent. Bound table
  // growth without deleting reservations that are still waiting to be consumed.
  await db
    .delete(s.sourceHostBudgets)
    .where(lt(s.sourceHostBudgets.nextRequestAt, hostBudgetRetentionCutoff));
  // Compact operational observations; security/moderation audit remains separate.
  await db
    .delete(s.discoveryCandidateChanges)
    .where(lt(s.discoveryCandidateChanges.observedAt, new Date(now.getTime() - 180 * 86400000)));

  // Serialize the check-and-create section across all workers sharing PostgreSQL.
  // The transaction-scoped lock is released after the new running row is committed.
  const startResult = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(731904225)`);
    await tx
      .update(s.discoveryRuns)
      .set({
        status: 'failed',
        error: 'Discovery run exceeded the 30-minute safety window',
        finishedAt: now,
      })
      .where(
        and(eq(s.discoveryRuns.status, 'running'), lt(s.discoveryRuns.startedAt, staleRunCutoff)),
      );
    const [runningRun] = await tx
      .select({ id: s.discoveryRuns.id })
      .from(s.discoveryRuns)
      .where(eq(s.discoveryRuns.status, 'running'))
      .orderBy(desc(s.discoveryRuns.startedAt))
      .limit(1);
    if (runningRun)
      return {
        skipped: true as const,
        reason: 'discovery_run_already_in_progress',
        runId: runningRun.id,
      };

    // Only successful runs consume the configured interval. A failed run must
    // be eligible for the next worker tick rather than suppressing discovery.
    const [recentRun] = await tx
      .select({ id: s.discoveryRuns.id })
      .from(s.discoveryRuns)
      .where(and(gte(s.discoveryRuns.startedAt, cutoff), eq(s.discoveryRuns.status, 'completed')))
      .orderBy(desc(s.discoveryRuns.startedAt))
      .limit(1);
    if (recentRun && !force)
      return {
        skipped: true as const,
        reason: 'discovery_interval_not_elapsed',
        runId: recentRun.id,
      };

    const [run] = await tx
      .insert(s.discoveryRuns)
      .values({
        trigger: force ? 'manual' : 'configured_seeds',
        status: 'running',
        seedsSeen: seeds.length,
        startedAt: now,
      })
      .returning({ id: s.discoveryRuns.id });
    return { run };
  });
  if ('skipped' in startResult) return startResult;
  const run = startResult.run;

  // Finish well before stale-run recovery can replace this run.
  const signal = AbortSignal.timeout(10 * 60_000);
  let found = 0;
  let updated = 0;
  let rejected = 0;
  let processed = 0;
  try {
    for (const seed of seeds) {
      signal.throwIfAborted();
      if (processed >= MAX_CANDIDATES_PER_RUN) break;
      let candidates;
      try {
        candidates = await crawlCareerSeed(seed, now, signal);
      } catch (error) {
        signal.throwIfAborted();
        rejected++;
        await recordSeedHealth(
          seed,
          false,
          now,
          0,
          error instanceof Error ? error.message.slice(0, 250) : 'Discovery request failed',
        );
        log('discovery_seed_rejected', {
          runId: run.id,
          hostname: safeHostname(seed),
          reason: error instanceof Error ? error.message.slice(0, 250) : 'Discovery request failed',
        });
        continue;
      }
      const processedBeforeSeed = processed;
      for (const candidate of candidates) {
        if (processed >= MAX_CANDIDATES_PER_RUN) break;
        processed++;
        signal.throwIfAborted();
        await db.transaction(async (tx) => {
          // Fence a worker whose run was recovered while a request was in flight.
          // Recovery and persistence contend on this row before candidates change.
          const [active] = await tx
            .select({ id: s.discoveryRuns.id })
            .from(s.discoveryRuns)
            .where(and(eq(s.discoveryRuns.id, run.id), eq(s.discoveryRuns.status, 'running')))
            .for('update');
          if (!active) throw new Error('Discovery run is no longer active');
          const [existing] = await tx
            .select({
              id: s.discoveryCandidates.id,
              provider: s.discoveryCandidates.provider,
              boardToken: s.discoveryCandidates.boardToken,
              state: s.discoveryCandidates.state,
            })
            .from(s.discoveryCandidates)
            .where(eq(s.discoveryCandidates.canonicalUrl, candidate.canonicalUrl))
            .limit(1);
          const incoming = candidate.evidence[0];
          const identityChanged = Boolean(
            existing &&
            (existing.provider !== candidate.provider ||
              existing.boardToken !== candidate.boardToken),
          );
          const reopen = identityChanged && existing?.state !== 'REJECTED';
          const [persisted] = await tx
            .insert(s.discoveryCandidates)
            .values({
              canonicalUrl: candidate.canonicalUrl,
              hostname: candidate.hostname,
              provider: candidate.provider,
              boardToken: candidate.boardToken,
              state: candidate.state,
              requiresPermissionReview: true,
              evidence: candidate.evidence,
              lastObservedAt: now,
            })
            .onConflictDoUpdate({
              target: s.discoveryCandidates.canonicalUrl,
              set: {
                provider: candidate.provider,
                boardToken: candidate.boardToken,
                // Merge against the current row in PostgreSQL, not a stale read made
                // before the upsert. This preserves evidence when workers race.
                evidence: sql`CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(COALESCE(${s.discoveryCandidates.evidence}, '[]'::jsonb)) AS existing(item)
                  WHERE existing.item->>'kind' = ${incoming.kind}
                    AND existing.item->>'url' = ${incoming.url}
                    AND existing.item->>'detail' = ${incoming.detail}
                ) THEN ${s.discoveryCandidates.evidence}
                ELSE (
                  SELECT COALESCE(jsonb_agg(retained.item ORDER BY retained.ordinality), '[]'::jsonb)
                  FROM (
                    SELECT item, ordinality
                    FROM jsonb_array_elements(
                      COALESCE(${s.discoveryCandidates.evidence}, '[]'::jsonb) || ${JSON.stringify([incoming])}::jsonb
                    ) WITH ORDINALITY AS appended(item, ordinality)
                    ORDER BY ordinality DESC
                    LIMIT 25
                  ) AS retained
                )
              END`,
                lastObservedAt: now,
                state: sql`CASE
                  WHEN ${s.discoveryCandidates.state} = 'REJECTED' THEN ${s.discoveryCandidates.state}
                  WHEN ${reopen} THEN 'REVIEW_REQUIRED'
                  WHEN ${s.discoveryCandidates.reviewedAt} IS NOT NULL THEN ${s.discoveryCandidates.state}
                  ELSE ${candidate.state}
                END`,
                ...(reopen
                  ? { reviewedAt: null, reviewedBy: null, reviewNote: null, employerId: null }
                  : {}),
                requiresPermissionReview: true,
              },
            })
            .returning({ id: s.discoveryCandidates.id });
          if (!existing || identityChanged) {
            await tx.insert(s.discoveryCandidateChanges).values({
              candidateId: persisted.id,
              runId: run.id,
              changeType: existing ? 'identity_changed' : 'first_seen',
              priorProvider: existing?.provider ?? null,
              provider: candidate.provider,
              priorBoardToken: existing?.boardToken ?? null,
              boardToken: candidate.boardToken,
              observedAt: now,
            });
          }
          if (existing) updated++;
          else found++;
        });
      }
      await recordSeedHealth(seed, true, now, processed - processedBeforeSeed);
    }
    const [finished] = await db
      .update(s.discoveryRuns)
      .set({
        status: rejected ? 'failed' : 'completed',
        candidatesFound: found,
        candidatesUpdated: updated,
        error: rejected ? 'One or more seeds failed; inspect discovery_seed_rejected logs' : null,
        rejected,
        finishedAt: new Date(),
      })
      .where(and(eq(s.discoveryRuns.id, run.id), eq(s.discoveryRuns.status, 'running')))
      .returning({ id: s.discoveryRuns.id });
    if (!finished) throw new Error('Discovery run is no longer active');
    log(rejected ? 'discovery_failed' : 'discovery_completed', {
      runId: run.id,
      seedsSeen: seeds.length,
      candidatesFound: found,
      candidatesUpdated: updated,
      rejected,
      candidatesProcessed: processed,
    });
    return {
      runId: run.id,
      status: rejected ? 'failed' : 'completed',
      seedsSeen: seeds.length,
      candidatesFound: found,
      candidatesUpdated: updated,
      rejected,
      candidatesProcessed: processed,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown discovery failure';
    await db
      .update(s.discoveryRuns)
      .set({
        status: 'failed',
        error: message.slice(0, 500),
        candidatesFound: found,
        candidatesUpdated: updated,
        rejected,
        finishedAt: new Date(),
      })
      .where(and(eq(s.discoveryRuns.id, run.id), eq(s.discoveryRuns.status, 'running')));
    log('discovery_failed', { runId: run.id, error: message });
    throw error;
  }
}

function safeHostname(input: string): string {
  try {
    return new URL(input).hostname.slice(0, 253);
  } catch {
    return 'invalid-url';
  }
}

async function recordSeedHealth(
  seed: string,
  success: boolean,
  when: Date,
  count: number,
  error?: string,
) {
  const db = getDb();
  const seedKey = digest(seed);
  await db
    .insert(s.discoverySeedHealth)
    .values({
      seedKey,
      hostname: safeHostname(seed),
      status: success ? 'healthy' : 'degraded',
      successCount: success ? 1 : 0,
      failureCount: success ? 0 : 1,
      consecutiveFailures: success ? 0 : 1,
      candidatesLastRun: count,
      lastRunAt: when,
      lastSuccessAt: success ? when : null,
      lastFailureAt: success ? null : when,
      lastError: error ?? null,
      updatedAt: when,
    })
    .onConflictDoUpdate({
      target: s.discoverySeedHealth.seedKey,
      set: {
        status: success ? 'healthy' : 'degraded',
        hostname: safeHostname(seed),
        successCount: sql`${s.discoverySeedHealth.successCount} + ${success ? 1 : 0}`,
        failureCount: sql`${s.discoverySeedHealth.failureCount} + ${success ? 0 : 1}`,
        consecutiveFailures: success ? 0 : sql`${s.discoverySeedHealth.consecutiveFailures} + 1`,
        candidatesLastRun: count,
        lastRunAt: when,
        ...(success ? { lastSuccessAt: when } : { lastFailureAt: when }),
        lastError: error ?? null,
        updatedAt: when,
      },
    });
}
