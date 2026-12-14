// AI usage for the highlight / tier-selection calls (2026-12): usage is passed on when the
// provider reports it; otherwise it is "unknown", never zero.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sdk = vi.hoisted(() => ({ usage: undefined as unknown }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: 'ok' } }], usage: sdk.usage })) } };
  },
}));
import { formatUsage } from './bedrockClient';
import { detectConfiguredProviders } from './llmPairReviewer';

describe('AI usage reporting', () => {
  const saved = { ...process.env };
  beforeEach(() => { process.env.DASHSCOPE_API_KEY = 'k'; process.env.LLM_DEDUP_PROVIDER = 'dashscope'; });
  afterEach(() => { process.env = { ...saved }; });

  it('formatUsage prints numbers or "unknown"', () => {
    expect(formatUsage({ inputTokens: 12, outputTokens: 3 })).toBe('inputTokens=12 outputTokens=3');
    expect(formatUsage(null)).toBe('inputTokens=unknown outputTokens=unknown');
    expect(formatUsage({ inputTokens: 0 })).toBe('inputTokens=0 outputTokens=unknown');
  });

  it('the DashScope provider client reports usage when the reply has it, and stays silent when not', async () => {
    const provider = detectConfiguredProviders().find((p) => p.type === 'dashscope')!;
    const seen: unknown[] = [];
    sdk.usage = { prompt_tokens: 100, completion_tokens: 20 };
    await provider.client.invokeModel({ images: [], prompt: 'p', onUsage: (u) => seen.push(u) });
    sdk.usage = undefined;
    await provider.client.invokeModel({ images: [], prompt: 'p', onUsage: (u) => seen.push(u) });
    expect(seen).toEqual([{ inputTokens: 100, outputTokens: 20 }]);
  });
});
