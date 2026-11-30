import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AuthConfig, createAuthorize, verifyAccessToken } from '#/shared/infra/http/auth';
import { AuthUnavailableError } from '#/shared/infra/http/jwks';
import {
  CoreSessionCheck,
  FetchSessionStatus,
  SessionRefusedError,
  SessionStatus,
} from '#/shared/infra/http/session-check';
import { createHttpServer } from '#/shared/infra/http-server';

import { TENANT_A } from '../helpers';
import { accessToken, AUTH, integrationToken } from './tokens';

// A person's token is worth what its session in faclab-core is (S9.4): this service asks
// faclab-core's GET /api/auth/session and keeps the answer a few seconds

const URL = 'http://core/api/auth/session';
const SESSION = { token: 't', tenantId: TENANT_A, sessionId: 3, expiresAt: 60_000 };

function core(...answers: (SessionStatus | Error)[]) {
  const fetchStatus = vi.fn<FetchSessionStatus>(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return fetchStatus;
}

const OPEN = { status: 204 };
const ENDED = { status: 401, code: 'SESSION_ENDED' };

function check(fetchStatus: FetchSessionStatus, clock = { now: 0 }) {
  return new CoreSessionCheck({ url: URL, ttlMs: 5_000, fetchStatus, now: () => clock.now });
}

describe('CoreSessionCheck', () => {
  it('asks faclab-core once per session within the cache', async () => {
    const fetchStatus = core(OPEN);
    const clock = { now: 0 };
    const sessions = check(fetchStatus, clock);

    await sessions.ensureOpen(SESSION);
    clock.now = 4_999;
    await sessions.ensureOpen({ ...SESSION, token: 'another token of the session' });
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    expect(fetchStatus).toHaveBeenCalledWith(URL, 't', 5_000);

    clock.now = 5_000;
    await sessions.ensureOpen(SESSION);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });

  it('stops a session closed since the last answer once the cache expires', async () => {
    const clock = { now: 0 };
    const sessions = check(core(OPEN, ENDED), clock);
    await sessions.ensureOpen(SESSION);

    clock.now = 5_001;
    await expect(sessions.ensureOpen(SESSION)).rejects.toEqual(
      new SessionRefusedError('SESSION_ENDED'),
    );
  });

  it('keeps a closed session closed until the token expires, without asking again', async () => {
    const fetchStatus = core(ENDED);
    const clock = { now: 0 };
    const sessions = check(fetchStatus, clock);

    await expect(sessions.ensureOpen(SESSION)).rejects.toBeInstanceOf(SessionRefusedError);
    clock.now = 59_999;
    await expect(sessions.ensureOpen(SESSION)).rejects.toBeInstanceOf(SessionRefusedError);
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it('shares one call among concurrent requests of a session', async () => {
    const fetchStatus = core(OPEN);
    const sessions = check(fetchStatus);

    await Promise.all([sessions.ensureOpen(SESSION), sessions.ensureOpen(SESSION)]);

    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("passes on faclab-core's answer about the token without keeping it", async () => {
    const fetchStatus = core({ status: 401, code: 'INVALID_TOKEN' });
    const sessions = check(fetchStatus);

    await expect(sessions.ensureOpen(SESSION)).rejects.toEqual(
      new SessionRefusedError('INVALID_TOKEN'),
    );
    await expect(sessions.ensureOpen(SESSION)).rejects.toBeInstanceOf(SessionRefusedError);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['faclab-core is down', new Error('connect ECONNREFUSED')],
    ['faclab-core fails', { status: 503 }],
  ])('fails closed when %s, keeping nothing', async (_, answer) => {
    const fetchStatus = core(answer, OPEN);
    const sessions = check(fetchStatus);

    await expect(sessions.ensureOpen(SESSION)).rejects.toBeInstanceOf(AuthUnavailableError);
    await sessions.ensureOpen(SESSION);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });
});

describe('verifyAccessToken with the sessions', () => {
  const withSessions = (answer: SessionStatus): AuthConfig => ({
    ...AUTH,
    sessions: check(core(answer)),
  });

  it("lets a person's token through while its session is open", async () => {
    const claims = await verifyAccessToken(accessToken({ tid: TENANT_A }), withSessions(OPEN));

    expect(claims.tenantId).toBe(TENANT_A);
  });

  it("refuses a person's token once its session ended", async () => {
    await expect(
      verifyAccessToken(accessToken({ tid: TENANT_A }), withSessions(ENDED)),
    ).rejects.toMatchObject({ statusCode: 401, code: 'SESSION_ENDED' });
  });

  it("refuses a person's token without a session", async () => {
    await expect(
      verifyAccessToken(accessToken({ tid: TENANT_A, sid: undefined }), withSessions(OPEN)),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });
  });

  it("doesn't ask about an integration's token: it has no session", async () => {
    const fetchStatus = core(ENDED);
    const config = { ...AUTH, sessions: check(fetchStatus) };

    await verifyAccessToken(integrationToken(TENANT_A), config);

    expect(fetchStatus).not.toHaveBeenCalled();
  });
});

describe('responses of the API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createHttpServer({
      port: 0,
      host: '127.0.0.1',
      corsOrigins: ['http://localhost:5173'],
      serviceName: 'faclab-invoicing',
      serviceVersion: 'test',
    });
    const authorize = createAuthorize({ ...AUTH, sessions: check(core(OPEN)) });
    app.get('/api/invoices', { preHandler: authorize('sale:read') }, async (_, reply) =>
      reply.success([]),
    );
    app.get('/api/company-config/logo', async (_, reply) =>
      reply.header('cache-control', 'private, no-cache').send('png'),
    );
    await app.ready();
  });

  afterAll(() => app.close());

  it('are never cached, unless the route says otherwise', async () => {
    const invoices = await app.inject({
      url: '/api/invoices',
      headers: { authorization: `Bearer ${accessToken({ tid: TENANT_A })}` },
    });
    const logo = await app.inject({ url: '/api/company-config/logo' });
    const health = await app.inject({ url: '/health' });

    expect(invoices.statusCode).toBe(200);
    expect(invoices.headers['cache-control']).toBe('no-store');
    expect(logo.headers['cache-control']).toBe('private, no-cache');
    expect(health.headers['cache-control']).toBeUndefined();
  });

  it('answer 401 without a token', async () => {
    const response = await app.inject({ url: '/api/invoices' });

    expect(response.statusCode).toBe(401);
    expect(response.json().errors[0].code).toBe('AUTHENTICATION_REQUIRED');
    expect(response.headers['cache-control']).toBe('no-store');
  });
});
