// Per-request SDK retry control (2026-12): scene dedup passes maxRetries 0 so SDK retries
// do not stack with its own split retry; other callers keep the SDK default.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: vi.fn(async (...args: unknown[]) => { sdk.calls.push(args); return { choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }; }) } };
  },
}));
import { callVLM, _resetVLMClientCacheForTests } from '../vlmClient';

describe('callVLM maxRetries', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    sdk.calls = [];
    process.env.SMART_CURATION_VLM_PROVIDER = 'dashscope';
    process.env.DASHSCOPE_API_KEY = 'test-key';
    delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
    _resetVLMClientCacheForTests();
  });
  afterEach(() => { process.env = { ...saved }; _resetVLMClientCacheForTests(); });

  it('passes maxRetries to the SDK request when the caller sets it', async () => {
    await callVLM({ images: [{ base64: 'x' }], prompt: 'p', maxRetries: 0 });
    expect(sdk.calls[0][1]).toEqual({ maxRetries: 0 });
  });

  it('keeps the SDK default when the caller does not set it', async () => {
    const r = await callVLM({ images: [{ base64: 'x' }], prompt: 'p' });
    expect(sdk.calls[0][1]).toBeUndefined();
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
  });
});
