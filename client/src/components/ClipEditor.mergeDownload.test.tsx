// G-28: after a merge, "下载合并视频" downloads that merge job's result (not the published compiled version) as a
// plain browser download through a short-lived link, and "设为展示版本" publishes it only on an explicit click.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
const calls: Array<{ url: string; method: string }> = [];
const state = vi.hoisted(() => ({ publishStatus: 200 }));
vi.mock('../contexts/AuthContext', () => ({
  authFetch: vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    const json = (b: unknown, status = 200) => ({ ok: status < 300, status, json: async () => b } as unknown as Response);
    if (url.endsWith('/segments')) return json({ mediaId: 'v1', segments: [
      { index: 0, startTime: 0, endTime: 5, duration: 5, sharpnessScore: 1, stabilityScore: 1, exposureScore: 1, overallScore: 90, label: 'good' }] });
    if (url.endsWith('/merge') || url.endsWith('/re-edit')) return json({ jobId: url.endsWith('/merge') ? 'job-9' : 'job-re' });
    if (url.startsWith('/api/process-jobs/') && !url.endsWith('/result')) return json({ id: 'j', status: 'completed', percent: 100 });
    if (url === '/api/process-jobs/job-9/result') return json({ success: true, mergedPath: 't/merged/v1_clipmerge_job-9.mp4' });
    if (url === '/api/process-jobs/job-re/result') return json({ success: true, mergedPath: 't/merged/v1_merged.mp4' });
    if (url.endsWith('/download-link')) return json({ url: '/api/media/v1/merge/job-9/download?ticket=abc', expiresInSeconds: 120 });
    if (url.endsWith('/publish')) return state.publishStatus === 200
      ? json({ mediaId: 'v1', jobId: 'job-9', published: true })
      : json({ error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中' } }, state.publishStatus);
    return json({});
  }),
}));
import ClipEditor from './ClipEditor';

async function mergeDone() {
  await waitFor(() => expect((screen.getByTestId('merge-btn') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByTestId('merge-btn'));
  await waitFor(() => expect(screen.getByTestId('merge-download')).toBeDefined(), { timeout: 5000 });
}

describe('ClipEditor merge result (G-28)', () => {
  let clicked: string[];
  beforeEach(() => {
    calls.length = 0; state.publishStatus = 200; clicked = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.getAttribute('href') ?? ''); });
  });
  afterEach(() => vi.restoreAllMocks());

  it('download: asks for a link for this merge job, then lets the browser download it (no blob in memory)', async () => {
    render(<ClipEditor mediaId="v1" tripId="t" />);
    await mergeDone();
    fireEvent.click(screen.getByTestId('merge-download'));
    await waitFor(() => expect(clicked).toEqual(['/api/media/v1/merge/job-9/download?ticket=abc']));
    expect(calls).toContainEqual({ url: '/api/media/v1/merge/job-9/download-link', method: 'POST' });
    expect(calls.map((c) => c.url)).not.toContain('/api/media/v1/download-compiled');
    expect(calls.map((c) => c.url)).not.toContain('/api/media/v1/merge/job-9/download');
  });

  it('设为展示版本: nothing is published until confirmed; after confirming it publishes this job and reports it', async () => {
    const onPublished = vi.fn();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<ClipEditor mediaId="v1" tripId="t" onPublished={onPublished} />);
    await mergeDone();
    expect(calls.some((c) => c.url.endsWith('/publish'))).toBe(false); // merging alone publishes nothing
    fireEvent.click(screen.getByTestId('merge-publish'));
    expect(calls.some((c) => c.url.endsWith('/publish'))).toBe(false); // cancelled in the confirm dialog
    fireEvent.click(screen.getByTestId('merge-publish'));
    await waitFor(() => expect(screen.getByTestId('merge-published')).toBeDefined());
    expect(calls).toContainEqual({ url: '/api/media/v1/merge/job-9/publish', method: 'POST' });
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('merge-publish') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('merge-publish').textContent).toBe('已设为展示版本');
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('设为展示版本 refused by the server: shows the reason and does not report success', async () => {
    state.publishStatus = 409;
    const onPublished = vi.fn();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ClipEditor mediaId="v1" tripId="t" onPublished={onPublished} />);
    await mergeDone();
    fireEvent.click(screen.getByTestId('merge-publish'));
    await waitFor(() => expect(screen.getByTestId('merge-publish-error').textContent).toBe('该旅行正在处理中'));
    expect(onPublished).not.toHaveBeenCalled();
    expect(screen.queryByTestId('merge-published')).toBeNull();
  });

  it('a finished re-edit shows its own message and no merge download / publish buttons', async () => {
    render(<ClipEditor mediaId="v1" tripId="t" />);
    await waitFor(() => expect((screen.getByTestId('re-edit-btn') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('re-edit-btn'));
    await waitFor(() => expect(screen.getByTestId('re-edit-result')).toBeDefined(), { timeout: 5000 });
    expect(screen.queryByTestId('merge-download')).toBeNull();
    expect(screen.queryByTestId('merge-publish')).toBeNull();
  });
});
