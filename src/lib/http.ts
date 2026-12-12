import Redis from 'ioredis';
import { isIP } from 'node:net';
import { z, ZodError } from 'zod';
import { brand, env, isProduction } from './config';
import { AppError } from './errors';
import { log } from './log';
import { digest } from './security';
import { SourceError } from '@/integrations/sources/contracts';
let redis: Redis | undefined;
export function getRedis() {
  if (!env.REDIS_URL) throw new AppError(503, 'Redis is not configured');
  if (!redis) {
    redis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      commandTimeout: 5000,
    });
    redis.on('error', () => log('redis_connection_error'));
  }
  return redis;
}
export function sameOrigin(req: Request) {
  if (req.headers.get('origin') !== brand.url) throw new AppError(403, 'Invalid request origin');
}
/** Use only client-IP headers set and sanitized by a trusted ingress.
 * Without a verified proxy, use one fail-closed anonymous rate bucket, not spoofable forwarded headers.
 */
export function clientAddress(req: Request): string {
  const header =
    process.env.VERCEL === '1' ? 'x-vercel-forwarded-for' : process.env.TRUSTED_PROXY_IP_HEADER;
  if (!header || !['x-vercel-forwarded-for', 'x-real-ip', 'cf-connecting-ip'].includes(header))
    return 'unverified';
  const forwarded = req.headers.get(header);
  const address = forwarded?.split(',')[0]?.trim() ?? '';
  return isIP(address) ? address : 'unverified';
}
/** Overwrite the internal auth identity; callers cannot supply their own limiter key.
 * Construct from the URL instead of cloning a framework Request instance: Next.js
 * request wrappers can fail Undici's private-state checks when used as Request input.
 */
export function authClientRequest(req: Request): Request {
  const address = clientAddress(req);
  const headers = new Headers(req.headers);
  headers.set('x-careeratlas-auth-client', address === 'unverified' ? '0.0.0.0' : address);

  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    signal: req.signal,
  };
  if (req.body) {
    init.body = req.body;
    // Node.js requires this for a streaming request body.
    init.duplex = 'half';
  }
  return new Request(req.url, init);
}
export async function rateLimit(key: string, limit = 30, window = 60) {
  if (!env.REDIS_URL) {
    if (isProduction) throw new AppError(503, 'Rate limiting is unavailable');
    return;
  }
  const redis = getRedis();
  const result = (await redis.eval(
    "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
    1,
    'rate:' + digest(key),
    window,
  )) as number;
  if (result > limit) throw new AppError(429, 'Too many requests. Try again shortly.');
}
export async function rawBody(req: Request, maximum = 200000): Promise<string> {
  if (Number(req.headers.get('content-length')) > maximum)
    throw new AppError(413, 'Request is too large');
  const reader = req.body?.getReader();
  if (!reader) return '';
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maximum) {
      await reader.cancel();
      throw new AppError(413, 'Request is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export async function body<T extends z.ZodType>(req: Request, schema: T): Promise<z.infer<T>> {
  const text = await rawBody(req);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new AppError(400, 'Invalid JSON');
  }
  return schema.parse(data);
}
export async function endpoint(
  fn: () => Promise<unknown>,
  onUnexpectedError?: (error: unknown) => void,
) {
  try {
    const result = await fn();
    if (result instanceof Response) return result;
    return Response.json(result ?? { ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof SourceError)
      return Response.json(
        { error: error.message, code: error.code },
        {
          status: ['NOT_APPROVED', 'DISABLED', 'BUSY', 'PERMISSION'].includes(error.code)
            ? 409
            : 400,
          headers: { 'Cache-Control': 'no-store' },
        },
      );
    if (error instanceof AppError)
      return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof ZodError)
      return Response.json(
        { error: 'Please check the submitted fields', issues: error.flatten() },
        { status: 400 },
      );
    if (onUnexpectedError) {
      try {
        onUnexpectedError(error);
      } catch {
        // Diagnostics must never replace the original API error response.
      }
    }
    log('request_failed', { error: error instanceof Error ? error.name : 'unknown' });
    return Response.json(
      { error: 'The request could not be completed. Please try again.' },
      { status: 500 },
    );
  }
}
