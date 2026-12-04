import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { JwtPayload } from '../types';

/**
 * Get or generate JWT secret.
 * Priority: env var > persisted file (NOT committed to repo) > auto-generate and persist.
 * In production (NODE_ENV=production), JWT_SECRET env var is REQUIRED.
 */
function getJwtSecret(): string {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;

  // In production, require explicit secret — never fall back to file
  if (process.env.NODE_ENV === 'production') {
    console.error('[FATAL] JWT_SECRET environment variable is required in production.');
    process.exit(1);
  }

  // Development: use persisted file (auto-generated, never committed)
  const secretFile = path.join(__dirname, '..', '..', 'data', '.jwt-secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf-8').trim();
    if (existing) return existing;
  } catch { /* file doesn't exist yet */ }

  const generated = crypto.randomBytes(32).toString('base64');
  try {
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  } catch { /* non-fatal, will regenerate next restart */ }
  return generated;
}

const JWT_SECRET = getJwtSecret();
const JWT_EXPIRES_IN = '7d';
const BCRYPT_ROUNDS = 12;

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

export function verifyToken(token: string): JwtPayload {
  const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload & jwt.JwtPayload;
  return { userId: decoded.userId, role: decoded.role };
}

// ---------------------------------------------------------------------------
// Download tickets: a short-lived, single-resource credential for a plain browser download (an <a href>
// navigation sends no Authorization header). Signed with a key derived from JWT_SECRET, so a ticket is never
// accepted as a login token by verifyToken, and a login token is never accepted as a ticket.
// ---------------------------------------------------------------------------
const DOWNLOAD_TICKET_KEY = crypto.createHmac('sha256', JWT_SECRET).update('travel-album/download-ticket/v1').digest();
export const DOWNLOAD_TICKET_TTL_SECONDS = 120;

export interface DownloadTicket {
  userId: string;
  /** What the ticket opens, e.g. `merge:<mediaId>:<jobId>`. */
  resource: string;
}

export function signDownloadTicket(ticket: DownloadTicket): string {
  return jwt.sign({ uid: ticket.userId, res: ticket.resource, typ: 'download' }, DOWNLOAD_TICKET_KEY, {
    expiresIn: DOWNLOAD_TICKET_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

/** The ticket's user id when it is valid, unexpired and for exactly `resource`; otherwise null. */
export function verifyDownloadTicket(token: string, resource: string): string | null {
  try {
    const d = jwt.verify(token, DOWNLOAD_TICKET_KEY, { algorithms: ['HS256'] }) as { uid?: unknown; res?: unknown; typ?: unknown };
    return d.typ === 'download' && d.res === resource && typeof d.uid === 'string' ? d.uid : null;
  } catch {
    return null;
  }
}
