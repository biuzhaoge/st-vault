import { randomUUID } from 'node:crypto';
import { runtimeLogDestination, logContext } from '../runtime/runtime-logs.js';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  accountSyncConfigSchema,
  policySchema,
  subjectDirectory,
  timelineSchema,
  type ArchiveHealthStatus,
  type SiteRoutesStatus,
  type BackgroundTask,
} from '@st-vault/api-schema';
import type {
  AccountSyncPort,
  ArchivePort,
  PreviewsPort,
  ProviderPort,
  SupervisorPort,
} from '../ports.js';
import { defaultRuntimeSettings, type SettingsStore } from '../runtime/settings.js';
import type { SocksProxySettings } from '../runtime/socks-proxy.js';
import type { ResourceMonitor } from '../runtime/resources.js';
import { LocalAuth, LocalAuthError, sessionToken, setupToken } from './auth.js';
import { requestClient } from './client-id.js';
import { foregroundSignal } from './foreground.js';
import type { KeyVault } from './key-vault.js';
import { createKeyValidation } from './key-validation.js';
import {
  accountUnfollowBinding,
  AccountSyncError,
  createAccountSync,
} from '../account/account-sync.js';
import { createArchiveReasons, type OpenArchiveReasonProbe } from '../account/archive-reasons.js';
import { createPreviews, PreviewError } from '../previews/index.js';
import { registerPreviews } from './previews.js';
import { registerStatusHistory } from './status-history.js';
import { createLiveProxy, type LiveProxy } from '../live/index.js';
import { registerLive } from './live.js';
import { registerEvents } from './events.js';
import { registerAccountAvatar } from './account-avatar.js';
import { createSyncHub } from './sync.js';
import { accountFingerprint, createSyncState } from './sync-state.js';
import { registerWorkbench } from './workbench.js';
import { getExecutionPolicy } from '../runtime/execution-policy.js';
import { registerPersonal } from './personal.js';
import { registerMediaSelection } from './media-selection.js';
import { recordingRange } from './recording-range.js';
import { registerPlayback } from './playback.js';
import { archiveWindows } from '../archive/calendar-window.js';
import { SyncClock } from '../runtime/sync-clock.js';
import { drainServices } from '../runtime/lifecycle.js';
import { runBackground } from '../runtime/background.js';
import type { NetworkRouting } from '../network/network-routing.js';
import { registerNetworkRouting } from './network-routing.js';
import { registerSystem } from './system.js';
import { deploymentTimeZone } from '../runtime/time-zone.js';
import type { TrustProxySetting } from '../runtime/trust-proxy.js';
import { acceptsRequestOrigin } from './request-origin.js';

interface AppOptions {
  clock?: SyncClock;
  archive: ArchivePort;
  provider: ProviderPort;
  supervisor: SupervisorPort;
  vault: KeyVault;
  now?: () => number;
  uiRoot?: string;
  allowedOrigins?: string[];
  settings?: SettingsStore;
  socksProxy?: Pick<SocksProxySettings, 'get' | 'update' | 'signal'>;
  resources?: ResourceMonitor;
  mediaBusy?: () => boolean;
  archiveHealth?: () => ArchiveHealthStatus;
  retryArchiveHealth?: () => Promise<void>;
  siteRoutes?: () => SiteRoutesStatus;
  network?: NetworkRouting;
  accountSync?: AccountSyncPort;
  openArchiveReasonProbe?: OpenArchiveReasonProbe;
  previews?: PreviewsPort;
  live?: LiveProxy;
  backgroundTasks?: () => BackgroundTask[];
  ingressStats?: () => { subjects: number; retainedBytes: number; maxBytes: number };
  /** Opt-in only: trusting a hop lets it spoof client IP and protocol. */
  trustProxy?: TrustProxySetting;
}
const subjectId = z
  .string()
  .regex(/^stripchat:[1-9]\d*$/)
  .refine((value) => Number.isSafeInteger(Number(value.slice(10))));
