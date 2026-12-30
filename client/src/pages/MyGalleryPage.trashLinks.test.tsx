// Trash zone with dedup relations (trash-zone 需求 2): what each card says, the comparison view,
// direct / final switch for chains, restore from the comparison view.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { GalleryData, TrashedItem } from './GalleryPage';

vi.mock('../contexts/AuthContext', async () => ({
  AuthContext: (await import('react')).createContext(null),
  authFetch: vi.fn(),
  useAuth: () => ({ token: 't', user: { userId: 'user-1', username: 'owner', role: 'regular' as const }, isLoggedIn: true }),
}));
import MyGalleryPage from './MyGalleryPage';
import { authFetch } from '../contexts/AuthContext';
const mocked = vi.mocked(authFetch);
const json = (b: unknown, status = 200) => ({ ok: status < 300, status, json: async () => b, blob: async () => new Blob(['x']) }) as unknown as Response;
const keeper = (id: string, extra: object = {}) => ({ id, originalFilename: `${id}.jpg`, status: 'active', trashedReason: null, thumbnailUrl: `/api/media/${id}/thumbnail`, originalUrl: `/api/media/${id}/original`, fileStatus: 'ok', ...extra });
const item = (id: string, reason: string, link: object, extra: object = {}): TrashedItem => ({
  id, tripId: 'trip-1', mediaType: 'image', mimeType: 'image/jpeg', originalFilename: `${id}.jpg`, fileSize: 1, thumbnailUrl: `/api/media/${id}/thumbnail`, originalUrl: `/api/media/${id}/original`,
  trashedReason: reason, trashedReasons: reason.split(','), fileStatus: 'ok',
  link: { reason, stage: 'scene_dedup', runId: 'r', createdAt: 'x', direct: null, final: null, chain: [], state: 'ok', ...link } as any, ...extra,
});
let trash: TrashedItem[];
const calls: string[] = [];
beforeEach(() => {
  vi.clearAllMocks(); calls.length = 0;
  (URL as any).createObjectURL = vi.fn(() => 'blob:x'); (URL as any).revokeObjectURL = vi.fn();
  const gallery = { trip: { id: 'trip-1', title: 't', userId: 'user-1', visibility: 'public', createdAt: 'x', updatedAt: 'x' }, images: [], videos: [], originalVideos: [], compiledVideos: [] } as unknown as GalleryData;
  trash = [
    item('A', 'scene_redundant', { state: 'ok', direct: keeper('B'), final: keeper('B'), chain: ['B'] }),
    item('C', 'scene_redundant', { state: 'ok', direct: keeper('D', { status: 'trashed', trashedReason: 'scene_redundant' }), final: keeper('E'), chain: ['D', 'E'] }),
    item('H', 'duplicate', { state: 'none', stage: null }),
    item('U', 'scene_redundant', { state: 'unknown' }),
    item('M', 'duplicate', { state: 'keeper_manually_removed', direct: keeper('K', { status: 'trashed', trashedReason: 'manual' }), stopAt: keeper('K', { status: 'trashed', trashedReason: 'manual' }) }),
    item('N', 'scene_redundant', { state: 'keeper_manually_removed', direct: keeper('B2', { status: 'trashed', trashedReason: 'scene_redundant' }), stopAt: keeper('C2', { status: 'trashed', trashedReason: 'manual' }), chain: ['B2', 'C2'] }),
    item('Z', 'scene_redundant', { state: 'ok', direct: keeper('Y'), final: keeper('Y', { fileStatus: 'unavailable' }), chain: ['Y'] }),
    item('X', 'duplicate', { state: 'keeper_deleted', direct: null }),
    item('F', 'duplicate', { state: 'ok', direct: keeper('G', { fileStatus: 'missing' }), final: keeper('G', { fileStatus: 'missing' }), chain: ['G'] }),
    item('Q', 'blur', { state: 'not_applicable', stage: null }),
  ];
  mocked.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url === '/api/my/trips/trip-1/gallery') return Promise.resolve(json(gallery));
    if (url === '/api/trips/trip-1/trash' && method === 'GET') return Promise.resolve(json(trash));
    if (url.endsWith('/restore')) return Promise.resolve(json({ userKept: true, fileStatus: 'ok' }));
    return Promise.resolve(json({}));
  });
});
const renderPage = () => render(<MemoryRouter initialEntries={['/my/trips/trip-1']}><Routes><Route path="/my/trips/:id" element={<MyGalleryPage />} /></Routes></MemoryRouter>);

