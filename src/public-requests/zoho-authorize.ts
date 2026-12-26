import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, lstat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveZohoOrigins } from './zoho-mail.js';

const callbackPath = '/api/auth/zoho/callback';
const startPath = '/api/auth/zoho/start';
const resultPath = '/api/auth/zoho/result';
const redirectUri = `http://localhost:3000${callbackPath}`;
const tokenPattern = /^[A-Za-z0-9._-]{10,4096}$/;

class SetupError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new SetupError(`Falta configurar ${name}.`);
  return value;
}

function setupConfig(env: NodeJS.ProcessEnv) {
  const clientId = required(env, 'ZOHO_CLIENT_ID');
  const clientSecret = required(env, 'ZOHO_CLIENT_SECRET');
  let accountsOrigin: string;
  try { accountsOrigin = resolveZohoOrigins(env).accountsOrigin; }
  catch { throw new SetupError('La región o los dominios de Zoho no son válidos. Consulta el README del backend.'); }
  if (required(env, 'ZOHO_REDIRECT_URI') !== redirectUri) {
    throw new SetupError('ZOHO_REDIRECT_URI debe coincidir con la redirección local registrada.');
  }
  if (env.ZOHO_REFRESH_TOKEN?.trim()) {
    throw new SetupError('Ya existe ZOHO_REFRESH_TOKEN. No se reemplazará automáticamente.');
  }
  const cacheKey = env.ZOHO_MAIL_CACHE_KEY?.trim();
  if (cacheKey && (!/^[A-Za-z0-9_-]{43}$/.test(cacheKey) ||
      Buffer.from(cacheKey, 'base64url').toString('base64url') !== cacheKey)) {
    throw new SetupError('ZOHO_MAIL_CACHE_KEY no es válida.');
  }
  return { clientId, clientSecret, accountsOrigin, cacheKey };
}

