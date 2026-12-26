import { createHash, hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

function env(name: string, fallback?: string): string {
  const file = process.env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Chybí povinné nastavení ${name}`);
}

const list = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

function load() {
  const appKey = env('APP_KEY');
  if (appKey.length < 32) throw new Error('APP_KEY musí mít alespoň 32 znaků');
  const publicUrl = env('PUBLIC_URL', 'http://localhost:8080').replace(/\/+$/, '');
  const derive = (purpose: string) => Buffer.from(hkdfSync('sha256', appKey, 'orca-note', purpose, 32));
  return {
    databaseUrl: env('DATABASE_URL'),
    publicUrl,
    host: env('HOST', '0.0.0.0'),
    port: Number(env('PORT', '8080')),
    dataDir: env('DATA_DIR', '/data'),
    backupDir: env('BACKUP_DIR', '/backup'),
    setupToken: env('SETUP_TOKEN', ''),
    /** Extra origins allowed to call the API with cookies (for example a local UI dev server). */
    allowedOrigins: [new URL(publicUrl).origin, ...list(env('ALLOWED_ORIGINS', ''))],
    /** Hosts on a private network that webhooks may target. Everything else private is refused. */
    webhookPrivateHosts: list(env('WEBHOOK_PRIVATE_HOSTS', '')),
    trustProxy: env('TRUST_PROXY', 'loopback,uniquelocal'),
    secureCookies: publicUrl.startsWith('https://'),
    maxFileBytes: Number(env('MAX_FILE_MB', '2048')) * 1024 * 1024,
    smtpUrl: env('SMTP_URL', ''),
    mailFrom: env('MAIL_FROM', 'ORCA NOTE <orca-note@localhost>'),
    ocrLanguages: env('OCR_LANGUAGES', 'ces+eng'),
    logLevel: env('LOG_LEVEL', 'info'),
    keys: { encrypt: derive('encrypt'), sign: derive('sign') },
    keyFingerprint: createHash('sha256').update(appKey).digest('hex').slice(0, 12),
  };
}

export const config = load();
/** Set by the image build, see .github/workflows/release.yml. */
export const VERSION = process.env.ORCA_VERSION || '0.1.0';
export const API_VERSION = '1.0';