describe('trash zone relations', () => {
  it('each case has its own plain text; unknown is never shown as a kept photo', async () => {
    renderPage();
    const text = async (id: string) => (await screen.findByTestId(`trash-link-${id}`)).textContent;
    expect(await text('A')).toBe('保留的是 B.jpg');
    expect(await text('C')).toBe('保留的是 E.jpg（当时对应 D.jpg，它后来也被移走）');
    expect(await text('H')).toBe('历史数据：当时没有记录保留的是哪一张');
    expect(await text('U')).toBe('这次处理没有说明保留的是哪一张，无法确定');
    expect(await text('M')).toBe('保留的 K.jpg 已被你移到待删除区，相册里没有它的替代照片');
    expect(await text('N')).toBe('保留的 C2.jpg 已被你移到待删除区（当时对应 B2.jpg），相册里没有它的替代照片'); // A→B→C, C removed by hand
    expect(await text('Z')).toBe('保留的 Y.jpg 暂时无法读取，请稍后再看');
    expect(await text('X')).toBe('当时保留的照片已被永久删除');
    expect(await text('F')).toBe('保留的 G.jpg 原文件已缺失，相册里没有可用的替代照片');
    expect(screen.queryByTestId('trash-link-Q')).toBeNull();
    expect(screen.queryByTestId('trash-keeper-U')).toBeNull();
    expect(screen.queryByTestId('trash-keeper-H')).toBeNull();
    expect(screen.getByTestId('trash-keeper-A')).toBeInTheDocument();
    expect(screen.getByTestId('trash-compare-A')).toHaveTextContent('对比');
    expect(screen.getByTestId('trash-compare-U')).toHaveTextContent('查看大图');
  });

  it('comparison view: two panes, shared zoom; a chain can switch between the final and the direct photo', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-compare-C'));
    const dlg = screen.getByTestId('trash-compare');
    expect(within(dlg).getByTestId('compare-pane-removed')).toHaveTextContent('C.jpg');
    expect(within(dlg).getByTestId('compare-pane-kept')).toHaveTextContent('E.jpg');
    fireEvent.click(within(dlg).getByLabelText('放大'));
    expect(within(dlg).getByTestId('compare-zoom')).toHaveTextContent('125%');
    const imgs = dlg.querySelectorAll('[data-testid^="compare-stage-"] > *');
    expect(new Set([...imgs].map((n) => (n as HTMLElement).style.transform)).size).toBe(1); // both panes, same transform
    fireEvent.click(within(dlg).getByTestId('compare-direct'));
    expect(within(dlg).getByTestId('compare-pane-kept')).toHaveTextContent('D.jpg');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('trash-compare')).toBeNull();
  });

  it('no partner: a single large view with the explanation; restore from the view protects and closes it', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-compare-U'));
    expect(screen.getByTestId('compare-no-partner')).toHaveTextContent('无法确定');
    expect(screen.queryByTestId('compare-pane-kept')).toBeNull();
    fireEvent.click(screen.getByTestId('compare-restore'));
    await waitFor(() => expect(calls).toContain('PUT /api/media/U/restore'));
    await waitFor(() => expect(screen.queryByTestId('trash-compare')).toBeNull());
    expect(await screen.findByTestId('keep-notice')).toHaveTextContent('已恢复，并标记为「我比较重视」');
  });

  it('a kept photo whose file is missing is marked in the comparison view', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-compare-F'));
    expect(screen.getByTestId('compare-file-kept')).toHaveTextContent('文件已缺失');
  });

  it('a partner that is no longer in the album is never labelled "保留"', async () => {
    renderPage();
    expect(await screen.findByTestId('trash-keeper-A')).toHaveTextContent('保留');
    expect(screen.getByTestId('trash-keeper-M')).toHaveTextContent('当时对应（已不在相册）');
    fireEvent.click(screen.getByTestId('trash-compare-M'));
    expect(within(screen.getByTestId('trash-compare')).getByTestId('compare-pane-kept')).toHaveTextContent('当时对应（已不在相册）');
  });

  it('opening the comparison reloads the list; if the photo left the trash meanwhile the view says so and restore is disabled', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('trash-compare-A'));
    const gets = () => calls.filter((c) => c === 'GET /api/trips/trip-1/trash').length;
    await waitFor(() => expect(gets()).toBeGreaterThanOrEqual(2)); // initial load + reload on open
    fireEvent.click(screen.getByTestId('compare-close'));
    trash = trash.filter((t) => t.id !== 'U'); // restored on another device; this page still shows it
    fireEvent.click(screen.getByTestId('trash-compare-U'));
    await waitFor(() => expect(screen.getByTestId('compare-gone')).toBeInTheDocument());
    expect(screen.getByTestId('compare-restore')).toBeDisabled();
  });
});
