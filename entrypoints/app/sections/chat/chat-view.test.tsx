// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/storage', () => ({
  localeStorage: {
    getValue: () => Promise.resolve('en' as const),
    setValue: () => Promise.resolve(),
    watch: () => () => undefined,
  },
}));

vi.mock('@/lib/i18n/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/i18n', () => ({
  formatDateTime: () => 'formatted date',
  formatRelativeTime: () => 'relative time',
}));

const mediaState = vi.hoisted(() => ({ isLgUp: true }));

vi.mock('@mui/material/useMediaQuery', () => ({ default: () => mediaState.isLgUp }));

vi.mock('./use-chat-agent', () => ({
  useChatAgent: vi.fn(),
}));

vi.mock('./source-card', () => ({ SourceCards: () => null }));
vi.mock('./chat-markdown', () => ({
  ChatMarkdown: ({ children }: { children: string }) => <span data-markdown>{children}</span>,
}));

import { MemoryRouter } from 'react-router-dom';

import { ThemeProvider } from '../../theme/theme-provider';
import { settingsPath } from '../settings/settings-nav';
import { ChatWorkspace } from './chat-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = {
  messages: [
    { id: 'question-1', role: 'user' as const, content: 'Stored question' },
    { id: 'answer-1', role: 'assistant' as const, content: 'Stored answer' },
  ],
  streamingText: '',
  streamingSources: [],
  toolActivity: null,
  status: 'idle' as const,
  errorKind: null,
  isStreaming: false,
  configured: true,
  modelName: 'test-model',
  loading: false,
  send: vi.fn(),
  stop: vi.fn(),
  conversations: [
    {
      id: 'conversation-1',
      title: 'Stored conversation',
      createdAt: 1,
      updatedAt: 2,
    },
  ],
  historyError: false,
  activeConversationId: 'conversation-1',
  newConversation: vi.fn(),
  switchConversation: vi.fn(),
  deleteConversation: vi.fn(),
};

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressEnter(
  textarea: HTMLTextAreaElement,
  options: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean } = {},
) {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    shiftKey: options.shiftKey,
    ctrlKey: options.ctrlKey,
    metaKey: options.metaKey,
  });
  if (options.isComposing) Object.defineProperty(event, 'isComposing', { value: true });
  textarea.dispatchEvent(event);
}

