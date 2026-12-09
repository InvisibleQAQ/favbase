import { streamText, stepCountIs } from 'ai';
import type { LanguageModel, ModelMessage } from 'ai';
import type { FavbaseDb } from '@/lib/database';
import { chatTools, type ChatToolContext } from './tools';
import { CHAT_SYSTEM_PROMPT, FINAL_STEP_NOTICE, buildContextSuffix } from './prompts';

/**
 * ReAct step cap. `streamText`/`generateText` default to `stepCountIs(1)` (single
 * step — the #1 v6 trap): without an explicit `stopWhen` the loop stops after the
 * first tool call and never reads the observation. 8 leaves fault tolerance for a
 * short-chain conversational agent (see research/react-course-principles.md §1).
 */
export const MAX_STEPS = 8;

/**
 * Whether the last step may carry a hard `toolChoice: 'none'`. Allow-listed to
 * the native OpenAI and Google adapters, which send a real `none` and keep the
 * tool definitions:
 * - `@ai-sdk/anthropic` implements `none` by dropping `tools` entirely, and the
 *   Messages API is understood to reject a request that carries `tool_use` /
 *   `tool_result` blocks without `tools` (not reproduced against the live API,
 *   docs/44 §4).
 * - OpenAI-compatible backends (every preset on that SDK type, and `custom`)
 *   forward `none` as is, but not all of them accept it; a 400 on the last step
 *   would lose the whole turn.
 * `provider` is the adapter id (`openai.responses`, `google.generative-ai`, …).
 */
function supportsToolChoiceNone(model: LanguageModel): boolean {
  if (typeof model === 'string') return false;
  return model.provider.startsWith('openai.') || model.provider.startsWith('google.');
}

/**
 * Per-step overrides for the last step the cap allows. Without them a model
 * still searching at step `MAX_STEPS` ends the turn on a tool call, so the
 * user gets no answer. The notice goes to every provider; the hard
 * `toolChoice: 'none'` only where `supportsToolChoiceNone` allows it. A model
 * that ignores the notice still ends on a tool call, which the runtime reports
 * as `noAnswer`.
 */
export function finalStepOverrides(model: LanguageModel, system: string) {
  return {
    system: `${system}\n\n${FINAL_STEP_NOTICE}`,
    ...(supportsToolChoiceNone(model) ? { toolChoice: 'none' as const } : {}),
  };
}

/** Temperature for the chat agent — low for stable tool-selection reasoning. */
const TEMPERATURE = 0.3;

export interface CreateChatStreamParams {
  model: LanguageModel;
  /** Conversation so far (user + prior assistant/tool turns), model format. */
  messages: ModelMessage[];
  /** Read-only DB handle injected into every tool via `experimental_context`. */
  db: FavbaseDb;
  /** Current time, injected into the system prompt so relative-time is grounded. */
  now: Date;
  /** Abort the whole multi-step stream (composer "stop" button). */
  abortSignal?: AbortSignal;
}

/**
 * Build the agent stream: multi-step tool-calling (industrialized ReAct) driven
 * by the SDK. The model emits structured tool calls, the SDK executes them and
 * feeds results back until it produces a plain-text answer or hits `MAX_STEPS`.
 * The DB handle rides `experimental_context` (off the model wire); tools are
 * read-only. Returns the `StreamTextResult` for the hook to consume `fullStream`.
 */
export function createChatStream(params: CreateChatStreamParams) {
  const { model, messages, db, now, abortSignal } = params;
  const system = `${CHAT_SYSTEM_PROMPT}\n\n${buildContextSuffix({ now })}`;

  return streamText({
    model,
    system,
    messages,
    tools: chatTools,
    stopWhen: stepCountIs(MAX_STEPS),
    // `stepNumber` is 0-based: the last step the cap allows is MAX_STEPS - 1.
    prepareStep: ({ stepNumber }) =>
      stepNumber === MAX_STEPS - 1 ? finalStepOverrides(model, system) : undefined,
    temperature: TEMPERATURE,
    experimental_context: { db } satisfies ChatToolContext,
    abortSignal,
  });
}
