import { getDb } from '@/db';
import * as s from '@/db/schema';
import { sourceAdapter } from '@/integrations/sources/adapters';
import {
  SourceError,
  sourceConfigSchema,
  type FeedJob,
  type Snapshot,
} from '@/integrations/sources/contracts';
import { createSourceContext, fixtureTransport, type Transport } from '@/integrations/sources/http';
import { checkApplicationLinks } from '@/integrations/sources/link-checks';
import { canonicalApplicationUrl, validateSnapshot } from '@/integrations/sources/normalize';
import { log } from '@/lib/log';
import { digest, plainText, sanitizeDescription, slugify } from '@/lib/security';
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { queueIndex } from './jobs';
import { jobSchema } from './validation';
import { assertSourceApproved, changeSourceEnabled } from './source-management';

export type SyncOptions = {
  taskId?: string;
  taskLeaseToken?: string;
  testOnly?: boolean;
  signal?: AbortSignal;
  transport?: Transport;
  pace?: (host: string, interval: number, signal: AbortSignal) => Promise<void>;
  checkCancelled?: () => Promise<void>;
  apifyActorId?: string;
  suppressMissing?: boolean;
};
function rawRetention(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text.length <= 25000
    ? (value ?? null)
    : { truncated: true, preview: text.slice(0, 24000) };
}
function contentFingerprint(data: FeedJob['data']) {
  const values = {
    ...data,
    descriptionHtml: plainText(data.descriptionHtml),
    originalPostedAt: undefined,
  };
  return digest(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(values)
          // Missing optional fields and explicit database NULL have one stable identity.
          .filter(([, value]) => value !== undefined && value !== null)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  );
}
function permittedData(row: FeedJob, fields: string[]) {
  const data = { ...row.data };
  if (!fields.includes('date')) {
    data.originalPostedAt = null;
    data.expiresAt = null;
  }
  if (!fields.includes('salary')) {
    data.salaryMin = null;
    data.salaryMax = null;
    data.currency = null;
    data.salaryPeriod = null;
  }
  if (!fields.includes('skills')) data.skills = [];
  if (!fields.includes('employment')) {
    data.employmentType = null;
    data.vacancyCount = null;
    data.visaSponsorship = null;
  }
  if (!fields.includes('experience')) {
    data.experienceMin = null;
    data.seniority = undefined;
    data.education = undefined;
  }
  return data;
}
export async function syncSource(
  sourceId: string,
  fetcher: typeof fetch = fetch,
  suppliedRows?: FeedJob[],
  options: SyncOptions = {},
) {
  const db = getDb();
  const started = Date.now();
  const leaseToken = crypto.randomUUID();
  const { source, run } = await db.transaction(async (tx) => {
    const [source] = await tx
      .select()
      .from(s.sources)
      .where(eq(s.sources.id, sourceId))
      .for('update');
    if (!source || (!source.enabled && !options.testOnly))
      throw new SourceError('DISABLED', 'Source is disabled or missing');
    assertSourceApproved(source);
    if (source.syncLeaseUntil && source.syncLeaseUntil > new Date())
      throw new SourceError('BUSY', 'Another worker holds the source lease', true, 30000);
    await tx
      .update(s.sources)
      .set({ syncLeaseToken: leaseToken, syncLeaseUntil: new Date(Date.now() + 600000) })
      .where(eq(s.sources.id, sourceId));
    const [run] = await tx
      .insert(s.syncRuns)
      .values({ sourceId, taskId: options.taskId, revision: source.revision, status: 'fetching' })
      .returning();
    return { source, run };
  });
  const stats = { imported: 0, updated: 0, closed: 0, duplicates: 0, quarantined: 0, protected: 0 };
  try {
    const manual = source.provider.startsWith('manual_');
    if (source.provider === 'manual_apify' && !options.apifyActorId)
      throw new SourceError('SNAPSHOT_ORIGIN', 'Apify source requires the dedicated actor import');
    if (source.provider !== 'manual_apify' && options.apifyActorId)
      throw new SourceError('SNAPSHOT_ORIGIN', 'Apify identity is not valid for this source');
    if (manual !== Boolean(suppliedRows))
      throw new SourceError(
        'SNAPSHOT_ORIGIN',
        manual
          ? 'Manual source needs a complete authorized upload'
          : 'Network source snapshots must come from the approved endpoint',
      );
    const config = sourceConfigSchema.parse(source.config);
    const context = manual
      ? null
      : createSourceContext(source, {
          ...options,
          transport:
            options.transport ?? (fetcher !== fetch ? fixtureTransport(fetcher) : undefined),
        });
    let snapshot: Snapshot = manual
      ? { records: suppliedRows!, rejected: [], complete: true, requests: 0 }
      : await sourceAdapter(source.provider).fetch(context!);
    snapshot = validateSnapshot(snapshot, { source, config });
    if (context)
      snapshot = await checkApplicationLinks(snapshot, context, {
        transport: options.transport ?? (fetcher !== fetch ? fixtureTransport(fetcher) : undefined),
        pace: options.pace,
      });
    stats.quarantined = snapshot.rejected.filter(
      (row) => !row.reason.startsWith('EXCLUDED:'),
    ).length;
    if (options.checkCancelled) await options.checkCancelled();
    await db
      .update(s.syncRuns)
      .set({ status: 'persisting', requests: snapshot.requests })
      .where(eq(s.syncRuns.id, run.id));
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(s.sources)
        .where(eq(s.sources.id, sourceId))
        .for('update');
      if (
        !locked ||
        locked.syncLeaseToken !== leaseToken ||
        locked.revision !== source.revision ||
        (!locked.enabled && !options.testOnly)
      )
        throw new SourceError('CANCELLED', 'Source changed or was disabled while fetching');
      assertSourceApproved(locked);
      if (options.taskId) {
        const [task] = await tx
          .select()
          .from(s.ingestionTasks)
          .where(eq(s.ingestionTasks.id, options.taskId));
        if (
          !task ||
          task.cancelRequested ||
          task.status !== 'running' ||
          task.leaseToken !== options.taskLeaseToken
        )
          throw new SourceError('CANCELLED', 'Task was cancelled before persistence');
      }
      for (const rejected of snapshot.rejected)
        await tx.insert(s.ingestionErrors).values({
          runId: run.id,
          externalId: rejected.externalId,
          stage: 'normalize',
          reason: rejected.reason.slice(0, 1000),
          rawPayload: rawRetention(rejected.raw),
          disposition: rejected.reason.startsWith('EXCLUDED:') ? 'excluded' : 'quarantined',
        });
      if (options.testOnly) {
        const valid = !stats.quarantined;
        await tx
          .update(s.sources)
          .set({
            lastTestAt: new Date(),
            validatedRevision: valid ? source.revision : null,
            syncLeaseToken: null,
            syncLeaseUntil: null,
            health: valid ? 'validated' : 'degraded',
          })
          .where(eq(s.sources.id, sourceId));
        await tx
          .update(s.syncRuns)
          .set({
            status: valid ? 'tested' : 'partial',
            count: snapshot.records.length,
            complete: snapshot.complete,
            ...stats,
            durationMs: Date.now() - started,
            finishedAt: new Date(),
          })
          .where(eq(s.syncRuns.id, run.id));
        return;
      }
      const [company] = await tx
        .select()
        .from(s.employers)
        .where(eq(s.employers.id, source.employerId))
        .for('update');
      if (!company || company.disabled || company.verificationStatus !== 'verified')
        throw new SourceError('EMPLOYER', 'Employer is not verified and enabled');
      if (source.provider === 'manual_apify') {
        // The importer checks this too, but the persistence boundary must
        // independently reject a mismatched actor or employer identity.
        const slug = `${slugify(company.name).slice(0, 60)}-${digest(
          `${company.name}|${company.website}`,
        ).slice(0, 8)}`;
        const expected =
          'apify_' +
          digest([options.apifyActorId!.trim(), slug, company.website].join('|')).slice(0, 40);
        if (source.boardToken !== expected)
          throw new SourceError(
            'SNAPSHOT_ORIGIN',
            'Apify actor does not match the approved employer source',
          );
      }
      const seen = new Set<string>();
      for (const row of snapshot.records) {
        if (Date.now() - started > 180000)
          throw new SourceError(
            'TIMEOUT',
            'Ingestion exceeded its bounded processing deadline',
            true,
          );
        if (options.taskId && seen.size % 25 === 0) {
          const [task] = await tx
            .select()
            .from(s.ingestionTasks)
            .where(eq(s.ingestionTasks.id, options.taskId));
          if (
            !task ||
            task.cancelRequested ||
            task.status !== 'running' ||
            task.leaseToken !== options.taskLeaseToken
          )
            throw new SourceError('CANCELLED', 'Task cancelled during normalization/persistence');
        }
        seen.add(row.externalId);
        const d = permittedData(row, source.permittedFields);
        const now = new Date();
        let html = sanitizeDescription(d.descriptionHtml);
        let text = plainText(html);
        let fp = contentFingerprint(d);
        const [mapping] = await tx
          .select()
          .from(s.mappings)
          .where(and(eq(s.mappings.sourceId, sourceId), eq(s.mappings.externalId, row.externalId)))
          .for('update');
        let job = mapping
          ? (await tx.select().from(s.jobs).where(eq(s.jobs.id, mapping.jobId)).for('update'))[0]
          : undefined;
        // A partial Apify row cannot null-out fields it did not actually contain.
        // Routine source refreshes may edit only records still owned by this source.
        if (job && job.sourceOwnerId === sourceId && row.fieldPresence) {
          const incoming = d as unknown as Record<string, unknown>;
          const previous = job as unknown as Record<string, unknown>;
          for (const key of [
            'locationLabel',
            'country',
            'region',
            'city',
            'workplace',
            'remoteCountries',
            'remoteEligibility',
            'employmentType',
            'category',
            'seniority',
            'skills',
            'experienceMin',
            'education',
            'visaSponsorship',
            'salaryMin',
            'salaryMax',
            'currency',
            'salaryPeriod',
            'vacancyCount',
            'originalPostedAt',
            'expiresAt',
          ]) {
            if (
              !row.fieldPresence.includes(key) &&
              (!['salaryMin', 'salaryMax', 'currency', 'salaryPeriod'].includes(key) ||
                source.permittedFields.includes('salary')) &&
              (!['expiresAt', 'originalPostedAt'].includes(key) ||
                source.permittedFields.includes('date')) &&
              (key !== 'skills' || source.permittedFields.includes('skills')) &&
              (!['vacancyCount', 'employmentType', 'visaSponsorship'].includes(key) ||
                source.permittedFields.includes('employment')) &&
              (!['experienceMin', 'seniority', 'education'].includes(key) ||
                source.permittedFields.includes('experience'))
            ) {
              const old = previous[key];
              // Database nulls represent absent optional input fields. Feeding
              // them back into the input schema quarantines every later refresh.
              incoming[key] = old instanceof Date ? old.toISOString() : (old ?? undefined);
            }
          }
          // Source metadata may change from remote to onsite/hybrid. Previous
          // applicant-country claims do not survive such a change.
          if (
            row.fieldPresence.includes('workplace') &&
            d.workplace !== 'remote' &&
            job.workplace === 'remote'
          ) {
            d.remoteEligibility = 'unknown';
            d.remoteCountries = [];
          }
          // Never persist a Frankenstein record assembled from individually valid
          // snapshots. For example a new salary minimum may exceed a retained max.
          const combined = jobSchema.safeParse(d);
          if (!combined.success) {
            snapshot.complete = false;
            stats.quarantined++;
            await tx.insert(s.ingestionErrors).values({
              runId: run.id,
              externalId: row.externalId,
              stage: 'normalize',
              reason: 'PARTIAL_MERGE_INVALID: merged job fields failed validation',
              rawPayload: rawRetention(row.raw),
              disposition: 'quarantined',
            });
            continue;
          }
          html = sanitizeDescription(d.descriptionHtml);
          text = plainText(html);
          fp = contentFingerprint(d);
        }
        // Historical direct Apify records have no reliable ownership marker.
        // Flag exact-looking unowned listings for review instead of claiming them
        // or publishing an unverified duplicate.
        if (!job && source.provider === 'manual_apify') {
          const [ambiguous] = await tx
            .select({ id: s.jobs.id })
            .from(s.jobs)
            .where(
              and(
                eq(s.jobs.employerId, source.employerId),
                isNull(s.jobs.sourceOwnerId),
                // Titles and location labels drift between actor runs. A shared
                // destination is ambiguous until legacy provenance is reviewed.
                eq(s.jobs.applyUrl, canonicalApplicationUrl(d.applyUrl!)),
              ),
            )
            .limit(1);
          if (ambiguous) {
            snapshot.complete = false;
            stats.quarantined++;
            await tx.insert(s.ingestionErrors).values({
              runId: run.id,
              externalId: row.externalId,
              stage: 'provenance',
              reason: 'AMBIGUOUS_LEGACY_OWNER: matching unowned job requires independent review',
              rawPayload: rawRetention(row.raw),
              disposition: 'quarantined',
            });
            continue;
          }
        }
        let alias = false;
        if (!job && source.provider !== 'manual_apify') {
          // Same employer, same application URL, compatible title/location and full description.
          // Two requisitions within one source are never merged based on a shared careers URL.
          const candidates = await tx
            .select()
            .from(s.jobs)
            .where(
              and(
                eq(s.jobs.employerId, source.employerId),
                eq(s.jobs.applyUrl, canonicalApplicationUrl(d.applyUrl!)),
                sql`similarity(${s.jobs.title},${d.title})>0.8`,
                sql`lower(${s.jobs.locationLabel})=lower(${d.locationLabel})`,
                sql`not exists(select 1 from source_job_mappings where job_id=${s.jobs.id} and source_id=${sourceId})`,
              ),
            )
            .limit(20);
          job = candidates.find(
            (candidate) =>
              plainText(candidate.descriptionHtml).toLowerCase().replace(/\s+/g, ' ').trim() ===
              text.toLowerCase().replace(/\s+/g, ' ').trim(),
          );
          alias = Boolean(job);
          if (alias) stats.duplicates++;
        }
        const deadline = d.expiresAt ? new Date(d.expiresAt) : null;
        const knownLocation =
          d.workplace === 'remote' ? true : d.workplace !== 'unknown' && Boolean(d.country);
        const publish =
          source.autoPublish &&
          knownLocation &&
          (!deadline || deadline > now) &&
          (!row.linkStatus || row.linkStatus === 'reachable');
        const expired = Boolean(deadline && deadline <= now);
        const nextStatus =
          row.linkStatus === 'gone'
            ? 'closed'
            : row.linkStatus === 'unavailable'
              ? 'paused'
              : expired
                ? 'expired'
                : publish
                  ? 'active'
                  : 'pending';
        const effectiveStatus =
          job &&
          (job.status === 'rejected' ||
            // Previously pending Apify jobs require an explicit admin publish.
            // Resubmission after rejection/pause must not bypass human review.
            (source.provider === 'manual_apify' &&
              job.status === 'pending' &&
              nextStatus === 'active') ||
            ((['closed', 'paused'].includes(job.status) ||
              (source.provider === 'manual_apify' && job.status === 'expired')) &&
              ['active', 'pending'].includes(nextStatus)))
            ? job.status
            : nextStatus;
        const values = {
          title: d.title,
          descriptionHtml: html,
          descriptionText: text,
          locationLabel: d.locationLabel,
          country: d.country ?? null,
          region: d.region ?? null,
          city: d.city ?? null,
          workplace: d.workplace,
          remoteCountries: d.remoteCountries,
          remoteEligibility:
            d.remoteEligibility ??
            (d.workplace === 'remote' && d.remoteCountries.length > 0 ? 'restricted' : 'unknown'),
          employmentType: d.employmentType ?? null,
          category: d.category ?? null,
          seniority: d.seniority ?? null,
          skills: d.skills,
          experienceMin: d.experienceMin ?? null,
          education: d.education ?? null,
          visaSponsorship: d.visaSponsorship ?? null,
          salaryMin: d.salaryMin ?? null,
          salaryMax: d.salaryMax ?? null,
          currency: d.currency ?? null,
          salaryPeriod: d.salaryPeriod ?? null,
          vacancyCount: d.vacancyCount ?? null,
          applicationMethod: 'external',
          resumeRequired: false,
          applyUrl: canonicalApplicationUrl(d.applyUrl!),
          expiresAt: deadline,
          fingerprint: fp,
          lastVerifiedAt: now,
        };
        if (!job) {
          [job] = await tx
            .insert(s.jobs)
            .values({
              ...values,
              employerId: source.employerId,
              sourceOwnerId: sourceId,
              slug: slugify(d.title),
              status: nextStatus,
              isDemo: company.isDemo,
              originalPostedAt: d.originalPostedAt ? new Date(d.originalPostedAt) : null,
              publishedAt: publish ? now : null,
              closedAt: expired || row.linkStatus === 'gone' ? now : null,
            })
            .returning();
          stats.imported++;
          if (['closed', 'expired'].includes(job.status)) stats.closed++;
          await tx
            .insert(s.jobHistory)
            .values({ jobId: job.id, change: { type: 'source_created', sourceId, runId: run.id } });
          if (job.status === 'active') await queueIndex(tx, job, 'URL_UPDATED');
        } else if (job.sourceOwnerId !== sourceId) {
          // Employer-managed records and other authoritative sources keep control of the public copy.
          stats.protected++;
        } else if (job.fingerprint !== fp || job.status !== effectiveStatus) {
          const previous = job;
          const status = effectiveStatus;
          [job] = await tx
            .update(s.jobs)
            .set({
              ...values,
              status,
              version: job.version + 1,
              updatedAt: now,
              originalPostedAt:
                job.originalPostedAt ?? (d.originalPostedAt ? new Date(d.originalPostedAt) : null),
              publishedAt: status === 'active' ? (job.publishedAt ?? now) : job.publishedAt,
              closedAt: ['closed', 'expired'].includes(status) ? (job.closedAt ?? now) : null,
            })
            .where(eq(s.jobs.id, job.id))
            .returning();
          stats.updated++;
          if (['closed', 'expired'].includes(job.status) && previous.status !== job.status)
            stats.closed++;
          await tx.insert(s.jobHistory).values({
            jobId: job.id,
            change: {
              type: 'source_update',
              sourceId,
              previousVersion: previous.version,
              runId: run.id,
              applicationLinkStatus: row.linkStatus ?? null,
            },
          });
          await queueIndex(tx, job, job.status === 'active' ? 'URL_UPDATED' : 'URL_DELETED');
        } else if (!job.lastVerifiedAt || now.getTime() - job.lastVerifiedAt.getTime() > 86400000) {
          await tx.update(s.jobs).set({ lastVerifiedAt: now }).where(eq(s.jobs.id, job.id));
        }
        await tx
          .insert(s.mappings)
          .values({
            sourceId,
            externalId: row.externalId,
            jobId: job.id,
            sourceUrl: row.sourceUrl,
            rawPayload: rawRetention(row.raw),
            normalizedPayload: {
              ...d,
              ...(row.provenance ? { provenance: row.provenance } : {}),
              ...(row.linkStatus
                ? { linkVerification: { status: row.linkStatus, verifiedAt: now.toISOString() } }
                : {}),
            },
            sourcePostedAt: row.sourcePostedAt ? new Date(row.sourcePostedAt) : null,
            lastObservedAt: now,
          })
          .onConflictDoUpdate({
            target: [s.mappings.sourceId, s.mappings.externalId],
            set: {
              sourceUrl: row.sourceUrl,
              rawPayload: rawRetention(row.raw),
              normalizedPayload: {
                ...d,
                ...(row.provenance ? { provenance: row.provenance } : {}),
                ...(row.linkStatus
                  ? { linkVerification: { status: row.linkStatus, verifiedAt: now.toISOString() } }
                  : {}),
              },
              sourcePostedAt: row.sourcePostedAt ? new Date(row.sourcePostedAt) : null,
              lastObservedAt: now,
              missingCount: 0,
              lastMissingAt: null,
              firstMissingAt: null,
            },
          });
      }
      if (snapshot.complete && !options.suppressMissing) {
        const mappings = await tx
          .select()
          .from(s.mappings)
          .where(eq(s.mappings.sourceId, sourceId));
        for (const mapping of mappings) {
          if (seen.has(mapping.externalId)) continue;
          const now = new Date();
          if (
            mapping.lastMissingAt &&
            now.getTime() - mapping.lastMissingAt.getTime() < source.missingGraceMinutes * 60000
          )
            continue;
          const count = mapping.missingCount + 1;
          await tx
            .update(s.mappings)
            .set({
              missingCount: count,
              firstMissingAt: mapping.firstMissingAt ?? now,
              lastMissingAt: now,
            })
            .where(eq(s.mappings.id, mapping.id));
          if (count < source.missingConfirmations) continue;
          const aliases = await tx
            .select({ mapping: s.mappings, source: s.sources })
            .from(s.mappings)
            .innerJoin(s.sources, eq(s.sources.id, s.mappings.sourceId))
            .where(eq(s.mappings.jobId, mapping.jobId));
          const allMissing = aliases
            .filter((alias) => alias.source.enabled && alias.source.approvalStatus === 'approved')
            .every(
              (alias) =>
                (alias.mapping.id === mapping.id ? count : alias.mapping.missingCount) >=
                alias.source.missingConfirmations,
            );
          if (!allMissing) continue;
          const [closed] = await tx
            .update(s.jobs)
            .set({
              status: 'closed',
              closedAt: now,
              updatedAt: now,
              version: sql`${s.jobs.version}+1`,
            })
            .where(
              and(
                eq(s.jobs.id, mapping.jobId),
                eq(s.jobs.sourceOwnerId, sourceId),
                inArray(s.jobs.status, ['active', 'pending', 'paused']),
              ),
            )
            .returning();
          if (closed) {
            stats.closed++;
            await queueIndex(tx, closed, 'URL_DELETED');
            await tx.insert(s.jobHistory).values({
              jobId: closed.id,
              change: {
                type: 'confirmed_source_absence',
                sourceId,
                confirmations: count,
                runId: run.id,
              },
            });
          }
        }
      }
      if (stats.imported || stats.updated || stats.closed)
        await tx
          .update(s.employers)
          .set({ updatedAt: new Date() })
          .where(eq(s.employers.id, company.id));
      await tx
        .update(s.sources)
        .set({
          ...(snapshot.complete
            ? { lastSuccessAt: new Date(), consecutiveFailures: 0 }
            : { consecutiveFailures: source.consecutiveFailures + 1 }),
          nextSyncAt: new Date(Date.now() + source.intervalMinutes * 60000),
          health: snapshot.complete ? 'healthy' : 'degraded',
          syncLeaseToken: null,
          syncLeaseUntil: null,
        })
        .where(eq(s.sources.id, sourceId));
      await tx
        .update(s.syncRuns)
        .set({
          status: snapshot.complete ? 'completed' : 'partial',
          count: snapshot.records.length,
          ...stats,
          complete: snapshot.complete,
          durationMs: Date.now() - started,
          finishedAt: new Date(),
        })
        .where(eq(s.syncRuns.id, run.id));
    });
    log('source_sync_completed', {
      sourceId,
      runId: run.id,
      complete: snapshot.complete,
      count: snapshot.records.length,
      ...stats,
    });
    return { runId: run.id, count: snapshot.records.length, complete: snapshot.complete, ...stats };
  } catch (error) {
    const cancelled = error instanceof SourceError && error.code === 'CANCELLED';
    const reason =
      error instanceof SourceError
        ? `${error.code}: ${error.message}`
        : 'Source processing or persistence failed';
    await db.transaction(async (tx) => {
      // Keep the same source -> run order as persistence and task recovery.
      await tx
        .select({ id: s.sources.id })
        .from(s.sources)
        .where(eq(s.sources.id, sourceId))
        .for('update');
      await tx
        .update(s.syncRuns)
        .set({
          status: cancelled ? 'cancelled' : 'failed',
          error: reason,
          durationMs: Date.now() - started,
          finishedAt: new Date(),
        })
        .where(eq(s.syncRuns.id, run.id));
      await tx.insert(s.ingestionErrors).values({
        runId: run.id,
        stage: 'snapshot',
        reason,
        disposition: cancelled ? 'cancelled' : 'failed',
      });
      const ownsTask = options.taskId
        ? sql`exists (select 1 from ${s.ingestionTasks} where ${s.ingestionTasks.id}=${options.taskId} and ${s.ingestionTasks.leaseToken}=${options.taskLeaseToken ?? null} and ${s.ingestionTasks.status}='running')`
        : sql`true`;
      await tx
        .update(s.sources)
        .set({
          syncLeaseToken: null,
          syncLeaseUntil: null,
          ...(cancelled
            ? {}
            : {
                lastFailureAt: sql`case when ${ownsTask} then ${new Date()} else ${s.sources.lastFailureAt} end`,
                health: sql`case when ${ownsTask} then 'failing' else ${s.sources.health} end`,
                consecutiveFailures: sql`${s.sources.consecutiveFailures} + case when ${ownsTask} then 1 else 0 end`,
              }),
        })
        .where(and(eq(s.sources.id, sourceId), eq(s.sources.syncLeaseToken, leaseToken)));
    });
    log('source_sync_failed', { sourceId, runId: run.id, reason });
    throw error;
  }
}
export async function sourceHealth() {
  return getDb()
    .select({
      source: s.sources,
      lastRun: s.syncRuns,
      activeJobs: sql<number>`(select count(distinct m.job_id)::int from source_job_mappings m join jobs j on j.id=m.job_id join employers e on e.id=j.employer_id where m.source_id=${s.sources.id} and j.status='active' and (j.expires_at is null or j.expires_at>now()) and e.disabled=false and e.verification_status='verified' and ${s.sources.enabled}=true and ${s.sources.approvalStatus}='approved')`,
    })
    .from(s.sources)
    .leftJoin(
      s.syncRuns,
      sql`${s.syncRuns.id}=(select id from source_sync_runs where source_id=${s.sources.id} order by started_at desc limit 1)`,
    )
    .orderBy(desc(s.sources.createdAt));
}
export async function pruneRawPayloads() {
  const cutoff = new Date(Date.now() - 30 * 86400000);
  await getDb()
    .update(s.mappings)
    .set({ rawPayload: null })
    .where(lt(s.mappings.lastObservedAt, cutoff));
  await getDb()
    .update(s.ingestionErrors)
    .set({ rawPayload: null })
    .where(lt(s.ingestionErrors.createdAt, cutoff));
  await getDb()
    .update(s.ingestionTasks)
    .set({ payload: null })
    .where(
      and(
        lt(s.ingestionTasks.createdAt, cutoff),
        inArray(s.ingestionTasks.status, ['completed', 'failed', 'cancelled']),
      ),
    );
}
export const setSourceEnabled = changeSourceEnabled;