describe('ChatWorkspace', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mediaState.isLgUp = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('separates the conversation navigation, message log, and composer', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const conversationNav = container.querySelector(
      'nav[aria-label="chat.conversationHistory"]',
    );
    const messageLog = container.querySelector('[role="log"][aria-label="chat.messageHistory"]');
    const composer = container.querySelector('textarea[aria-label="chat.composerLabel"]');

    expect(conversationNav).not.toBeNull();
    expect(messageLog).not.toBeNull();
    expect(composer).not.toBeNull();
    expect(messageLog?.contains(composer)).toBe(false);
    // The three regions are also addressable by slot, which is how the shell
    // pieces are wired together after the Minimal split (docs/25 Step 9).
    expect(conversationNav?.getAttribute('data-slot')).toBe('chat-nav');
    expect(messageLog?.getAttribute('data-slot')).toBe('chat-messages');
    // Reached by selector, not `form.contains(...)`: happy-dom's `contains`
    // answers false for every descendant of a <form>.
    expect(
      container.querySelector('[data-slot="chat-input"] textarea[aria-label="chat.composerLabel"]'),
    ).toBe(composer);
    expect(messageLog?.querySelector('[aria-label="chat.userMessage"]')).not.toBeNull();
    expect(messageLog?.querySelector('[aria-label="chat.assistantMessage"]')).not.toBeNull();
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(container.querySelector('h1')?.textContent).toBe('chat.title');
    expect(messageLog?.querySelector('[data-role="user"]')).not.toBeNull();
    expect(messageLog?.querySelector('[data-role="assistant"]')).not.toBeNull();
    expect(messageLog?.querySelector('[data-role="assistant"] [data-markdown]')).not.toBeNull();
    expect(messageLog?.querySelector('[data-role="user"] [data-markdown]')).toBeNull();
  });

  it('shows tool activity as a distinct live status during streaming', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace
            agent={{
              ...agent,
              isStreaming: true,
              streamingText: '',
              toolActivity: { kind: 'search', phase: 'input-available' },
            }}
          />
        </ThemeProvider>,
      );
    });

    const activity = container.querySelector('[data-slot="tool-activity"]');
    expect(activity?.getAttribute('role')).toBe('status');
    expect(activity?.getAttribute('aria-live')).toBe('polite');
    expect(activity?.textContent).toContain('chat.toolSearching');
  });

  it('renders a distinct loading state before the workspace is interactive', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={{ ...agent, loading: true, messages: [] }} />
        </ThemeProvider>,
      );
    });

    expect(container.textContent).toContain('chat.loading');
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('restores focus only after mobile history releases the hidden app root', async () => {
    vi.useFakeTimers();
    mediaState.isLgUp = false;

    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const openButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.openHistory"]',
    );
    expect(openButton).not.toBeNull();

    await act(async () => {
      openButton?.focus();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(openButton);

    const ariaHiddenWhenTriggerRefocused: Array<string | null> = [];
    openButton?.addEventListener('focus', () => {
      ariaHiddenWhenTriggerRefocused.push(container.getAttribute('aria-hidden'));
    });

    await act(async () => {
      openButton?.click();
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(container.getAttribute('aria-hidden')).toBe('true');

    const closeButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.closeHistory"]',
    );
    expect(closeButton).not.toBeNull();

    await act(async () => {
      closeButton?.click();
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect({
      ariaHiddenWhenTriggerRefocused,
      ariaHiddenAfterClose: container.getAttribute('aria-hidden'),
    }).toEqual({
      ariaHiddenWhenTriggerRefocused: [null],
      ariaHiddenAfterClose: null,
    });
    expect(document.activeElement).toBe(openButton);
  });

  it('closes mobile history with Escape and restores the trigger', async () => {
    vi.useFakeTimers();
    mediaState.isLgUp = false;

    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const openButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.openHistory"]',
    );
    await act(async () => {
      openButton?.click();
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.body.querySelector('button[aria-label="chat.closeHistory"]')).not.toBeNull();

    await act(async () => {
      document.body
        .querySelector('.MuiDrawer-root')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(document.body.querySelector('button[aria-label="chat.closeHistory"]')).toBeNull();
    expect(document.activeElement).toBe(openButton);
  });

  it('marks the active Conversation without nesting its delete action', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const currentConversation = container.querySelector('[aria-current="true"]');
    const deleteButton = container.querySelector(
      'button[aria-label="chat.deleteConversation: Stored conversation"]',
    );

    expect(currentConversation?.textContent).toContain('Stored conversation');
    expect(deleteButton).not.toBeNull();
    expect(currentConversation?.contains(deleteButton)).toBe(false);

    act(() => deleteButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(agent.deleteConversation).toHaveBeenCalledWith('conversation-1');
    expect(agent.switchConversation).not.toHaveBeenCalled();
  });

  it('preserves the composer Enter, newline, and IME contract', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="chat.composerLabel"]',
    );
    expect(textarea).not.toBeNull();

    act(() => {
      setTextareaValue(textarea!, 'Send this');
      pressEnter(textarea!);
    });
    expect(agent.send).toHaveBeenCalledWith('Send this');

    vi.mocked(agent.send).mockClear();
    act(() => {
      setTextareaValue(textarea!, 'Keep editing');
      pressEnter(textarea!, { shiftKey: true });
    });
    expect(agent.send).not.toHaveBeenCalled();

    act(() => {
      setTextareaValue(textarea!, 'abcd');
      textarea!.selectionStart = textarea!.selectionEnd = 2;
      pressEnter(textarea!, { ctrlKey: true });
    });
    expect(agent.send).not.toHaveBeenCalled();
    expect(textarea?.value).toBe('ab\ncd');

    act(() => {
      setTextareaValue(textarea!, 'composing');
      pressEnter(textarea!, { isComposing: true });
    });
    expect(agent.send).not.toHaveBeenCalled();
  });

  it('collapses the desktop rail to icon width and back', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const rail = container.querySelector<HTMLElement>('[data-slot="chat-nav"]');
    expect(rail).not.toBeNull();
    expect(getComputedStyle(rail!).width).toBe('320px');

    const collapse = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.collapseNav"]',
    );
    act(() => collapse?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(getComputedStyle(rail!).width).toBe('96px');

    const expand = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.expandNav"]',
    );
    expect(expand).not.toBeNull();
    act(() => expand?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(getComputedStyle(rail!).width).toBe('320px');
  });

  it('scrolls the message log through a real overflow element', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    // Scrollbar draws its own bar but keeps the native scroll container, which
    // is what keyboard and screen-reader scrolling ride on.
    const scrollable = container.querySelector(
      '[data-slot="chat-messages"] .simplebar-content-wrapper',
    );
    expect(scrollable).not.toBeNull();
  });
  it('puts the route h1 above the chat card and names the open conversation in its header', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={agent} />
        </ThemeProvider>,
      );
    });

    const card = container.querySelector('section[aria-label="chat.title"]');
    const header = container.querySelector('[data-slot="chat-header"]');
    expect(card).not.toBeNull();
    expect(card?.querySelector('h1')).toBeNull();
    expect(header?.textContent).toContain('Stored conversation');
    expect(header?.textContent).toContain('test-model');
  });

  it('filters the conversation list by title and says when nothing matches', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace
            agent={{
              ...agent,
              conversations: [
                ...agent.conversations,
                { id: 'conversation-2', title: 'Pgvector tuning', createdAt: 3, updatedAt: 4 },
              ],
            }}
          />
        </ThemeProvider>,
      );
    });

    const rail = container.querySelector('[data-slot="chat-nav"]')!;
    const search = rail.querySelector<HTMLInputElement>('input[aria-label="chat.searchConversations"]');
    expect(search).not.toBeNull();
    expect(rail.querySelectorAll('li')).toHaveLength(2);

    const typeQuery = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(search, value);
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    };

    act(() => typeQuery('PGVECTOR'));
    expect(rail.querySelectorAll('li')).toHaveLength(1);
    expect(rail.querySelector('li')?.textContent).toContain('Pgvector tuning');

    act(() => typeQuery('nothing like this'));
    expect(rail.querySelectorAll('li')).toHaveLength(0);
    expect(rail.textContent).toContain('chat.noSearchResults');
  });

  it('sends a starter question from the empty conversation', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={{ ...agent, messages: [] }} />
        </ThemeProvider>,
      );
    });

    const suggestions = container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="chat-empty"] ul[aria-label="chat.suggestionsLabel"] button',
    );
    expect(suggestions.length).toBeGreaterThan(0);

    act(() => suggestions[0].dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(agent.send).toHaveBeenCalledWith(suggestions[0].textContent);
  });

  it('offers copy only on settled answers and a typing indicator while waiting', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace agent={{ ...agent, isStreaming: true, streamingText: '' }} />
        </ThemeProvider>,
      );
    });

    const log = container.querySelector('[data-slot="chat-messages"]')!;
    const answers = log.querySelectorAll('[data-role="assistant"]');
    expect(answers).toHaveLength(2);
    expect(answers[0].querySelector('button[aria-label="chat.copyAnswer"]')).not.toBeNull();
    expect(answers[1].querySelector('button[aria-label="chat.copyAnswer"]')).toBeNull();
    expect(answers[1].querySelector('[data-slot="typing-indicator"]')?.getAttribute('aria-label')).toBe(
      'chat.thinking',
    );
  });
  it('resolves citation markers against every source retrieved earlier in the conversation', () => {
    const source = { itemId: 'item-1', title: 'Saved post', url: 'https://x/1', platform: 'github' };
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace
            agent={{
              ...agent,
              messages: [
                { id: 'q1', role: 'user' as const, content: 'First' },
                { id: 'a1', role: 'assistant' as const, content: 'One [cite:item-1]', sources: [source] },
                { id: 'q2', role: 'user' as const, content: 'Tell me more' },
                // Answered from getItemContent alone: no search, no sources of its own.
                { id: 'a2', role: 'assistant' as const, content: 'More [cite:item-1] [cite:ghost]' },
              ],
            }}
          />
        </ThemeProvider>,
      );
    });

    const answers = container.querySelectorAll('[data-role="assistant"] [data-markdown]');
    expect(answers[0].textContent).toBe('One[1](#fb-cite-1)');
    expect(answers[1].textContent).toBe('More[1](#fb-cite-1)');
  });
  it('turns an unconfigured model into a call to action on the LLM settings leaf', () => {
    act(() => {
      root.render(
        <MemoryRouter>
          <ThemeProvider>
            <ChatWorkspace agent={{ ...agent, configured: false }} />
          </ThemeProvider>
        </MemoryRouter>,
      );
    });

    expect(container.textContent).toContain('chat.llmNotConfiguredTitle');
    const action = container.querySelector('a[href]');
    expect(action?.getAttribute('href')).toBe(settingsPath('ai/llm'));
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelectorAll('h1')).toHaveLength(1);
  });
  it('copies an answer with numbered citations and its references, not raw markers', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const source = { itemId: 'item-1', title: 'Saved post', url: 'https://x/1', platform: 'github' };
    act(() => {
      root.render(
        <ThemeProvider>
          <ChatWorkspace
            agent={{
              ...agent,
              messages: [
                { id: 'q1', role: 'user' as const, content: 'First' },
                { id: 'a1', role: 'assistant' as const, content: 'One [cite:item-1]', sources: [source] },
              ],
            }}
          />
        </ThemeProvider>,
      );
    });

    const copy = container.querySelector<HTMLButtonElement>('button[aria-label="chat.copyAnswer"]');
    await act(async () => {
      copy?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('One[1]\n\nchat.referencesTitle\n[1] Saved post https://x/1');
  });
});
