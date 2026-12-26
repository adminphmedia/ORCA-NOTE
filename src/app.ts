import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type RawServerDefault } from 'fastify';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, jsonSchemaTransformObject, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate, SESSION_COOKIE } from './auth.ts';
import { API_VERSION, config } from './config.ts';
import { db, sql } from './db.ts';
import { ApiError } from './errors.ts';
import { integrationApi } from './integration/api.ts';
import { integrationAdminRoutes } from './integration/admin.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import { backupRoutes } from './routes/backup.ts';
import { contentRoutes } from './routes/content.ts';
import { fileRoutes } from './routes/files.ts';
import { miscRoutes } from './routes/misc.ts';
import { searchRoutes } from './routes/search.ts';
import { shareRoutes } from './routes/shares.ts';
import { syncRoutes } from './routes/sync.ts';

export type App = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, ZodTypeProvider>;

let checked = { at: 0, on: false };
/** The updater leaves this file until the new version has proved itself. After two hours it no longer counts. */
async function updating(): Promise<boolean> {
  if (process.env.ORCA_SELF_TEST) return false;
  if (Date.now() - checked.at > 1000) checked = { at: Date.now(), on: await stat(join(process.env.CONTROL_DIR ?? '/control', 'out/maintenance')).then((s) => Date.now() - s.mtimeMs < 2 * 3600_000, () => false) };
  return checked.on;
}

const UI_POLICY = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export async function buildApp(opts: { logger?: boolean } = {}): Promise<App> {
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: config.logLevel,
      // Tokens travel in some paths; the log keeps only the route pattern.
      serializers: { req: (req) => ({ method: req.method, route: req.routeOptions?.url ?? '?', ip: req.ip }) },
    },
    trustProxy: config.trustProxy,
    bodyLimit: 10 * 1024 * 1024,
    routerOptions: { maxParamLength: 500 },
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(422).send({ error: { code: 'validation_failed', message: 'Některé údaje nejsou vyplněné správně.', details: { fields: err.validation.map((v) => ({ path: v.instancePath, message: v.message })) } } });
    }
    if (err.code === '40P01' || err.code === '40001') return reply.code(503).header('retry-after', '1').send({ error: { code: 'unavailable', message: 'Server je zaneprázdněný, zkus to znovu.' } });
    if (err.code === '23505') return reply.code(409).send({ error: { code: 'already_exists', message: 'Taková položka už existuje.' } });
    const status = err.statusCode ?? 500;
    if (status === 429) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Příliš mnoho požadavků. Zkus to za chvíli znovu.' } });
    if (status < 500) return reply.code(status).send({ error: { code: 'bad_request', message: 'Požadavek nejde zpracovat.' } });
    req.log.error({ err }, 'Neočekávaná chyba');
    return reply.code(500).send({ error: { code: 'internal', message: 'Na serveru nastala chyba.' } });
  });

  await app.register(cookie);
  await app.register(cors, { origin: config.allowedOrigins, credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] });
  await app.register(multipart, { limits: { files: 1, fileSize: config.maxFileBytes, fields: 20 }, throwFileSizeLimit: true });
  await app.register(rateLimit, { max: 1200, timeWindow: '1 minute' });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'ORCA NOTE API', version: API_VERSION, description: 'Rozhraní serveru ORCA NOTE. Web se přihlašuje cookie, aplikace a klíče hlavičkou Authorization: Bearer. Skupina integrations je jen pro čtení a má vlastní přihlášení klienta.' },
      servers: [{ url: '/' }],
      components: { securitySchemes: { cookie: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE }, bearer: { type: 'http', scheme: 'bearer' }, integration: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: '/api/v1/integrations/token', scopes: {} } } } } },
      security: [{ cookie: [] }, { bearer: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').header('cache-control', 'no-store');
    if (req.url.startsWith('/api/v1/') && await updating()) {
      return reply.code(503).header('retry-after', '10').send({ error: { code: 'updating', message: 'Právě se instaluje nová verze serveru. Za chvíli to zkus znovu.' } });
    }
    if (config.secureCookies) reply.header('strict-transport-security', 'max-age=31536000');
    if (!req.url.startsWith('/api/')) reply.header('content-security-policy', UI_POLICY);
  });
  // The web app is one page: files with a hash in the name never change, any other address opens index.html.
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../web', import.meta.url)), cacheControl: false,
    setHeaders: (res, path) => void res.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !/\.\w{1,8}(\?|$)/.test(req.url)) return reply.sendFile('index.html');
    return reply.code(404).send({ error: { code: 'not_found', message: 'Adresa neexistuje.' } });
  });

  app.get('/api/health', { schema: { hide: true } }, async () => {
    await db.one(sql`select 1`);
    return { status: 'ok' };
  });

  await app.register(async (scope) => {
    const v1 = scope.withTypeProvider<ZodTypeProvider>();
    v1.addHook('onRequest', authenticate);
    authRoutes(v1);
    contentRoutes(v1);
    fileRoutes(v1);
    searchRoutes(v1);
    shareRoutes(v1);
    syncRoutes(v1);
    miscRoutes(v1);
    adminRoutes(v1);
    backupRoutes(v1);
    integrationAdminRoutes(v1);
  }, { prefix: '/api/v1' });
  await app.register(async (scope) => integrationApi(scope.withTypeProvider<ZodTypeProvider>()), { prefix: '/api/v1/integrations' });
  return app;
}
