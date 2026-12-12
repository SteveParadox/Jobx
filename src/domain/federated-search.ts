import { searchJobs } from '@/domain/search';
import { jobPath } from '@/domain/seo';
import {
  ADZUNA_MARKET_DOMAINS,
  fetchAdzuna,
  fetchJooble,
  fetchUsaJobs,
  fetchHimalayas,
  cachedHimalayas,
  uniqueLeads,
  type ProviderId,
  type SearchLead,
} from '@/integrations/federated-providers';
import { env } from '@/lib/config';
import { getRedis, rateLimit } from '@/lib/http';
import { sealExternalLead } from './external-lead-tokens';
import { digest } from '@/lib/security';
import { z } from 'zod';

export const federatedSearchSchema = z
  .object({
    q: z.string().trim().min(2).max(120),
    location: z.string().trim().max(120).default(''),
    country: z
      .string()
      .trim()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    market: z
      .string()
      .trim()
      .regex(/^[a-z]{2}$/)
      .optional(),
    remoteOnly: z.enum(['true', 'false']).default('false'),
    // Structured filters apply to Jobx's approved catalog only.
    eligibleCountry: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    employmentType: z
      .enum([
        'FULL_TIME',
        'PART_TIME',
        'CONTRACTOR',
        'TEMPORARY',
        'INTERN',
        'VOLUNTEER',
        'PER_DIEM',
        'OTHER',
      ])
      .optional(),
    days: z.coerce.number().int().min(1).max(365).optional(),
    sort: z.enum(['relevance', 'recent']).default('relevance'),
    provider: z.enum(['all', 'jobx', 'himalayas', 'adzuna', 'usajobs', 'jooble']).default('all'),
    page: z.coerce.number().int().min(1).max(20).default(1),
  })
  .strict();

type Status = {
  provider: ProviderId;
  state: 'ok' | 'partial' | 'not_configured' | 'skipped' | 'error';
  count: number;
  note: string;
};
const providerOrder: ProviderId[] = ['jobx', 'himalayas', 'adzuna', 'usajobs', 'jooble'];