async function ensureEnvFile(path: string): Promise<void> {
  try {
    const file = await lstat(path);
    if (!file.isFile()) throw new Error();
  } catch {
    throw new SetupError('No se encontró un archivo .env local regular. Créalo antes de continuar.');
  }
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(message);
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, {
    Location: location,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  response.end();
}

type SetupOptions = {
  env: NodeJS.ProcessEnv;
  envPath: string;
  fetcher?: typeof fetch;
  port?: number;
  timeoutMs?: number;
  onReady: (url: string) => void;
};

export async function runZohoSetup(options: SetupOptions): Promise<void> {
  const config = setupConfig(options.env);
  await ensureEnvFile(options.envPath);
  const state = randomBytes(32).toString('base64url');
  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  let started = false;
  let processing = false;
  let outcome: 'success' | 'failure' | undefined;
  let failure: SetupError | undefined;

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let timer: ReturnType<typeof setTimeout>;
    let closing = false;
    const finish = (error?: SetupError) => {
      if (closing) return;
      closing = true;
      clearTimeout(timer);
      server.close(() => error ? rejectPromise(error) : resolvePromise());
    };
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 3000;
        if (request.method !== 'GET' || request.headers.host !== `localhost:${port}` ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) {
          reply(response, 403, 'Solicitud no permitida.');
          return;
        }
        const url = new URL(request.url ?? '/', `http://localhost:${port}`);
        if (url.pathname === startPath && !processing && !outcome) {
          started = true;
          const authorization = new URL('/oauth/v2/auth', config.accountsOrigin);
          authorization.search = new URLSearchParams({
            client_id: config.clientId, response_type: 'code', redirect_uri: redirectUri,
            scope: 'ZohoMail.messages.CREATE', access_type: 'offline', prompt: 'consent', state,
          }).toString();
          redirect(response, authorization.href);
          return;
        }
        if (url.pathname === resultPath && outcome) {
          reply(response, outcome === 'success' ? 200 : 400, outcome === 'success'
            ? 'Autorización completada. Puedes cerrar esta ventana y volver a la terminal.'
            : 'No se completó la autorización. Consulta la terminal.');
          finish(failure);
          return;
        }
        if (url.pathname !== callbackPath || !started || processing || outcome) {
          reply(response, 404, 'Página no disponible.');
          return;
        }
        const returnedStates = url.searchParams.getAll('state');
        const returnedState = returnedStates[0] ?? '';
        if (returnedStates.length !== 1 || Buffer.byteLength(returnedState) !== Buffer.byteLength(state) ||
            !timingSafeEqual(Buffer.from(returnedState), Buffer.from(state))) {
          reply(response, 400, 'La autorización no coincide con esta sesión.');
          return;
        }
        processing = true;
        clearTimeout(timer);
        try {
          const codes = url.searchParams.getAll('code');
          const provider = url.searchParams.getAll('accounts-server');
          if (url.searchParams.has('error') || codes.length !== 1 || !codes[0] ||
              codes[0].length > 4096 || provider.length > 1 ||
              (provider.length === 1 && provider[0] !== config.accountsOrigin)) {
            throw new SetupError('Zoho no confirmó la autorización o la región no coincide.');
          }
          let tokenResponse: Response;
          try {
            tokenResponse = await fetcher(`${config.accountsOrigin}/oauth/v2/token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                grant_type: 'authorization_code', client_id: config.clientId, client_secret: config.clientSecret,
                redirect_uri: redirectUri, code: codes[0],
              }),
              redirect: 'manual',
              signal: AbortSignal.timeout(10000),
            });
          } catch {
            throw new SetupError('No fue posible conectar con Zoho para completar la autorización.');
          }
          if (!tokenResponse.ok) throw new SetupError('Zoho rechazó el intercambio de autorización.');
          let payload: unknown;
          try { payload = await tokenResponse.json(); }
          catch { throw new SetupError('Zoho devolvió una respuesta de autorización inválida.'); }
          const refreshToken = typeof payload === 'object' && payload !== null && 'refresh_token' in payload
            ? payload.refresh_token : undefined;
          if (typeof refreshToken !== 'string' || !tokenPattern.test(refreshToken)) {
            throw new SetupError('Zoho no devolvió un token de renovación válido. Revisa el consentimiento e inténtalo de nuevo.');
          }
          await ensureEnvFile(options.envPath);
          const cacheEntry = config.cacheKey ? '' : `ZOHO_MAIL_CACHE_KEY=${randomBytes(32).toString('base64url')}\n`;
          try {
            await appendFile(options.envPath, `\n${cacheEntry}ZOHO_REFRESH_TOKEN=${refreshToken}\n`, { encoding: 'utf8' });
          } catch {
            throw new SetupError('No se pudo guardar la configuración local. No se mostró el token.');
          }
          outcome = 'success';
        } catch (error) {
          outcome = 'failure';
          failure = error instanceof SetupError ? error : new SetupError('No se pudo completar la autorización.');
        }
        redirect(response, resultPath);
        clearTimeout(timer);
        timer = setTimeout(() => finish(failure), 10000);
        timer.unref();
      })().catch(() => {
        reply(response, 500, 'No se pudo completar la autorización.');
        finish(new SetupError('No se pudo completar la autorización.'));
      });
    });
    server.on('error', () => {
      if (closing) return;
      clearTimeout(timer);
      closing = true;
      rejectPromise(new SetupError('No se pudo iniciar el asistente local. Verifica que el puerto 3000 esté libre.'));
    });
    server.listen(options.port ?? 3000, 'localhost', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        finish(new SetupError('No se pudo iniciar el asistente local.'));
        return;
      }
      timer = setTimeout(() => finish(new SetupError('La autorización venció. Ejecuta el asistente de nuevo.')), options.timeoutMs ?? 300000);
      timer.unref();
      options.onReady(`http://localhost:${address.port}${startPath}`);
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runZohoSetup({
    env: process.env,
    envPath: resolve(process.cwd(), '.env'),
    onReady: (url) => console.log(`Abre ${url} en tu navegador y autoriza la cuenta Zoho Mail.`),
  }).then(
    () => console.log('Autorización completada. La configuración se guardó localmente.'),
    (error: unknown) => {
      console.error(error instanceof SetupError ? error.message : 'No se pudo completar la autorización.');
      process.exitCode = 1;
    },
  );
}
