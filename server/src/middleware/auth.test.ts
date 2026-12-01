import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { listenLocal } from '../../test-support/localServer';
import { signToken } from '../services/authService';
import { authMiddleware, requireAuth, requireAdmin, requireOwnership } from './auth';
import { getDb, closeDb } from '../database';
import { afterAll, beforeAll } from 'vitest';

// G-2: authMiddleware reads the account row on every request, so every token below belongs to a real account.
// The role in effect is the account's role (regular: u1, u2; admin: a1, admin-id).
const ACCOUNTS: Array<[string, 'regular' | 'admin']> = [['u1', 'regular'], ['u2', 'regular'], ['a1', 'admin'], ['admin-id', 'admin']];
function setAccount(id: string, role: string, status: string) {
  const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET role = excluded.role, status = excluded.status`).run(id, `mw_${id}`, role, status, now, now);
}
beforeAll(() => { for (const [id, role] of ACCOUNTS) setAccount(id, role, 'active'); });
afterAll(() => { for (const id of [...ACCOUNTS.map(([a]) => a), 'gone-user']) getDb().prepare('DELETE FROM users WHERE id = ?').run(id); closeDb(); });

function buildApp(
  middleware: Array<(req: Request, res: Response, next: NextFunction) => void>,
  handler?: (req: Request, res: Response) => void,
) {
  const app = express();
  app.use(express.json());
  for (const mw of middleware) {
    app.use(mw);
  }
  app.get(
    '/test',
    ...middleware,
    handler ?? ((req: Request, res: Response) => {
      res.json({ user: req.user ?? null });
    }),
  );
  return app;
}

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('should set req.user when a valid Bearer token is provided', async () => {
    const token = signToken({ userId: 'a1', role: 'admin' });
    const app = buildApp([authMiddleware]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ userId: 'a1', role: 'admin' });
  });

  it('should continue without req.user when no Authorization header', async () => {
    const app = buildApp([authMiddleware]);

    const res = await request(await listenLocal(app)).get('/test');

    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
  });

  it('should continue without req.user when Authorization is not Bearer', async () => {
    const app = buildApp([authMiddleware]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', 'Basic abc123');

    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
  });

  it('should continue without req.user when token is invalid', async () => {
    const app = buildApp([authMiddleware]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', 'Bearer invalid.token.here');

    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
  });
});

describe('requireAuth', () => {
  it('should return 401 when req.user is not set', async () => {
    const app = buildApp([requireAuth]);

    const res = await request(await listenLocal(app)).get('/test');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_INVALID');
  });

  it('should call next when req.user is set', async () => {
    const token = signToken({ userId: 'u1', role: 'regular' });
    const app = buildApp([authMiddleware, requireAuth]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ userId: 'u1', role: 'regular' });
  });
});

describe('requireAdmin', () => {
  it('should return 401 when req.user is not set', async () => {
    const app = buildApp([requireAdmin]);

    const res = await request(await listenLocal(app)).get('/test');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_INVALID');
  });

  it('should return 403 when user is not admin', async () => {
    const token = signToken({ userId: 'u1', role: 'regular' });
    const app = buildApp([authMiddleware, requireAdmin]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('should call next when user is admin', async () => {
    const token = signToken({ userId: 'a1', role: 'admin' });
    const app = buildApp([authMiddleware, requireAdmin]);

    const res = await request(await listenLocal(app))
      .get('/test')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ userId: 'a1', role: 'admin' });
  });
});

describe('requireOwnership', () => {
  const ownershipMiddleware = requireOwnership((req) => req.query.ownerId as string | undefined);

  it('should return 401 when req.user is not set', async () => {
    const app = express();
    app.get('/test', ownershipMiddleware, (_req: Request, res: Response) => {
      res.json({ ok: true });
    });

    const res = await request(await listenLocal(app)).get('/test?ownerId=u1');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_INVALID');
  });

  it('should return 403 when user is not owner and not admin', async () => {
    const token = signToken({ userId: 'u2', role: 'regular' });
    const app = express();
    app.use(authMiddleware);
    app.get('/test', ownershipMiddleware, (_req: Request, res: Response) => {
      res.json({ ok: true });
    });

    const res = await request(await listenLocal(app))
      .get('/test?ownerId=u1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('should allow access when user is the owner', async () => {
    const token = signToken({ userId: 'u1', role: 'regular' });
    const app = express();
    app.use(authMiddleware);
    app.get('/test', ownershipMiddleware, (_req: Request, res: Response) => {
      res.json({ ok: true });
    });

    const res = await request(await listenLocal(app))
      .get('/test?ownerId=u1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('should allow access when user is admin even if not owner', async () => {
    const token = signToken({ userId: 'admin-id', role: 'admin' });
    const app = express();
    app.use(authMiddleware);
    app.get('/test', ownershipMiddleware, (_req: Request, res: Response) => {
      res.json({ ok: true });
    });

    const res = await request(await listenLocal(app))
      .get('/test?ownerId=u1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

describe('authMiddleware: account state is checked on every request (G-2)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [id, role] of ACCOUNTS) setAccount(id, role, 'active');
  });
  const whoami = async (token: string) => (await request(await listenLocal(buildApp([authMiddleware]))).get('/test').set('Authorization', `Bearer ${token}`)).body.user;
  const protectedStatus = async (token: string) => (await request(await listenLocal(buildApp([authMiddleware, requireAuth]))).get('/test').set('Authorization', `Bearer ${token}`)).status;
  const adminStatus = async (token: string) => (await request(await listenLocal(buildApp([authMiddleware, requireAdmin]))).get('/test').set('Authorization', `Bearer ${token}`)).status;

  it.each(['disabled', 'pending'])('a token issued while active stops working once the account is %s', async (status) => {
    const token = signToken({ userId: 'u1', role: 'regular' });
    expect(await protectedStatus(token)).toBe(200);
    setAccount('u1', 'regular', status);
    expect(await whoami(token)).toBeNull();
    expect(await protectedStatus(token)).toBe(401);
    setAccount('u1', 'regular', 'active'); // re-enabled: the same token works again
    expect(await protectedStatus(token)).toBe(200);
  });

  it('a token of an account that no longer exists is treated as no token', async () => {
    const token = signToken({ userId: 'gone-user', role: 'admin' });
    expect(await whoami(token)).toBeNull();
    expect(await adminStatus(token)).toBe(401);
  });

  it('a disabled admin loses admin access with the old token', async () => {
    const token = signToken({ userId: 'a1', role: 'admin' });
    expect(await adminStatus(token)).toBe(200);
    setAccount('a1', 'admin', 'disabled');
    expect(await adminStatus(token)).toBe(401);
  });

  it('the role comes from the account: a demoted admin token is regular, a promoted regular token is admin', async () => {
    const adminToken = signToken({ userId: 'a1', role: 'admin' });
    setAccount('a1', 'regular', 'active');
    expect(await whoami(adminToken)).toEqual({ userId: 'a1', role: 'regular' });
    expect(await adminStatus(adminToken)).toBe(403);
    const regularToken = signToken({ userId: 'u2', role: 'regular' });
    setAccount('u2', 'admin', 'active');
    expect(await adminStatus(regularToken)).toBe(200);
  });

  it('a forged role claim does not raise privileges', async () => {
    const forged = signToken({ userId: 'u1', role: 'admin' });
    expect(await whoami(forged)).toEqual({ userId: 'u1', role: 'regular' });
    expect(await adminStatus(forged)).toBe(403);
  });
});
