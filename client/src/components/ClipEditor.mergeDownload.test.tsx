// G-28: after a merge, "下载合并视频" fetches that merge job's result, not the published compiled version.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const calls: string[] = [];
vi.mock('../contexts/AuthContext', () => ({
  authFetch: vi.fn(async (url: string) => {
    calls.push(url);
    const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b, blob: async () => new Blob(['m']) } as unknown as Response);
    if (url.endsWith('/segments')) return json({ mediaId: 'v1', segments: [
      { index: 0, startTime: 0, endTime: 5, duration: 5, sharpnessScore: 1, stabilityScore: 1, exposureScore: 1, overallScore: 90, label: 'good' }] });
    if (url.endsWith('/merge')) return json({ jobId: 'job-9' });
    if (url === '/api/process-jobs/job-9') return json({ id: 'job-9', status: 'completed', percent: 100 });
    if (url === '/api/process-jobs/job-9/result') return json({ success: true, mergedPath: 't/merged/v1_clipmerge_job-9.mp4' });
    return json({});
  }),
}));
import ClipEditor from './ClipEditor';

describe('ClipEditor merge download (G-28)', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('downloads /api/media/:id/merge/:jobId/download', async () => {
    render(<ClipEditor mediaId="v1" tripId="t" />);
    await waitFor(() => expect((screen.getByTestId('merge-btn') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('merge-btn'));
    await waitFor(() => expect(screen.getByTestId('merge-download')).toBeDefined(), { timeout: 5000 });
    fireEvent.click(screen.getByTestId('merge-download'));
    await waitFor(() => expect(calls).toContain('/api/media/v1/merge/job-9/download'));
    expect(calls).not.toContain('/api/media/v1/download-compiled');
  });
});
