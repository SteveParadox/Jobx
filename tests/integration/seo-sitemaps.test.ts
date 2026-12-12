import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as s from '../../src/db/schema';
import { testDatabase, description } from '../helpers';
import { sitemapEntries, sitemapIndex } from '../../src/domain/sitemaps';
import { eligible, jobPath } from '../../src/domain/seo';
import { getPublicJob } from '../../src/domain/search';

vi.mock('../../src/lib/config', async (original) => ({
  ...(await original<typeof import('../../src/lib/config')>()),
  isProduction: true,
}));

let ctx: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => {
  ctx = await testDatabase();
});
afterAll(async () => {
  await ctx.client.close();
});

it('matches job sitemap membership to structured-data eligibility, including worldwide remote jobs', async () => {
  const [company] = await ctx.db
    .insert(s.employers)
    .values({
      name: 'Sitemap fixture',
      slug: 'sitemap-fixture',
      website: 'https://company.example.com',
      verificationStatus: 'verified',
    })
    .returning();
  const base = {
    employerId: company.id,
    title: 'Software Engineer',
    descriptionHtml: description,
    descriptionText: description.replace(/<[^>]*>/g, ''),
    locationLabel: 'Remote',
    workplace: 'remote',
    originalPostedAt: new Date('2020-01-01'),
    status: 'active',
  };
  const inputs = [
    { slug: 'worldwide', remoteEligibility: 'worldwide', remoteCountries: [] },
    { slug: 'restricted', remoteEligibility: 'restricted', remoteCountries: ['NG'] },
    { slug: 'unknown', remoteEligibility: 'unknown', remoteCountries: [] },
    { slug: 'onsite', workplace: 'onsite', country: 'NG' },
    { slug: 'short', remoteEligibility: 'worldwide', descriptionText: 'Too short' },
    { slug: 'undated', remoteEligibility: 'worldwide', originalPostedAt: null },
    { slug: 'future', remoteEligibility: 'worldwide', originalPostedAt: new Date('2099-01-01') },
    { slug: 'expired', remoteEligibility: 'worldwide', expiresAt: new Date('2020-01-02') },
  ];
  const rows = await ctx.db
    .insert(s.jobs)
    .values(inputs.map((input) => ({ ...base, ...input, fingerprint: input.slug })))
    .returning();
  const entries = await sitemapEntries('jobs', 0);
  expect(entries).toHaveLength(3);
  for (const row of rows) {
    const publicJob = await getPublicJob(row.id);
    expect(
      entries.some((entry) => entry.url.endsWith(jobPath(row))),
      row.slug,
    ).toBe(Boolean(publicJob && eligible(publicJob)));
  }
  expect(await sitemapIndex()).toContain('http://localhost:3000/sitemaps/jobs/0.xml');
});
