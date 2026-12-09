import { describe, it, expect, vi } from 'vitest';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import type { FavbaseDb } from '@/lib/database';

// `@ai-sdk/provider` is not a direct dependency; take its types off the mock.
type LanguageModelV3CallOptions = MockLanguageModelV3['doStreamCalls'][number];
type LanguageModelV3StreamPart =
  Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer P>
    ? P
    : never;

// The tools run for real; only what they reach for is stubbed, so the loop is
// network-free and every search comes back empty.
vi.mock('./retrieval', () => ({
  hybridRetrieve: vi.fn(async () => ({ hits: [], queryTerms: [], semanticSearch: false })),
}));
vi.mock('@/lib/tagging/tag-queries', () => ({ searchUsedTags: vi.fn() }));
vi.mock('@/lib/storage/settings', () => ({ settingsStorage: { getValue: async () => ({}) } }));
vi.mock('@/lib/embedding/config', () => ({ resolveEmbeddingConfig: () => ({ enabled: true }) }));
vi.mock('@/lib/storage/resolve', () => ({ resolveLlmConfig: () => ({ enabled: true }) }));

import { createChatStream, MAX_STEPS } from './agent';
import { FINAL_STEP_NOTICE } from './prompts';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/**
 * A model that keeps searching for as long as it is allowed to call tools,
 * and answers only when a step forbids them (`toolChoice: 'none'`).
 */
function searchHungryModel(provider: string) {
  let call = 0;
  return new MockLanguageModelV3({
    provider,
    doStream: async (options: LanguageModelV3CallOptions) => {
      call += 1;
      const answer = options.toolChoice?.type === 'none';
      const parts: LanguageModelV3StreamPart[] = answer
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'final answer' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
          ]
        : [
            {
              type: 'tool-call',
              toolCallId: `call-${call}`,
              toolName: 'searchKnowledgeBase',
              input: JSON.stringify({ query: `try ${call}` }),
            },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
          ];
      return { stream: simulateReadableStream({ chunks: parts }) };
    },
  });
}

function systemOf(options: LanguageModelV3CallOptions): string {
  return options.prompt
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
}

async function run(model: MockLanguageModelV3) {
  const result = createChatStream({
    model,
    messages: [{ role: 'user', content: 'question' }],
    db: {} as FavbaseDb,
    now: new Date('2026-12-09T00:00:00Z'),
  });
  return { text: await result.text, calls: model.doStreamCalls };
}

describe('createChatStream step cap', () => {
  it('forbids tools on the last step, so a model still searching at the cap answers', async () => {
    const { text, calls } = await run(searchHungryModel('openai.chat'));

    expect(calls).toHaveLength(MAX_STEPS);
    expect(text).toBe('final answer');
    const last = calls[MAX_STEPS - 1];
    expect(last.toolChoice).toEqual({ type: 'none' });
    expect(systemOf(last)).toContain(FINAL_STEP_NOTICE);
    for (const earlier of calls.slice(0, -1)) {
      expect(earlier.toolChoice?.type).not.toBe('none');
      expect(systemOf(earlier)).not.toContain(FINAL_STEP_NOTICE);
    }
  });

  // Anthropic's adapter drops the tools on `none`; OpenAI-compatible backends
  // do not all accept it. Both only get the notice.
  it.each(['anthropic.messages', 'deepseek.chat', 'custom.chat'])(
    'only tells %s to answer, keeping its tools',
    async (provider) => {
      const { calls } = await run(searchHungryModel(provider));

      expect(calls).toHaveLength(MAX_STEPS);
      const last = calls[MAX_STEPS - 1];
      expect(last.toolChoice?.type).not.toBe('none');
      expect(last.tools?.length).toBeGreaterThan(0);
      expect(systemOf(last)).toContain(FINAL_STEP_NOTICE);
    },
  );

  it('forbids tools on the last step for Google too', async () => {
    const { calls } = await run(searchHungryModel('google.generative-ai'));
    expect(calls[MAX_STEPS - 1].toolChoice).toEqual({ type: 'none' });
  });
});
