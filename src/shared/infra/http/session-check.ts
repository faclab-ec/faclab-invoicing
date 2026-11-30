import { logger } from '#/shared/logger';

import { AuthUnavailableError } from './jwks';

// A person's access token is worth what its session in faclab-core is (S9.4): a logout, a
// removal or a change of role, branches or password closes it, and faclab-core stops answering
// its tokens at once. This service can't read faclab-core's sessions, so it asks its
// GET /api/auth/session with the same token: 204 while the session is open, 401 SESSION_ENDED
// once it isn't. The answer is kept `ttlMs` per session, so a closed session stops working here
// within that time; a closed one is kept until the token expires (it never opens again).
// faclab-core unreachable: 503 AUTH_UNAVAILABLE, nothing kept (fails closed, like the JWKS).

/** The session of a person's token, already verified */
export interface SessionOfToken {
  token: string;
  tenantId: string;
  sessionId: number;
  // The token's `exp`, in milliseconds
  expiresAt: number;
}

export interface SessionCheck {
  /** Resolves when the session is open; throws `SessionRefusedError` or `AuthUnavailableError` */
  ensureOpen(session: SessionOfToken): Promise<void>;
}

/** faclab-core refused the token's session; `code` is its answer (SESSION_ENDED, INVALID_TOKEN) */
export class SessionRefusedError extends Error {
  constructor(readonly code: string) {
    super(`session refused: ${code}`);
  }
}

export interface SessionStatus {
  status: number;
  // The code of the first error of a 401
  code?: string;
}

export type FetchSessionStatus = (
  url: string,
  token: string,
  timeoutMs: number,
) => Promise<SessionStatus>;

export interface CoreSessionCheckOptions {
  url: string;
  ttlMs: number;
  fetchStatus?: FetchSessionStatus;
  now?: () => number;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
// Past this many sessions in memory, the ones no longer trusted are dropped
const PRUNE_ABOVE = 10_000;
const ENDED = 'SESSION_ENDED';

async function fetchSessionStatus(
  url: string,
  token: string,
  timeoutMs: number,
): Promise<SessionStatus> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 401) return { status: response.status };
  const body = (await response.json().catch(() => null)) as {
    errors?: { code?: unknown }[];
  } | null;
  const code = body?.errors?.[0]?.code;
  return { status: 401, code: typeof code === 'string' ? code : undefined };
}

interface Entry {
  until: number;
  open: boolean;
}

export class CoreSessionCheck implements SessionCheck {
  private readonly sessions = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<Entry>>();
  private readonly fetchStatus: FetchSessionStatus;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly options: CoreSessionCheckOptions) {
    this.fetchStatus = options.fetchStatus ?? fetchSessionStatus;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async ensureOpen(session: SessionOfToken): Promise<void> {
    const key = `${session.tenantId}:${session.sessionId}`;
    const cached = this.sessions.get(key);
    const entry = cached && cached.until > this.now() ? cached : await this.ask(key, session);
    if (!entry.open) throw new SessionRefusedError(ENDED);
  }

  private ask(key: string, session: SessionOfToken): Promise<Entry> {
    // Concurrent requests of a session share one call
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.load(key, session).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async load(key: string, session: SessionOfToken): Promise<Entry> {
    let answer: SessionStatus;
    try {
      answer = await this.fetchStatus(this.options.url, session.token, this.timeoutMs);
    } catch (error) {
      logger.warn(
        { 'event.name': 'auth.session_check.failed', err: (error as Error).message },
        'faclab-core did not answer the session check',
      );
      throw new AuthUnavailableError("the session can't be checked; try again");
    }
    if (answer.status === 401 && answer.code && answer.code !== ENDED) {
      // About this token, not its session (faclab-core found it invalid): never kept
      throw new SessionRefusedError(answer.code);
    }
    if (answer.status !== 204 && answer.status !== 401) {
      logger.warn(
        { 'event.name': 'auth.session_check.failed', 'http.response.status_code': answer.status },
        'faclab-core answered the session check with an unexpected status',
      );
      throw new AuthUnavailableError("the session can't be checked; try again");
    }
    const open = answer.status === 204;
    const now = this.now();
    // A closed session never opens again: no later token of it exists
    const entry = { open, until: open ? now + this.options.ttlMs : session.expiresAt };
    if (this.sessions.size > PRUNE_ABOVE) this.prune(now);
    this.sessions.set(key, entry);
    return entry;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.sessions) {
      if (entry.until <= now) this.sessions.delete(key);
    }
  }
}
