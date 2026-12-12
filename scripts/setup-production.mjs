import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [domain, email] = process.argv.slice(2);
if (
  !domain ||
  !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
  /(?:^|\.)(?:example\.(?:com|org|net)|invalid|localhost|test)$/.test(domain) ||
  !email ||
  !/^[^\s@'"$`]+@[^\s@'"$`]+\.[^\s@'"$`]+$/.test(email)
) {
  throw new Error('Usage: node scripts/setup-production.mjs <real-hostname> <operator-email>');
}
let content = await readFile(resolve(root, '.env.production.example'), 'utf8');
const values = {
  SITE_HOST: domain,
  ACME_EMAIL: email,
  SUPPORT_EMAIL: email,
  POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
  REDIS_PASSWORD: randomBytes(32).toString('hex'),
  AUTH_SECRET: randomBytes(48).toString('hex'),
};
for (const [key, value] of Object.entries(values))
  content = content.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}='${value}'`);
await writeFile(resolve(root, '.env.production'), content, { flag: 'wx', mode: 0o600 });
console.log(
  'Created .env.production with independent secrets. Add your verified sender and RESEND_API_KEY before deployment. Existing configuration is never overwritten.',
);
