// G-5: login throttle policy (pure, clock injected).
import { describe, it, expect, beforeEach } from 'vitest';
import { loginRetryAfterSeconds, recordLoginFailure, recordLoginSuccess, resetLoginThrottle, LOGIN_LIMITS, LOGIN_WINDOW_MS } from './loginThrottle';

describe('loginThrottle (G-5)', () => {
  const t0 = 1_000_000;
  beforeEach(() => resetLoginThrottle());
  const fail = (client: string, user: string, n: number, now = t0) => { for (let i = 0; i < n; i++) recordLoginFailure(client, user, now); };

  it('client + username: blocked after 5 failures until the window ends, then free again', () => {
    fail('1.1.1.1', 'alice', LOGIN_LIMITS.clientUser - 1);
    expect(loginRetryAfterSeconds('1.1.1.1', 'alice', t0)).toBe(0);
    fail('1.1.1.1', 'alice', 1);
    expect(loginRetryAfterSeconds('1.1.1.1', 'alice', t0 + 1000)).toBe(LOGIN_WINDOW_MS / 1000 - 1);
    expect(loginRetryAfterSeconds('1.1.1.1', 'ALICE ', t0)).toBeGreaterThan(0); // same name, any case / spacing
    expect(loginRetryAfterSeconds('2.2.2.2', 'alice', t0)).toBe(0); // other clients unaffected
    expect(loginRetryAfterSeconds('1.1.1.1', 'bob', t0)).toBe(0);  // other usernames unaffected
    expect(loginRetryAfterSeconds('1.1.1.1', 'alice', t0 + LOGIN_WINDOW_MS)).toBe(0);
  });

  it('client: blocked after 20 failures across usernames', () => {
    for (let i = 0; i < LOGIN_LIMITS.client; i++) recordLoginFailure('3.3.3.3', `user${i}`, t0);
    expect(loginRetryAfterSeconds('3.3.3.3', 'fresh-name', t0)).toBeGreaterThan(0);
    expect(loginRetryAfterSeconds('4.4.4.4', 'fresh-name', t0)).toBe(0);
  });

  it('username: blocked for everyone after 50 failures from many clients', () => {
    for (let i = 0; i < LOGIN_LIMITS.user; i++) recordLoginFailure(`10.0.${i}.1`, 'admin', t0);
    expect(loginRetryAfterSeconds('9.9.9.9', 'admin', t0)).toBeGreaterThan(0);
    expect(loginRetryAfterSeconds('9.9.9.9', 'someone', t0)).toBe(0);
  });

  it('a successful login clears the client + username counter only', () => {
    fail('5.5.5.5', 'carol', LOGIN_LIMITS.clientUser - 1);
    recordLoginSuccess('5.5.5.5', 'carol');
    fail('5.5.5.5', 'carol', LOGIN_LIMITS.clientUser - 1);
    expect(loginRetryAfterSeconds('5.5.5.5', 'carol', t0)).toBe(0);
  });

  it('a non-string username does not throw', () => {
    expect(() => recordLoginFailure('6.6.6.6', undefined as unknown as string, t0)).not.toThrow();
    expect(loginRetryAfterSeconds('6.6.6.6', undefined as unknown as string, t0)).toBe(0);
  });
});
