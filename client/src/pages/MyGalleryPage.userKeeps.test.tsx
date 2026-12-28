// Restore protection ("我比较重视", trash-zone 需求 1) in the owner gallery: the mark on protected
// photos, cancel through the mark (with confirmation), the restore notice, and the extra warning
// before a protected photo is deleted by hand.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { GalleryData } from './GalleryPage';

vi.mock('../contexts/AuthContext', async () => ({
  AuthContext: (await import('react')).createContext(null),
  authFetch: vi.fn(),
  useAuth: () => ({ token: 't', user: { userId: 'user-1', username: 'owner', role: 'regular' as const }, isLoggedIn: true }),
}));
import MyGalleryPage from './MyGalleryPage';
import { authFetch } from '../contexts/AuthContext';
const mockedAuthFetch = vi.mocked(authFetch);

const image = (id: string, userKept: boolean) => ({
  item: { id, tripId: 'trip-1', mediaType: 'image', mimeType: 'image/jpeg', originalFilename: `${id}.jpg`, fileSize: 1, category: 'landscape' },
  isDefault: false, thumbnailUrl: `/api/media/${id}/thumbnail`, originalUrl: `/api/media/${id}/original`, userKept,
});
let gallery: GalleryData;
let trash: unknown[];
const calls: Array<{ url: string; method: string }> = [];
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body, blob: async () => new Blob(['x']) }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  (URL as any).createObjectURL = vi.fn(() => 'blob:x');
  (URL as any).revokeObjectURL = vi.fn();
  gallery = {
    trip: { id: 'trip-1', title: 't', userId: 'user-1', visibility: 'public', createdAt: 'x', updatedAt: 'x' },
    images: [image('kept-1', true), image('plain-1', false)] as any,
    videos: [], originalVideos: [], compiledVideos: [],
  } as GalleryData;
  trash = [{ id: 'gone-1', tripId: 'trip-1', originalFilename: 'gone-1.jpg', trashedReason: 'scene_redundant', thumbnailUrl: '/api/media/gone-1/thumbnail', mediaType: 'image' }];
  mockedAuthFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url === '/api/my/trips/trip-1/gallery') return Promise.resolve(json(gallery));
    if (url === '/api/trips/trip-1/trash' && method === 'GET') return Promise.resolve(json(trash));
    if (url === '/api/media/gone-1/restore') return Promise.resolve(json({ id: 'gone-1', userKept: true }));
    if (url === '/api/media/kept-1/keep') return Promise.resolve(json({ id: 'kept-1', userKept: false, wasKept: true }));
    if (url === '/api/trips/trip-1/media/trash') return Promise.resolve(json({ trashedCount: 1 }));
    if (url.startsWith('/api/media/')) return Promise.resolve(json({}));
    return Promise.resolve(json({ error: 'not found' }, 404));
  });
});
afterEach(() => vi.restoreAllMocks());

const renderPage = () => render(
  <MemoryRouter initialEntries={['/my/trips/trip-1']}>
    <Routes><Route path="/my/trips/:id" element={<MyGalleryPage />} /></Routes>
  </MemoryRouter>,
);

describe('MyGalleryPage restore protection', () => {
  it('shows the mark only on protected photos, with an accessible name', async () => {
    renderPage();
    const mark = await screen.findByTestId('user-kept-kept-1');
    expect(mark).toHaveTextContent('★ 重视');
    expect(mark).toHaveAccessibleName('我比较重视：kept-1.jpg，点击取消');
    expect(screen.queryByTestId('user-kept-plain-1')).toBeNull();
  });

  it('cancel asks first; "no" sends nothing, "yes" sends DELETE /api/media/:id/keep and shows the result', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderPage();
    fireEvent.click(await screen.findByTestId('user-kept-kept-1'));
    expect(confirm.mock.calls[0][0]).toContain('可能再次被自动移到待删除区');
    expect(calls.some((c) => c.url.endsWith('/keep'))).toBe(false);
    gallery = { ...gallery, images: [image('kept-1', false), image('plain-1', false)] as any };
    fireEvent.click(screen.getByTestId('user-kept-kept-1'));
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/media/kept-1/keep', method: 'DELETE' }));
    expect(await screen.findByTestId('keep-notice')).toHaveTextContent('已取消「我比较重视」，照片仍在相册中。');
    await waitFor(() => expect(screen.queryByTestId('user-kept-kept-1')).toBeNull());
  });

  it('restore from the trash zone shows that the photo is now protected', async () => {
    renderPage();
    const btn = await screen.findByTestId('trash-restore-gone-1');
    expect(btn).toHaveTextContent('恢复（并标记为重视）');
    fireEvent.click(btn);
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/media/gone-1/restore', method: 'PUT' }));
    expect(await screen.findByTestId('keep-notice')).toHaveTextContent('已恢复，并标记为「我比较重视」');
  });

  it('a failed restore says so instead of staying silent', async () => {
    mockedAuthFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/my/trips/trip-1/gallery') return Promise.resolve(json(gallery));
      if (url === '/api/trips/trip-1/trash' && (init?.method ?? 'GET') === 'GET') return Promise.resolve(json(trash));
      if (url === '/api/media/gone-1/restore') return Promise.resolve(json({ error: { code: 'INVALID_STATUS' } }, 400));
      return Promise.resolve(json({}));
    });
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-restore-gone-1'));
    const notice = await screen.findByTestId('keep-notice');
    expect(notice).toHaveTextContent('恢复失败，请重试。');
    expect(notice).toHaveAttribute('role', 'alert');
  });

  it('deleting a protected photo by hand warns that the protection ends; a plain photo keeps the old question', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage();
    fireEvent.click(await screen.findByTestId('delete-btn-kept-1'));
    fireEvent.click(screen.getByTestId('delete-btn-plain-1'));
    expect(confirm.mock.calls.map((c) => c[0])).toEqual([
      '这张照片曾被你恢复过（我比较重视），删除后将不再受保护。确定要删除吗？',
      '确定要删除这张图片吗？',
    ]);
    expect(calls.some((c) => c.url === '/api/trips/trip-1/media/trash')).toBe(false);
  });

  it('a protected photo whose file is missing or unreadable is marked, not shown as a normal photo', async () => {
    gallery = { ...gallery, images: [{ ...image('kept-1', true), fileStatus: 'missing' }, { ...image('plain-1', true), fileStatus: 'unavailable' }] as any };
    renderPage();
    expect(await screen.findByTestId('file-status-kept-1')).toHaveTextContent('原文件缺失（已保护，未删除）');
    expect(screen.getByTestId('file-status-plain-1')).toHaveTextContent('文件暂时无法读取');
  });

  it('restore of a photo whose file is missing warns instead of reporting a normal success', async () => {
    mockedAuthFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/my/trips/trip-1/gallery') return Promise.resolve(json(gallery));
      if (url === '/api/trips/trip-1/trash' && (init?.method ?? 'GET') === 'GET') return Promise.resolve(json(trash));
      if (url === '/api/media/gone-1/restore') return Promise.resolve(json({ id: 'gone-1', userKept: true, fileStatus: 'missing' }));
      return Promise.resolve(json({}));
    });
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-restore-gone-1'));
    const notice = await screen.findByTestId('keep-notice');
    expect(notice).toHaveTextContent('原文件已缺失，无法正常显示');
    expect(notice).toHaveAttribute('role', 'alert');
  });
});
