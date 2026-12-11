import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentSchema } from '../../src/lib/config';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('canonical deployment origin', () => {
  it.each([
    'not-a-url',
    'https://',
    'https://jobs.example.com/path',
    'https://jobs.example.com/?a=1',
    'https://user:pass@jobs.example.com',
    'https://jobs.example.com/#jobs',
    'ftp://jobs.example.com',
  ])('rejects a non-origin SITE_URL: %s', (SITE_URL) => {
    expect(environmentSchema.safeParse({ SITE_URL }).success).toBe(false);
  });
  it('normalizes trailing slashes, hostname case and default ports', () => {
    expect(environmentSchema.parse({ SITE_URL: 'https://JOBS.EXAMPLE.COM:443/' }).SITE_URL).toBe(
      'https://jobs.example.com',
    );
  });
});

describe('production preflight', () => {
  async function runtime(extra: Record<string, string | undefined> = {}) {
    vi.stubEnv('APP_ENV', 'production');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('VERCEL_ENV', '');
    vi.stubEnv('SITE_URL', 'https://jobs.example.com');
    vi.stubEnv('AUTH_SECRET', 'a'.repeat(64));
    vi.stubEnv('TRUSTED_PROXY_IP_HEADER', 'x-real-ip');
    vi.stubEnv('EMAIL_TRANSPORT', 'resend');
    vi.stubEnv('RESEND_API_KEY', 'fixture-not-a-real-key');
    vi.stubEnv('EMAIL_FROM', 'Jobs <jobs@example.com>');
    for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
    vi.resetModules();
    return (await import('../../src/lib/config')).assertRuntime;
  }
  it('accepts the complete self-hosted core configuration', async () => {
    expect(await runtime()).not.toThrow();
  });
  it.each([
    { GOOGLE_CLIENT_ID: 'incomplete' },
    { GITHUB_CLIENT_SECRET: 'incomplete' },
    { S3_BUCKET: 'incomplete' },
    { STRIPE_SECRET_KEY: 'incomplete' },
    { APIFY_IMPORT_ENABLED: 'true', APIFY_TOKEN: '' },
    { EMAIL_FROM: 'not-an-email' },
    { TRUSTED_PROXY_IP_HEADER: '' },
    { DEMO_MODE: 'true' },
    { SITE_URL: 'http://jobs.example.com' },
    { VERCEL_ENV: 'preview' },
  ])('rejects incomplete or unsafe production settings: %j', async (extra) => {
    expect(await runtime(extra)).toThrow();
  });
});