const pinSchema = z.object({ pin: z.string().regex(/^[0-9]{6}$/) }).strict();
const setupSessionSchema = z.object({ password: z.string().min(1).max(256).optional() }).strict();
const keySchema = z
  .object({
    name: z
      .string()
      .regex(/^\S{1,128}$/)
      .refine((name) => !['__proto__', 'constructor', 'prototype'].includes(name)),
    value: z.string().trim().min(1).max(1024),
  })
  .strict();

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const timeZone = deploymentTimeZone();
  const { archive, provider, supervisor, vault } = options;
  const socksProxy = options.socksProxy;
  const keyValidation = createKeyValidation(
    vault,
    options.network?.keySample.bind(options.network),
  );
  const now = options.now ?? Date.now;
  const auth: LocalAuth = await LocalAuth.open(archive, now, (owner) => {
    sync.closeOwner(owner);
    playback.closeOwner(owner);
    for (const [controller, id] of operations) if (id === owner) controller.abort();
    // Revoke immediately. Slow upstream drains must not hold the new workspace's login.
    runBackground(live.destroyOwner(owner), 'live_owner_cleanup_failed');
  });
  const clock =
    options.clock ??
    new SyncClock({
      intervalMs: () => options.settings?.get().pollMs ?? defaultRuntimeSettings.pollMs,
      now,
    });
  const accountSync =
    options.accountSync ??
    (await createAccountSync({
      archive,
      provider,
      supervisor,
      vault,
      now,
      clock,
    }));
  const app = Fastify({
    logger: runtimeLogDestination
      ? {
          stream: runtimeLogDestination,
          serializers: {
            req: (request: FastifyRequest) => ({
              method: request.method,
              route: request.routeOptions.url,
            }),
          },
        }
      : false,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    bodyLimit: 512 * 1024,
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
  });
  app.addHook('onRequest', (request, reply, done) => {
    request.log.info({
      event: 'http_started',
      method: request.method,
      route: request.routeOptions.url,
    });
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished)
        request.log.warn({
          event: 'http_aborted',
          route: request.routeOptions.url,
          elapsedMs: Math.round(reply.elapsedTime),
        });
    });
    logContext.run({ requestId: request.id }, done);
  });
  app.addHook('onResponse', async (request, reply) => {
    const level = reply.statusCode >= 500 ? 'error' : 'info';
    request.log[level]({
      event: 'http_completed',
      method: request.method,
      route: request.routeOptions.url,
      status: reply.statusCode,
      elapsedMs: Math.round(reply.elapsedTime),
      subjectId:
        typeof request.params === 'object' &&
        request.params !== null &&
        'id' in request.params &&
        typeof request.params.id === 'string' &&
        /^stripchat:\d+$/.test(request.params.id)
          ? request.params.id
          : undefined,
    });
  });
  app.addHook('onError', async (request, _reply, error) => {
    request.log.warn({ event: 'http_failed', err: error, route: request.routeOptions.url });
  });
  const previews =
    options.previews ?? createPreviews({ archive, ffmpegPath: process.env.STV_FFMPEG_PATH });
  const live =
    options.live ??
    createLiveProxy({
      archive,
      provider,
      keyLookup: vault.lookup,
      onKeySample: vault.observeSample,
    });
  const operations = new Map<AbortController, string>();
  // Like runtime settings, expose the last durable value without blocking health
  // reporting on another database read. This process owns policy writes.
  let recordAll = (await archive.getSetting('recording.default')) === 'true';
  const loginAttempts = new Map<string, { count: number; until: number }>();
  const publicRoutes = new Set([
    '/api/session',
    '/api/session/claim',
    '/api/setup/session',
    '/api/login',
    '/api/logout',
  ]);
  let setupCompleting = false;
  let ready = true;
  const ownerOf = (request: FastifyRequest): string | undefined => {
    const id = request.clientLease?.id;
    return id && auth.activeOwner(id) ? id : undefined;
  };
  const archiveReasons =
    options.openArchiveReasonProbe &&
    createArchiveReasons({
      clock,
      archive,
      account: () => accountSync.status(),
      subscribeAccount: accountSync.subscribe?.bind(accountSync),
      openProbe: options.openArchiveReasonProbe,
      transportSignal: socksProxy ? () => socksProxy.signal() : undefined,
      now,
      onUpdated: (purged) =>
        sync.notify(purged ? ['subjects', 'timeline', 'events', 'personal'] : 'subjects'),
    });
  const syncState = createSyncState({
    archive,
    supervisor,
    accountSync,
    archiveReasons,
    resources: options.resources,
    settings: options.settings,
    keyCount: () => vault.count,
  });
  const sync = createSyncHub({
    clock,
    authorized: (owner) => auth.activeOwner(owner),
    now,
    read: syncState.read,
  });
  // One durable capture transition refreshes both the button and its coverage.
  const detachCapture = supervisor.subscribe?.((id, state) => {
    if (state === 'CAPTURING') sync.notify(['subjects', 'timeline'], { timelineSubjectIds: [id] });
    else sync.notify('subjects');
  });
  const detachMedia = archive.subscribeMedia?.((change) => {
    if (syncState.affectsDirectory(change)) sync.invalidate('subjects');
    if (change.kind === 'delete' && change.visibilityChanged)
      sync.notify(['timeline', 'system'], {
        timelineSubjectIds: [change.subjectId],
        timelineWindow: { fromMs: change.fromMs, toMs: change.toMs },
        calendarChanged: syncState.affectsCalendar(change.fromMs),
      });
  });
  const detachFavorites = archive.subscribeFavorites?.((commit) => sync.notifyFavorites(commit));
  let lastAccount = accountFingerprint(accountSync.status());
  const detachAccount = accountSync.subscribe?.((topic) => {
    if (topic === 'subjects') sync.notify(topic);
    const next = accountFingerprint(accountSync.status());
    if (next !== lastAccount) {
      lastAccount = next;
      sync.notify(['account', 'system']);
    }
  });
  const detachPlayback = live.subscribe?.(() => sync.notify('playback'));
  const detachNetwork = options.network?.subscribe(() => sync.notify('system'));
  app.addHook('onClose', (_instance, done) => {
    detachCapture?.();
    detachMedia?.();
    detachFavorites?.();
    detachAccount?.();
    detachPlayback?.();
    detachNetwork?.();
    done();
  });
  app.decorateRequest('clientLease', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    const url = request.url.split('?')[0];
    if (
      url === '/api/account-sync' ||
      url.startsWith('/api/account-sync/') ||
      url.startsWith('/api/setup')
    )
      reply.header('cache-control', 'no-store, private');
    if (
      request.method !== 'GET' &&
      request.method !== 'HEAD' &&
      !acceptsRequestOrigin(request.headers, options.allowedOrigins)
    )
      return reply.code(403).send({ error: 'origin_rejected' });
    const setupAccess =
      request.method === 'POST' &&
      url === '/api/setup' &&
      auth.setupAuthorized(setupToken(request.headers.cookie));
    if (url.startsWith('/api/') && !publicRoutes.has(url) && !setupAccess) {
      const token = sessionToken(request.headers.cookie);
      const lease = auth.owner(token, requestClient(request));
      if (!lease)
        return reply
          .code(401)
          .send({ error: auth.authenticated(token) ? 'session_replaced' : 'unauthorized' });
      request.clientLease = lease;
    }
    if (!ready && url !== '/health/live') return reply.code(503).send({ error: 'stopping' });
  });
  app.addHook('preHandler', async (request, reply) => {
    // Body upload and parsing can span a takeover. Gate side effects at admission as well.
    if (request.clientLease && !auth.activeOwner(request.clientLease.id))
      return reply.code(401).send({ error: 'session_replaced' });
  });
  app.addHook('onSend', async (request, reply, payload) => {
    // A read already executing in the database can finish after the document was evicted.
    if (!request.clientLease?.signal.aborted || reply.statusCode >= 400) return payload;
    if (payload instanceof Readable) payload.destroy();
    for (const header of ['content-length', 'content-range', 'etag']) reply.removeHeader(header);
    reply.code(401).type('application/json').header('cache-control', 'private, no-store');
    return JSON.stringify({ error: 'session_replaced' });
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_request' });
    const code = error instanceof Error ? error.message : '';
    if (code === 'unauthorized' || code === 'session_replaced')
      return reply.code(401).send({ error: code });
    if (code === 'ALREADY_CONFIGURED') return reply.code(409).send({ error: 'already_configured' });
    if (error instanceof LocalAuthError) {
      if (error.code === 'rate_limited') reply.header('retry-after', error.retryAfterSeconds ?? 60);
      return reply
        .code(error.code === 'rate_limited' ? 429 : error.code === 'invalid_password' ? 401 : 409)
        .send({ error: error.code });
    }
    if (code === 'SUBJECT_NOT_FOUND') return reply.code(404).send({ error: 'subject_not_found' });
    if (code === 'SUBJECT_ARCHIVED') return reply.code(409).send({ error: 'subject_archived' });
    if (code === 'PROXY_SETTINGS_UNAVAILABLE')
      return reply.code(503).send({ error: 'proxy_settings_unavailable' });
    if (code === 'CURSOR_STALE') return reply.code(409).send({ error: 'cursor_stale' });
    if (['STALE_DELETE_PLAN', 'MEDIA_SELECTION_STALE', 'PERSONAL_REVISION_STALE'].includes(code))
      return reply.code(409).send({ error: 'media_selection_stale' });
    if (code === 'COMMAND_ID_CONFLICT')
      return reply.code(409).send({ error: 'command_id_conflict' });
    if (code === 'MEDIA_DELETION_PENDING')
      return reply.code(503).send({ error: 'media_deletion_pending' });
    if (
      ['METADATA_READ_BUSY', 'METADATA_STORAGE_BUSY', 'MEDIA_SELECTION_QUEUE_FULL'].includes(code)
    )
      return reply.header('retry-after', 1).code(503).send({ error: 'archive_busy' });
    if (code === 'INVALID_MEDIA_SELECTION')
      return reply.code(400).send({ error: 'invalid_request' });
    if (code === 'INVALID_CURSOR') return reply.code(400).send({ error: 'invalid_cursor' });
    if (error instanceof AccountSyncError) {
      const status =
        error.code === 'account_unfollow_subject_missing'
          ? 404
          : error.code === 'cookies_invalid' || error.code === 'account_sync_disconnected'
            ? 400
            : error.code === 'cookies_expired'
              ? 422
              : error.code === 'account_sync_busy' ||
                  error.code === 'account_sync_cancelled' ||
                  error.code === 'account_unfollow_protected' ||
                  error.code === 'account_unfollow_account_changed' ||
                  error.code === 'account_origin_locked'
                ? 409
                : error.code === 'account_sync_unavailable'
                  ? 503
                  : error.code === 'account_sync_timeout'
                    ? 504
                    : 502;
      return reply.code(status).send({ error: error.code });
    }
    if (error instanceof PreviewError)
      return reply
        .code(
          error.code === 'preview_not_found'
            ? 404
            : error.code === 'preview_busy'
              ? 429
              : error.code === 'preview_unavailable'
                ? 503
                : error.code === 'preview_timeout'
                  ? 504
                  : error.code === 'preview_cancelled'
                    ? 409
                    : 502,
        )
        .send({ error: error.code });
    if (
      [
        'ARCHIVE_REQUIRES_RECOVERY',
        'ARCHIVE_CLOSED',
        'METADATA_WORKER_UNAVAILABLE',
        'PORTABLE_LIBRARY_REQUIRES_RECOVERY',
      ].includes(code)
    )
      return reply.code(503).send({ error: 'archive_unavailable' });
    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    )
      return reply.code(error.statusCode).send({ error: 'invalid_request' });
    return reply.code(500).send({ error: 'internal_error' });
  });
  app.get('/health/live', (_request, reply) => reply.send({ ok: true }));
  app.get('/health/ready', async (_request, reply) => {
    const health = options.archiveHealth?.();
    if (health)
      return reply.code(ready && !health.error ? 200 : 503).send({ ready: ready && !health.error });
    try {
      await archive.syncRevisions();
      return reply.code(ready ? 200 : 503).send({ ready });
    } catch {
      return reply.code(503).send({ ready: false });
    }
  });
  const sessionInfo = async (request: FastifyRequest) => {
    const token = sessionToken(request.headers.cookie);
    const owner = auth.owner(token, requestClient(request));
    if (!owner && auth.authenticated(token)) throw new LocalAuthError('session_replaced');
    const info = {
      authenticated: !!owner,
      timeZone,
      setupRequired: await auth.setupRequired(),
      credential: auth.credential() ?? undefined,
      setupAuthorized: auth.setupAuthorized(setupToken(request.headers.cookie)),
      ...(owner ? await archive.identity() : {}),
    };
    if (owner && !auth.activeOwner(owner.id)) throw new LocalAuthError('session_replaced');
    return info;
  };
  app.get('/api/session', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    return sessionInfo(request);
  });
  app.post('/api/session/claim', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const client = requestClient(request);
    if (!client) return reply.code(400).send({ error: 'invalid_request' });
    await auth.claim(sessionToken(request.headers.cookie), client);
    return sessionInfo(request);
  });
  app.get('/api/sync', (request, reply) => {
    const owner = ownerOf(request);
    if (!owner) return reply.code(401).send({ error: 'unauthorized' });
    if (!sync.open(owner, reply.raw)) return reply.code(429).send({ error: 'sync_busy' });
    reply.hijack();
    return reply;
  });
  app.addHook('onResponse', (request, reply, done) => {
    if (
      reply.statusCode < 400 &&
      !['GET', 'HEAD'].includes(request.method) &&
      !request.url.endsWith('/preview')
    ) {
      const route = request.url.split('?')[0];
      if (route.includes('/account-sync')) sync.invalidate('account');
      if (route.includes('/keys')) sync.notify('keys');
      if (route.includes('/settings')) sync.invalidate('system');
      if (route.startsWith('/api/network/')) sync.invalidate('system');
      if (route.includes('/events/read')) sync.invalidate('events');
    }
    done();
  });
  app.post('/api/diagnostics/player', async (request, reply) => {
    const value = z
      .object({
        subjectId: subjectId,
        media: z.enum(['live', 'archive']),
        phase: z.enum([
          'engine',
          'manifest',
          'decoding',
          'buffering',
          'network',
          'decoder',
          'ended',
          'blocked',
        ]),
        ready: z.boolean(),
        error: z.string().max(1024),
      })
      .strict()
      .parse(request.body);
    request.log.info({ event: 'browser_player_state', ...value });
    return reply.code(204).send();
  });
  const limitAuth = (request: FastifyRequest): void => {
    for (const [key, record] of loginAttempts) if (record.until <= now()) loginAttempts.delete(key);
    const previous = loginAttempts.get(request.ip);
    if (previous && previous.count >= 10)
      throw new LocalAuthError(
        'rate_limited',
        Math.max(1, Math.ceil((previous.until - now()) / 1000)),
      );
    if (loginAttempts.size >= 1000 && !previous) throw new LocalAuthError('rate_limited', 60);
    loginAttempts.set(request.ip, {
      count: (previous?.count ?? 0) + 1,
      until: previous?.until ?? now() + 60000,
    });
  };
  const secureCookie = (request: FastifyRequest): boolean =>
    request.protocol === 'https' || request.headers.origin === `https://${request.headers.host}`;
  app.post('/api/setup/session', { bodyLimit: 1024 }, async (request, reply) => {
    const { password } = setupSessionSchema.parse(request.body);
    limitAuth(request);
    const token = await auth.beginSetup(password, setupToken(request.headers.cookie));
    loginAttempts.delete(request.ip);
    reply.header('set-cookie', auth.setupCookie(token, secureCookie(request)));
    return { ok: true };
  });
  app.post('/api/setup', { bodyLimit: 1024 }, async (request, reply) => {
    const { pin } = pinSchema.parse(request.body);
    const owner = setupToken(request.headers.cookie);
    if (!owner || !auth.setupAuthorized(owner)) throw new LocalAuthError('setup_expired');
    if (setupCompleting) throw new LocalAuthError('setup_busy');
    setupCompleting = true;
    try {
      const token = await auth.completeSetup(pin, owner, requestClient(request));
      const secure = secureCookie(request);
      reply.header('set-cookie', [auth.cookie(token, secure), auth.clearSetupCookie(secure)]);
      return { ok: true };
    } finally {
      setupCompleting = false;
    }
  });
  app.post('/api/login', { bodyLimit: 1024 }, async (request, reply) => {
    const { pin } = pinSchema.parse(request.body);
    limitAuth(request);
    const token = await auth.login(pin, requestClient(request));
    if (!token) return reply.code(401).send({ error: 'invalid_pin' });
    loginAttempts.delete(request.ip);
    reply.header('set-cookie', auth.cookie(token, secureCookie(request)));
    return { ok: true };
  });
  app.post('/api/logout', async (request, reply) => {
    const token = sessionToken(request.headers.cookie);
    const setup = setupToken(request.headers.cookie);
    if (token) await auth.logout(token, requestClient(request));
    if (setup && (await auth.logout(setup)))
      reply.header('set-cookie', auth.clearSetupCookie(secureCookie(request)));
    // A late logout response must never erase a newer login cookie shared by browser tabs.
    return { ok: true };
  });
  const accountOperation = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const owner = ownerOf(request);
    if (!owner) throw new Error('unauthorized');
    const controller = new AbortController();
    operations.set(controller, owner);
    const detach = clock.subscribe(
      'account-operation-expiry',
      () => {
        if (!auth.activeOwner(owner)) controller.abort();
      },
      { everyPulse: true },
    );
    const cancel = (): void => controller.abort(),
      disconnected = (): void => {
        if (!reply.raw.writableEnded) cancel();
      };
    request.raw.once('aborted', cancel);
    reply.raw.once('close', disconnected);
    try {
      return await run(controller.signal);
    } finally {
      operations.delete(controller);
      detach();
      request.raw.removeListener('aborted', cancel);
      reply.raw.removeListener('close', disconnected);
    }
  };
  app.get('/api/account-sync', () => accountSync.status());
  registerAccountAvatar(app, accountSync);
  registerEvents(app, archive);
  app.get('/api/archive-calendar', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try {
      return {
        emptyDays:
          (await archive.emptyRecordingDays?.(
            undefined,
            foregroundSignal(request, controller.signal),
          )) ?? [],
      };
    } finally {
      reply.raw.removeListener('close', cancel);
    }
  });
  const execution = getExecutionPolicy();
  registerWorkbench(app, archive, {
    mediaBusy: options.mediaBusy,
    maxRequests: Math.max(4, Math.min(16, Math.floor(execution.networkConcurrency / 4))),
    rowConcurrency: 3,
    totalRowConcurrency: Math.max(
      3,
      Math.min(8, Math.floor(execution.database.interactiveConnections / 2)),
    ),
  });
  if (options.network) registerNetworkRouting(app, options.network, accountSync, archive);
  registerPersonal(app, archive);
  app.put('/api/account-sync', async (request, reply) => {
    const config = accountSyncConfigSchema.parse(request.body);
    return accountOperation(request, reply, (signal) => accountSync.configure(config, signal));
  });
  app.delete('/api/account-sync', async (_request, reply) => {
    const draft = await accountSync.disconnect();
    reply.header('cache-control', 'no-store, private');
    return { draft, status: accountSync.status() };
  });
  app.delete('/api/account-sync/favorites/:id', async (request, reply) => {
    const id = subjectId.parse((request.params as { id: string }).id);
    const { binding } = z
      .object({ binding: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(request.body);
    return accountOperation(request, reply, async (signal) => {
      if (!accountSync.unfollow) throw new AccountSyncError('account_sync_unavailable');
      await accountSync.unfollow(id, binding, signal);
      sync.notify(['subjects', 'timeline', 'events', 'personal']);
      return { subject: await archive.getSubject(id) };
    });
  });
  app.get('/api/keys', () => ({ keyCount: vault.count }));
  app.route({
    method: ['GET', 'PUT'],
    url: '/api/keys/current',
    async handler(request, reply) {
      reply.header('cache-control', 'no-store, private');
      if (request.method === 'PUT') {
        await vault.replace(keySchema.parse(request.body));
        keyValidation.start(true);
      }
      return {
        keyCount: vault.count,
        key: vault.key,
        status: vault.status(),
        checking: keyValidation.checking,
      };
    },
  });
  app.get('/api/subjects', async () => {
    const states = supervisor.states();
    const diagnostics = supervisor.diagnostics?.() ?? {};
    const binding = accountUnfollowBinding(accountSync.status());
    const subjects = await archive.listSubjects();
    const unfollowBinding =
      binding === accountUnfollowBinding(accountSync.status()) ? binding : undefined;
    const archiveReason = archiveReasons?.snapshot();
    return subjects.map((subject) => ({
      ...subject,
      directory: subjectDirectory(subject),
      archiveReason: subject.archiveReason ?? archiveReason?.(subject),
      unfollowBinding,
      captureState: states[subject.id] ?? 'IDLE',
      captureError: diagnostics[subject.id]?.error ?? null,
      lastCapturedAtMs: diagnostics[subject.id]?.lastSuccessMs ?? null,
    }));
  });
  app.patch('/api/subjects/policies', async (request) => {
    const requestedAtMs = Date.now();
    const input = z
      .object({
        ids: z.array(subjectId).min(1).max(1000),
        policy: policySchema,
      })
      .strict()
      .parse(request.body);
    const updated = await archive.setPolicies([...new Set(input.ids)], input.policy);
    await supervisor.requestRecording?.(input.ids, requestedAtMs);
    console.info(
      JSON.stringify({
        event: 'recording_policy_applied',
        subjects: input.ids.length,
        elapsedMs: Date.now() - requestedAtMs,
      }),
    );
    // Acknowledge the durable local policy, without waiting for every remote
    // status batch. Reconcile revokes disabled generations before polling.
    runBackground(supervisor.reconcile(), 'recording_reconcile_failed');
    return { updated };
  });
  app.put('/api/subjects/recording-default', async (request) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(request.body);
    const requestedAtMs = Date.now();
    const ids = await archive.setGlobalRecording(enabled);
    recordAll = enabled;
    sync.notify(['subjects', 'system']);
    runBackground(
      (async () => {
        await supervisor.requestRecording?.(ids, requestedAtMs);
        await supervisor.reconcile();
      })(),
      'recording_reconcile_failed',
    );
    return { enabled };
  });
  app.patch('/api/subjects/:id/policy', async (request) => {
    const requestedAtMs = Date.now();
    const id = subjectId.parse((request.params as { id: string }).id);
    const subject = await archive.setPolicy(id, policySchema.parse(request.body));
    await supervisor.requestRecording?.([id], requestedAtMs);
    runBackground(supervisor.reconcile(), 'recording_reconcile_failed');
    const diagnostic = supervisor.diagnostics?.()[id];
    return {
      ...subject,
      directory: subjectDirectory(subject),
      captureState: supervisor.states()[id] ?? 'IDLE',
      captureError: diagnostic?.error ?? null,
      lastCapturedAtMs: diagnostic?.lastSuccessMs ?? null,
    };
  });
  app.get('/api/subjects/:id/timeline', async (request) => {
    const id = subjectId.parse((request.params as { id: string }).id);
    const query = timelineSchema.parse(request.query);
    const cursor = z
      .string()
      .max(4096)
      .optional()
      .parse((request.query as { cursor?: string }).cursor);
    return archive.timeline(id, query.from, query.to, query.limit, cursor);
  });
  app.get('/api/subjects/:id/coverage', async (request) => {
    const id = subjectId.parse((request.params as { id: string }).id);
    const query = z
      .object({
        from: z.coerce.number().int().nonnegative(),
        to: z.coerce.number().int().positive(),
        buckets: z.coerce.number().int().min(1).max(720).default(240),
      })
      .refine((value) => value.to > value.from && value.to - value.from <= 31 * 86400000)
      .parse(request.query);
    return archive.coverage(id, query.from, query.to, query.buckets);
  });
  app.get('/api/subjects/:id/recording-bounds', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const id = subjectId.parse((request.params as { id: string }).id);
    const query = z
      .object({
        from: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        to: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .parse(request.query);
    await archiveWindows(archive, query.from, query.to);
    const range = await recordingRange(archive, id, query.from, query.to);
    return {
      subjectId: id,
      fromMs: range?.fromMs ?? null,
      toMs: range?.toMs ?? null,
    };
  });
  registerPreviews(app, previews, archive);
  const playback = registerPlayback(app, {
    archive,
    clock,
    now,
    ownerOf,
  });
  registerStatusHistory(app, archive);
  registerMediaSelection(app, archive, clock, (id) =>
    sync.notify('seen', { timelineSubjectIds: [id] }),
  );
  registerLive(app, live, { ownerOf });
  app.post('/api/subjects/:id/delete-unlocated', async (request) =>
    archive.deleteUnlocated(subjectId.parse((request.params as { id: string }).id)),
  );
  registerSystem(app, {
    archive,
    supervisor,
    clock,
    now,
    accountSync,
    previews,
    sync,
    recordAll: () => recordAll,
    settings: options.settings,
    resources: options.resources,
    archiveHealth: options.archiveHealth,
    retryArchiveHealth: options.retryArchiveHealth,
    siteRoutes: options.siteRoutes,
    network: options.network,
    backgroundTasks: () => [
      ...(options.backgroundTasks?.() ?? []),
      ...(archiveReasons ? [archiveReasons.backgroundTask()] : []),
    ],
    ingressStats: options.ingressStats,
  });
  app.put('/api/settings', async (request, reply) => {
    if (!options.settings) return reply.code(503).send({ error: 'settings_unavailable' });
    const settings = await options.settings.update(request.body);
    runBackground(
      options.resources?.check() ?? Promise.resolve(),
      'settings_resources_check_failed',
    );
    runBackground(supervisor.reconcile(), 'settings_reconcile_failed');
    return settings;
  });
  app.get('/api/settings/socks-proxy', (_request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!socksProxy) return reply.code(503).send({ error: 'proxy_settings_unavailable' });
    return socksProxy.get();
  });
  app.put('/api/settings/socks-proxy', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!socksProxy) return reply.code(503).send({ error: 'proxy_settings_unavailable' });
    const proxy = await socksProxy.update(request.body);
    sync.notify(['subjects', 'system']);
    return proxy;
  });
  app.get('/api/media/:id', async (request, reply) => {
    const id = z
      .string()
      .uuid()
      .parse((request.params as { id: string }).id);
    const object = await archive.media(id);
    if (!object) return reply.code(404).send({ error: 'media_not_found' });
    const size = object.bytes;
    reply
      .type(object.contentType)
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, no-store');
    let start = 0,
      end = size - 1;
    if (request.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (!match || (match[1] === '' && match[2] === ''))
        return reply.header('content-range', `bytes */${size}`).code(416).send();
      if (match[1] === '') {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0)
          return reply.header('content-range', `bytes */${size}`).code(416).send();
        start = Math.max(0, size - suffix);
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
      }
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end ||
        start >= size
      )
        return reply.header('content-range', `bytes */${size}`).code(416).send();
      reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
    }
    reply.header('content-length', end - start + 1);
    if (request.clientLease?.signal.aborted) throw new LocalAuthError('session_replaced');
    return reply.send(
      createReadStream(object.path, { start, end, signal: request.clientLease?.signal }),
    );
  });
  const uiRoot = path.resolve(
    options.uiRoot ?? fileURLToPath(new URL('../../../ui/dist/', import.meta.url)),
  );
  const sendUiFile = async (relative: string): Promise<{ file: string; type: string } | null> => {
    const candidate = path.resolve(uiRoot, relative);
    if (!candidate.startsWith(uiRoot + path.sep)) return null;
    try {
      const actual = await realpath(candidate);
      if (!actual.startsWith((await realpath(uiRoot)) + path.sep) || !(await stat(actual)).isFile())
        return null;
      return {
        file: actual,
        type: candidate.endsWith('.js')
          ? 'text/javascript'
          : candidate.endsWith('.css')
            ? 'text/css'
            : candidate.endsWith('.html')
              ? 'text/html'
              : candidate.endsWith('.png')
                ? 'image/png'
                : 'application/octet-stream',
      };
    } catch {
      return null;
    }
  };
  app.get('/', async (_request, reply) => {
    const file = await sendUiFile('index.html');
    if (!file) return reply.code(503).send({ error: 'ui_not_built' });
    return reply
      .header(
        'content-security-policy',
        "script-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
      )
      .header('referrer-policy', 'same-origin')
      .type(file.type)
      .send(createReadStream(file.file));
  });
  app.get('/assets/*', async (request, reply) => {
    const file = await sendUiFile(`assets/${(request.params as { '*': string })['*']}`);
    return file ? reply.type(file.type).send(createReadStream(file.file)) : reply.code(404).send();
  });
  app.addHook('preClose', async () => {
    ready = false;
    for (const controller of operations.keys()) controller.abort();
    await drainServices([
      () => sync.close(),
      () => supervisor.close(),
      () => accountSync.close(),
      () => archiveReasons?.close(),
      () => previews.close(),
      () => live.close(),
      () => playback.close(),
      () => keyValidation.close(),
    ]);
    if (!options.clock) await clock.close();
  });
  keyValidation.start();
  return app;
}
