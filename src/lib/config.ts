import { z } from 'zod';
const optional = z.string().optional();
const bool = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');
export const environmentSchema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  SITE_NAME: z.string().min(1).default('CareerAtlas'),
  SITE_URL: z
    .url()
    .default('http://localhost:3000')
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ['http:', 'https:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname === '/'
        );
      } catch {
        return false;
      }
    }, 'SITE_URL must be an HTTP(S) origin without credentials, path, query or fragment')
    .transform((value) => new URL(value).origin),
  BRAND_COLOR: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#123d32'),
  SUPPORT_EMAIL: optional,
  DATABASE_URL: optional,
  DATABASE_SSL: bool,
  REDIS_URL: optional,
  AUTH_SECRET: optional,
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  GITHUB_CLIENT_ID: optional,
  GITHUB_CLIENT_SECRET: optional,
  RESEND_API_KEY: optional,
  EMAIL_TRANSPORT: z.enum(['resend', 'development']).default('resend'),
  EMAIL_FROM: optional,
  DEMO_MODE: bool,
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  PAYSTACK_SECRET_KEY: optional,
  S3_ENDPOINT: optional,
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: optional,
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  GOOGLE_INDEXING_ENABLED: bool,
  GOOGLE_INDEXING_DAILY_LIMIT: z.coerce.number().int().min(1).max(10000).default(100),
  GOOGLE_CLIENT_EMAIL: optional,
  GOOGLE_PRIVATE_KEY: optional,
  ANALYTICS_ENABLED: bool,
  SOURCE_BROWSER_ENABLED: bool,

  // Public no-key job search. Enabled by default, can be disabled by the operator.
  FEDERATED_HIMALAYAS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  // Licensed, opt-in external search. Never expose provider keys to the client.
  FEDERATED_ADZUNA_ENABLED: bool,
  FEDERATED_ADZUNA_APP_ID: optional,
  FEDERATED_ADZUNA_APP_KEY: optional,
  FEDERATED_ADZUNA_MARKETS: optional,
  FEDERATED_ADZUNA_ATTRIBUTION_LOGO_URL: optional,
  FEDERATED_USAJOBS_ENABLED: bool,
  FEDERATED_USAJOBS_API_KEY: optional,
  FEDERATED_USAJOBS_EMAIL: optional,
  FEDERATED_JOOBLE_ENABLED: bool,
  FEDERATED_JOOBLE_API_KEY: optional,
  FEDERATED_JOOBLE_REGION: optional,
  JOB_EXTERNAL_SAVE_PROVIDERS: optional,
  // Operators alone configure scheduled provider searches, disabled by default.
  JOB_AUTONOMOUS_PROVIDER_DISCOVERY_ENABLED: bool,
  JOB_AUTONOMOUS_PROVIDER_DISCOVERY_SEEDS: optional,
  JOB_AUTONOMOUS_PROVIDER_DISCOVERY_INTERVAL_HOURS: z.coerce
    .number()
    .int()
    .min(6)
    .max(168)
    .default(24),

  // Apify integration
  APIFY_TOKEN: optional,
  APIFY_IMPORT_ENABLED: bool,
  APIFY_IMPORT_INTERVAL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  APIFY_ACTOR_ID: optional,

  // Autonomous job-source discovery
  JOB_DISCOVERY_ENABLED: bool,
  JOB_DISCOVERY_SEEDS: optional,
  JOB_DISCOVERY_INTERVAL_MINUTES: z.coerce.number().int().min(15).max(10080).default(60),
});
export const env = environmentSchema.parse(process.env);
export const isProduction = env.APP_ENV === 'production';
export function assertRuntime() {
  if (process.env.VERCEL_ENV === 'production' && env.APP_ENV !== 'production')
    throw new Error('A production Vercel deployment must use APP_ENV=production');
  if (process.env.VERCEL_ENV === 'preview' && env.APP_ENV === 'production')
    throw new Error('A preview deployment must not be treated as public production');
  if (
    env.APP_ENV === 'production' &&
    process.env.VERCEL !== '1' &&
    !process.env.TRUSTED_PROXY_IP_HEADER
  )
    throw new Error('Production self-hosting requires a trusted ingress IP header configuration');
  if (
    process.env.TRUSTED_PROXY_IP_HEADER &&
    !['x-real-ip', 'cf-connecting-ip'].includes(process.env.TRUSTED_PROXY_IP_HEADER)
  )
    throw new Error('TRUSTED_PROXY_IP_HEADER must name a supported sanitized ingress header');
  if (env.EMAIL_TRANSPORT === 'development' && !['development', 'test'].includes(env.APP_ENV))
    throw new Error('Development email transport is forbidden outside development/test');
  if (env.GOOGLE_INDEXING_ENABLED && (!env.GOOGLE_CLIENT_EMAIL || !env.GOOGLE_PRIVATE_KEY))
    throw new Error('Enabled Google Indexing requires service account credentials');
  for (const keys of [
    ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
    ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'],
    ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'],
  ] as const) {
    if (keys.some((key) => Boolean(env[key])) && keys.some((key) => !env[key]))
      throw new Error(`Incomplete integration configuration: ${keys.join(', ')}`);
  }
  if (env.APIFY_IMPORT_ENABLED && !env.APIFY_TOKEN)
    throw new Error('Scheduled Apify imports require APIFY_TOKEN');
  for (const key of ['DATABASE_URL', 'REDIS_URL', 'AUTH_SECRET'] as const)
    if (!env[key]) throw new Error(`Missing ${key}`);
  if ((env.AUTH_SECRET?.length ?? 0) < 32)
    throw new Error('AUTH_SECRET must be at least 32 characters');
  if (isProduction && /replace-with|ci-only|test-secret|change-me/i.test(env.AUTH_SECRET ?? ''))
    throw new Error('Replace the example AUTH_SECRET before production');
  if (
    isProduction &&
    (!env.EMAIL_FROM ||
      !z.email().safeParse(/<([^<>]+)>$/.exec(env.EMAIL_FROM.trim())?.[1] ?? env.EMAIL_FROM.trim())
        .success)
  )
    throw new Error('Production requires a valid EMAIL_FROM sender address');
  if (
    isProduction &&
    (env.DEMO_MODE ||
      !env.SITE_URL.startsWith('https://') ||
      !env.RESEND_API_KEY ||
      !env.EMAIL_FROM ||
      env.EMAIL_TRANSPORT !== 'resend')
  )
    throw new Error('Production requires HTTPS, verified email delivery and DEMO_MODE=false');
}
export const brand = {
  name: env.SITE_NAME,
  url: env.SITE_URL.replace(/\/$/, ''),
  color: env.BRAND_COLOR,
};
