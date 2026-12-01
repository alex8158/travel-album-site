import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../services/authService';
import { getDb } from '../database';

declare global {
  namespace Express {
    interface Request {
      user?: { userId: string; role: 'admin' | 'regular' };
    }
  }
}

/**
 * Parse JWT from Authorization header and set req.user.
 * Does NOT reject if no token — public routes use this middleware.
 *
 * G-2: a valid signature is not enough. The account is read on every request: a token whose account no longer
 * exists or is not `active` (disabled, rejected, pending) is treated exactly like no token, and the role comes
 * from the account row, so disabling, demoting or promoting takes effect on the next request.
 */
export function authMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return next();
  }
  let payload: ReturnType<typeof verifyToken>;
  try {
    payload = verifyToken(authHeader.slice(7));
  } catch {
    return next(); // Invalid token, continue as unauthenticated
  }
  const account = getDb().prepare('SELECT role, status FROM users WHERE id = ?').get(payload.userId) as
    { role: string; status: string } | undefined;
  if (account && account.status === 'active') {
    req.user = { userId: payload.userId, role: account.role === 'admin' ? 'admin' : 'regular' };
  }
  next();
}

/** Require valid JWT — returns 401 if not authenticated. */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '请先登录' } });
    return;
  }
  next();
}

/** Require admin role — returns 401 if unauthenticated, 403 if not admin. */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '请先登录' } });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: '需要管理员权限' } });
    return;
  }
  next();
}

/**
 * Factory: returns middleware that checks if the current user is the resource
 * owner or an admin. Returns 401 if unauthenticated, 403 if neither.
 */
export function requireOwnership(
  getResourceUserId: (req: Request) => string | undefined
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (!req.user) {
      res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '请先登录' } });
      return;
    }
    const resourceUserId = getResourceUserId(req);
    if (req.user.role === 'admin' || req.user.userId === resourceUserId) {
      return next();
    }
    res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
  };
}
