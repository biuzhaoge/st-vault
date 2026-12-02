import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ArchivePort } from '../ports.js';

const ttlMs = 7 * 86400000;
const setupTtlMs = 20 * 60000;
const verifierSchema = z
  .object({
    salt: z.string().regex(/^[a-f0-9]{48}$/),
    hash: z.string().regex(/^[a-f0-9]{128}$/),
  })
  .strict();
const sessionSchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.number().int().positive(),
    credentialId: z.string().regex(/^[a-f0-9]{48}$/),
    clientId: z.string().uuid().optional(),
    retiredClients: z.array(z.string().uuid()).optional(),
  })
  .strict();
const lockoutSchema = z
  .object({
    failures: z.number().int().min(0).max(4),
    level: z.number().int().min(0).max(3),
    blockedUntil: z.number().int().nonnegative(),
  })
  .strict();
type Verifier = z.infer<typeof verifierSchema>;
type SavedSession = z.infer<typeof sessionSchema>;
type Lockout = z.infer<typeof lockoutSchema>;
type AuthStore = Pick<ArchivePort, 'getSetting' | 'setSetting'>;

const derive = (secret: string, salt: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(secret, salt, 64, (error, key) => (error ? reject(error) : resolve(key)));
  });
const digest = (token: string): string => createHash('sha256').update(token).digest('hex');
const emptyLockout = (): Lockout => ({ failures: 0, level: 0, blockedUntil: 0 });
function read<T>(raw: string, schema: z.ZodType<T>, code: string): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(code);
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(code);
  return result.data;
}
function tokenFrom(header: string | undefined, name: string): string | undefined {
  const prefix = `${name}=`;
  const part = header
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  const value = part?.slice(prefix.length);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}
export function sessionToken(header?: string): string | undefined {
  return tokenFrom(header, 'stv_next');
}
export function setupToken(header?: string): string | undefined {
  return tokenFrom(header, 'stv_setup');
}
export class LocalAuthError extends Error {
  constructor(
    readonly code:
      'setup_busy' | 'setup_expired' | 'rate_limited' | 'invalid_password' | 'session_replaced',
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = 'LocalAuthError';
  }
}

export class LocalAuth {
  private session?: SavedSession;
  private lifetime?: { id: string; signal: AbortSignal; end(): void };
  private pin: Verifier | undefined;
  private password: Verifier | undefined;
  private lockout = emptyLockout();
  private setupLease: { digest: string; expiresAt: number } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(
    private readonly archive: AuthStore,
    private readonly now: () => number,
    private readonly onOwnerEnded?: (id: string) => void,
  ) {}

  static async open(
    archive: AuthStore,
    now: () => number = Date.now,
    onOwnerEnded?: (id: string) => void,
  ): Promise<LocalAuth> {
    const auth = new LocalAuth(archive, now, onOwnerEnded);
    const [pin, password, sessions, lockout] = await Promise.all([
      archive.getSetting('local-auth.pin'),
      archive.getSetting('local-auth.password'),
      archive.getSetting('local-auth.sessions'),
      archive.getSetting('local-auth.lockout'),
    ]);
    if (pin) auth.pin = read(pin, verifierSchema, 'INVALID_PIN_RECORD');
    else if (password) auth.password = read(password, verifierSchema, 'INVALID_PASSWORD_RECORD');
    if (lockout) auth.lockout = read(lockout, lockoutSchema, 'INVALID_AUTH_LOCKOUT');
    if (sessions) {
      const entries = read(sessions, z.array(z.unknown()), 'INVALID_LOCAL_SESSIONS');
      const session = entries
        .flatMap((entry) => {
          const parsed = sessionSchema.safeParse(entry);
          return parsed.success &&
            parsed.data.credentialId === auth.pin?.salt &&
            parsed.data.expiresAt > now()
            ? [parsed.data]
            : [];
        })
        .at(-1);
      auth.activate(session);
      if (entries.length !== (session ? 1 : 0)) await auth.persist(session);
    }
    // A committed PIN wins after a crash between verifier replacement and old-record cleanup.
    if (auth.pin && password) await archive.setSetting('local-auth.password', '');
    return auth;
  }

