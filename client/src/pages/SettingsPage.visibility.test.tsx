// Settings page visibility toggle: lists the owner's own trips (public and unlisted) and saves a change with
// the login token. Regression for the plain-axios version (PUT 401, unlisted trips missing).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SettingsPage from './SettingsPage';

const trips = [
  { id: 't-pub', title: '公开的旅行', visibility: 'public', createdAt: '2026-01-01T00:00:00.000Z' },
  { id: 't-unl', title: '链接访问的旅行', visibility: 'unlisted', createdAt: '2026-01-02T00:00:00.000Z' },
];
function json(status: number, body: unknown) { return { ok: status < 400, status, json: async () => body } as Response; }

describe('SettingsPage visibility (own trips, authenticated)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    localStorage.setItem('auth_token', 'owner-token');
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/my/trips') return json(200, { trips });
      if (url === '/api/trips/t-pub/visibility' && init?.method === 'PUT') return json(200, { ...trips[0], visibility: 'unlisted' });
      return json(404, {});
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  const authHeader = (call: unknown[]) => new Headers((call[1] as RequestInit | undefined)?.headers).get('Authorization');

  it('lists public and unlisted own trips from /api/my/trips with the token', async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText('公开的旅行')).toBeDefined());
    expect(screen.getByText('链接访问的旅行')).toBeDefined();
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/my/trips')!;
    expect(authHeader(call)).toBe('Bearer owner-token');
  });

  it('toggling sends an authenticated PUT and keeps the new state', async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText('公开的旅行')).toBeDefined());
    const boxes = document.querySelectorAll('input[type=checkbox]');
    fireEvent.click(boxes[0]);
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0] === '/api/trips/t-pub/visibility')).toBe(true));
    const put = fetchMock.mock.calls.find((c) => c[0] === '/api/trips/t-pub/visibility')!;
    expect(authHeader(put)).toBe('Bearer owner-token');
    expect(JSON.parse((put[1] as RequestInit).body as string)).toEqual({ visibility: 'unlisted' });
    await waitFor(() => expect((document.querySelectorAll('input[type=checkbox]')[0] as HTMLInputElement).checked).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a refused PUT rolls back and shows the error', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/my/trips') return json(200, { trips });
      if (init?.method === 'PUT') return json(401, { error: { code: 'TOKEN_INVALID' } });
      return json(404, {});
    });
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText('公开的旅行')).toBeDefined());
    fireEvent.click(document.querySelectorAll('input[type=checkbox]')[0]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('可见性失败'));
    expect((document.querySelectorAll('input[type=checkbox]')[0] as HTMLInputElement).checked).toBe(true);
  });
});