export async function federatedSearch(input: unknown, userId?: string) {
  const options = federatedSearchSchema.parse(input);
  const selected = (provider: ProviderId) =>
    options.provider === 'all' || options.provider === provider;
  const query = {
    q: options.q,
    location: options.location,
    market: options.market,
    page: options.page,
  };
  const outputs = new Map<ProviderId, { status: Status; jobs: SearchLead[] }>();
  const tasks: Promise<void>[] = [];
  const setStatus = (
    provider: ProviderId,
    state: Status['state'],
    note: string,
    jobs: SearchLead[] = [],
  ) => outputs.set(provider, { status: { provider, state, note, count: jobs.length }, jobs });
  const execute = (
    provider: ProviderId,
    action: () => Promise<
      | SearchLead[]
      | {
          jobs: SearchLead[];
          partial: boolean;
          note: string;
        }
    >,
    note = 'Fetched from the declared source.',
  ) => {
    tasks.push(
      action()
        .then((result) => {
          if (Array.isArray(result)) setStatus(provider, 'ok', note, result);
          else setStatus(provider, result.partial ? 'partial' : 'ok', result.note, result.jobs);
        })
        .catch(() => {
          // Never disclose provider request URLs: some contain API keys.
          setStatus(provider, 'error', 'Provider could not be reached or returned invalid data.');
        }),
    );
  };

  if (selected('jobx')) {
    execute('jobx', async () => {
      const result = await searchJobs({
        q: options.q,
        page: options.page,
        ...(options.country ? { country: options.country } : {}),
        ...(options.remoteOnly === 'true' ? { workplace: 'remote' } : {}),
        ...(options.eligibleCountry ? { eligibleCountry: options.eligibleCountry } : {}),
        ...(options.employmentType ? { employmentType: options.employmentType } : {}),
        ...(options.days ? { days: options.days } : {}),
        sort: options.sort,
      });
      return result.jobs.map((job) => ({
        id: 'jobx:' + job.id,
        provider: 'jobx' as const,
        providerName: 'Jobx approved catalog',
        title: job.title,
        company: job.companyName,
        location: job.locationLabel,
        url: jobPath(job),
        excerpt: job.descriptionText.slice(0, 360),
        postedAt: job.originalPostedAt?.toISOString() ?? null,
        provenance: 'published_catalog' as const,
        attributionUrl: null,
        attributionLogoUrl: null,
      }));
    });
  }

  if (selected('himalayas')) {
    if (!env.FEDERATED_HIMALAYAS_ENABLED)
      setStatus(
        'himalayas',
        'not_configured',
        'Public keyless source is disabled by operator setting.',
      );
    else
      execute(
        'himalayas',
        async () => {
          // The public API is shared. Cache identical queries for six hours.
          // Do not send account identifiers, CVs or user profiles to this service.
          const country = options.country ?? options.market?.toUpperCase();
          const cacheKey =
            'federated:himalayas:v2:' +
            digest(
              JSON.stringify({
                q: options.q.toLowerCase(),
                country: country ?? '',
                page: options.page,
              }),
            );
          const redis = env.REDIS_URL ? getRedis() : null;
          if (redis) {
            const cached = await redis.get(cacheKey);
            if (cached) {
              try {
                const parsed: unknown = JSON.parse(cached);
                const valid = cachedHimalayas(parsed);
                if (valid) return valid;
              } catch {
                // Refetch invalid cached values rather than surfacing broken results.
              }
            }
          }
          await rateLimit('federated:provider:himalayas:day', 80, 86400);
          const leads = await fetchHimalayas({ q: options.q, page: options.page, country });
          if (redis) {
            try {
              await redis.set(cacheKey, JSON.stringify(leads), 'EX', 21600);
            } catch {
              // Best-effort cache: the upstream request already passed its budget guard.
              // Preserve valid results if Redis fails after the fetch.
            }
          }
          return leads;
        },
        options.location
          ? 'Himalayas has no city-level location filter; results use the selected country or worldwide.'
          : 'Fetched remote vacancies from Himalayas.',
      );
  }

  if (selected('adzuna')) {
    const logo = env.FEDERATED_ADZUNA_ATTRIBUTION_LOGO_URL?.trim() ?? '';
    // Serve approved logo art from our own public directory, not an arbitrary third-party tracker.
    const logoSafe = /^\/[a-z0-9/_-]+\.(?:png|svg|webp)$/i.test(logo) && !logo.includes('..');
    const approvedMarkets = [
      ...new Set(
        (env.FEDERATED_ADZUNA_MARKETS ?? '')
          .split(',')
          .map((market) => market.trim().toLowerCase())
          .filter((market) => Object.hasOwn(ADZUNA_MARKET_DOMAINS, market)),
      ),
    ].slice(0, 12);
    const markets = options.market
      ? approvedMarkets.filter((value) => value === options.market)
      : approvedMarkets.slice(0, 2);
    if (
      !env.FEDERATED_ADZUNA_ENABLED ||
      !env.FEDERATED_ADZUNA_APP_ID ||
      !env.FEDERATED_ADZUNA_APP_KEY ||
      !logoSafe ||
      approvedMarkets.length === 0
    )
      setStatus(
        'adzuna',
        'not_configured',
        'Provider key, permitted markets, and required official logo/attribution must be configured.',
      );
    else if (options.remoteOnly === 'true')
      setStatus(
        'adzuna',
        'skipped',
        'Remote-only filtering is not confirmed for this API adapter.',
      );
    else if (!markets.length)
      setStatus('adzuna', 'skipped', 'Selected market is not among the authorized Adzuna markets.');
    else
      execute('adzuna', async () => {
        // Limit this provider globally, in addition to per-account API throttling.
        const requests = await Promise.allSettled(
          markets.map(async (market) => {
            // Rate-limit each market separately, then fetch concurrently.
            await rateLimit('federated:provider:adzuna:day', 90, 86400);
            return fetchAdzuna(
              query,
              {
                appId: env.FEDERATED_ADZUNA_APP_ID!,
                appKey: env.FEDERATED_ADZUNA_APP_KEY!,
                logoUrl: logo,
              },
              [market],
            );
          }),
        );
        const succeeded = requests.filter(
          (item): item is PromiseFulfilledResult<SearchLead[]> => item.status === 'fulfilled',
        );
        if (!succeeded.length) throw new Error('ADZUNA_MARKETS_UNAVAILABLE');
        const failed = requests.length - succeeded.length;
        return {
          jobs: succeeded.flatMap((item) => item.value),
          partial: failed > 0,
          note: failed
            ? failed + ' of ' + requests.length + ' configured markets unavailable.'
            : 'Fetched from the selected Adzuna markets.',
        };
      });
  }

  if (selected('usajobs')) {
    if (
      !env.FEDERATED_USAJOBS_ENABLED ||
      !env.FEDERATED_USAJOBS_API_KEY ||
      !env.FEDERATED_USAJOBS_EMAIL
    )
      setStatus(
        'usajobs',
        'not_configured',
        'USAJOBS registered email and official API key are required.',
      );
    else if (options.market && options.market !== 'us')
      setStatus('usajobs', 'skipped', 'USAJOBS searches United States announcements only.');
    else
      execute('usajobs', async () => {
        await rateLimit('federated:provider:usajobs:day', 300, 86400);
        return fetchUsaJobs(
          query,
          { apiKey: env.FEDERATED_USAJOBS_API_KEY!, email: env.FEDERATED_USAJOBS_EMAIL! },
          options.remoteOnly === 'true',
        );
      });
  }

  if (selected('jooble')) {
    const region = env.FEDERATED_JOOBLE_REGION?.trim().toLowerCase() ?? '';
    if (
      !env.FEDERATED_JOOBLE_ENABLED ||
      !env.FEDERATED_JOOBLE_API_KEY ||
      !/^[a-z]{2}$/.test(region)
    )
      setStatus(
        'jooble',
        'not_configured',
        'A Jooble key and its exact regional market must be configured.',
      );
    else if (options.remoteOnly === 'true')
      setStatus('jooble', 'skipped', 'This adapter cannot establish an exact remote-only feed.');
    else if (options.market && options.market !== (region === 'uk' ? 'gb' : region))
      setStatus(
        'jooble',
        'skipped',
        'The configured Jooble key covers a different national market.',
      );
    else if (!options.location)
      setStatus('jooble', 'skipped', 'Provide a location to search the configured Jooble region.');
    else
      execute('jooble', async () => {
        // Jooble free keys have an unusually small lifetime allowance.
        await rateLimit('federated:provider:jooble:day', 10, 86400);
        return fetchJooble(query, {
          apiKey: env.FEDERATED_JOOBLE_API_KEY!,
          region,
        });
      });
  }

  await Promise.all(tasks);
  // Preserve each provider's relevance ordering. Rankings cannot be compared across APIs.
  const grouped = providerOrder.flatMap((id) => outputs.get(id)?.jobs ?? []);
  const providers = providerOrder.flatMap((id) => {
    const item = outputs.get(id);
    return item ? [item.status] : [];
  });
  return {
    items: uniqueLeads(grouped, 75).map((lead) => ({
      ...lead,
      saveToken: userId ? sealExternalLead(lead, userId) : null,
    })),
    providers,
    query: options,
    checkedAt: new Date().toISOString(),
    explanation:
      'This combines approved Jobx listings with separately labeled external provider leads. External leads are not imported, employer-verified by Jobx, or proof of applicant eligibility. Open the source and verify the posting before applying.',
  };
}