  credential(): 'pin' | 'password' | null {
    return this.pin ? 'pin' : this.password ? 'password' : null;
  }
  setupRequired(): Promise<boolean> {
    return Promise.resolve(this.credential() === null);
  }
  authenticated(token?: string): boolean {
    return (
      !!this.session &&
      this.session.expiresAt > this.now() &&
      !!token &&
      /^[a-f0-9]{64}$/.test(token) &&
      this.session.digest === digest(token)
    );
  }
  owner(token?: string, clientId?: string): { id: string; signal: AbortSignal } | undefined {
    return this.authenticated(token) &&
      (!this.session?.clientId || this.session.clientId === clientId)
      ? this.lifetime
      : undefined;
  }
  activeOwner(id: string): boolean {
    return this.lifetime?.id === id && !!this.session && this.session.expiresAt > this.now();
  }
  claim(token: string | undefined, clientId: string): Promise<void> {
    return this.serial(async () => {
      if (!this.authenticated(token) || !this.session) throw new Error('unauthorized');
      if (this.session.clientId === clientId) return;
      const retired = this.session.retiredClients ?? [];
      if (retired.includes(clientId)) throw new LocalAuthError('session_replaced');
      await this.replace({
        ...this.session,
        clientId,
        ...(this.session.clientId ? { retiredClients: [...retired, this.session.clientId] } : {}),
      });
    });
  }
  setupAuthorized(token?: string): boolean {
    return (
      !this.pin &&
      !!token &&
      /^[a-f0-9]{64}$/.test(token) &&
      !!this.setupLease &&
      this.setupLease.expiresAt > this.now() &&
      this.setupLease.digest === digest(token)
    );
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    // Callers receive the rejection; only the queue tail recovers so later attempts can run.
    this.queue = result.catch(() => undefined);
    return result;
  }
  private checkThrottle(): void {
    if (this.lockout.blockedUntil > this.now())
      throw new LocalAuthError(
        'rate_limited',
        Math.ceil((this.lockout.blockedUntil - this.now()) / 1000),
      );
  }
  private async saveLockout(next: Lockout): Promise<void> {
    await this.archive.setSetting('local-auth.lockout', JSON.stringify(next));
    this.lockout = next;
  }
  private async failed(): Promise<void> {
    const failures = this.lockout.failures + 1;
    const level = failures === 5 ? Math.min(3, this.lockout.level + 1) : this.lockout.level;
    const blockedUntil = failures === 5 ? this.now() + [0, 60000, 300000, 900000][level] : 0;
    await this.saveLockout({ failures: failures === 5 ? 0 : failures, level, blockedUntil });
    this.checkThrottle();
  }
  private async matches(secret: string, verifier: Verifier): Promise<boolean> {
    const actual = await derive(secret, verifier.salt);
    return timingSafeEqual(actual, Buffer.from(verifier.hash, 'hex'));
  }
  beginSetup(password?: string, existingToken?: string): Promise<string> {
    return this.serial(async () => {
      if (this.pin) throw new Error('ALREADY_CONFIGURED');
      if (this.setupAuthorized(existingToken) && existingToken) return existingToken;
      if (this.setupLease && this.setupLease.expiresAt > this.now())
        throw new LocalAuthError('setup_busy');
      if (this.password) {
        this.checkThrottle();
        if (!password || password.length > 256 || !(await this.matches(password, this.password))) {
          await this.failed();
          throw new LocalAuthError('invalid_password');
        }
        await this.saveLockout(emptyLockout());
      }
      const token = randomBytes(32).toString('hex');
      this.setupLease = { digest: digest(token), expiresAt: this.now() + setupTtlMs };
      return token;
    });
  }
  completeSetup(pin: string, setupToken: string, clientId?: string): Promise<string> {
    return this.serial(async () => {
      if (!/^\d{6}$/.test(pin)) throw new Error('INVALID_PIN');
      if (!this.setupAuthorized(setupToken)) throw new LocalAuthError('setup_expired');
      const salt = randomBytes(24).toString('hex');
      const verifier = { salt, hash: (await derive(pin, salt)).toString('hex') };
      if (!this.setupAuthorized(setupToken)) throw new LocalAuthError('setup_expired');
      // Session binding changes in the same durable write as the verifier. Old tokens can
      // never regain access even if the process stops before the following cleanup writes.
      await this.archive.setSetting('local-auth.pin', JSON.stringify(verifier));
      this.pin = verifier;
      this.password = undefined;
      this.setupLease = undefined;
      await this.archive.setSetting('local-auth.password', '');
      await this.saveLockout(emptyLockout());
      return this.issue(clientId);
    });
  }
  login(pin: string, clientId?: string): Promise<string | null> {
    return this.serial(async () => {
      if (!/^\d{6}$/.test(pin)) throw new Error('INVALID_PIN');
      if (!this.pin) return null;
      this.checkThrottle();
      if (!(await this.matches(pin, this.pin))) {
        await this.failed();
        return null;
      }
      await this.saveLockout(emptyLockout());
      return this.issue(clientId);
    });
  }
  logout(token?: string, clientId?: string): Promise<boolean> {
    return this.serial(async () => {
      if (this.setupAuthorized(token)) {
        this.setupLease = undefined;
        return true;
      }
      if (!this.authenticated(token)) return false;
      if (!this.owner(token, clientId)) throw new LocalAuthError('session_replaced');
      await this.replace(undefined);
      return true;
    });
  }
  private async issue(clientId?: string): Promise<string> {
    if (!this.pin) throw new Error('PIN_REQUIRED');
    const token = randomBytes(32).toString('hex');
    await this.replace({
      digest: digest(token),
      expiresAt: this.now() + ttlMs,
      credentialId: this.pin.salt,
      ...(clientId ? { clientId } : {}),
    });
    return token;
  }
  private persist(session?: SavedSession): Promise<void> {
    return this.archive.setSetting('local-auth.sessions', JSON.stringify(session ? [session] : []));
  }
  private async replace(session?: SavedSession): Promise<void> {
    await this.persist(session);
    this.activate(session);
  }
  private activate(session?: SavedSession): void {
    const old = this.lifetime;
    this.session = session;
    this.lifetime = undefined;
    if (session) {
      const controller = new AbortController();
      this.lifetime = {
        id: session.clientId ? `${session.digest}:${session.clientId}` : session.digest,
        signal: controller.signal,
        end: () => controller.abort(),
      };
    }
    // Commit the successor before notifying any resources that belonged to its predecessor.
    if (old) {
      this.onOwnerEnded?.(old.id);
      old.end();
    }
  }
  cookie(token: string, secure = false): string {
    return `stv_next=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ttlMs / 1000}${secure ? '; Secure' : ''}`;
  }
  setupCookie(token: string, secure = false): string {
    return `stv_setup=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${setupTtlMs / 1000}${secure ? '; Secure' : ''}`;
  }
  clearSetupCookie(secure = false): string {
    return `stv_setup=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}
