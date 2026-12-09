import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/lib/i18n/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${Object.values(params).join('|')}` : key,
  }),
}));

import { ThemeProvider } from '../../theme/theme-provider';
import { resolveCitations } from '@/lib/chat/citations';

import { citationHref } from './chat-citation';
import { ChatMarkdown } from './chat-markdown';
import type { ChatSource } from './use-chat-agent';

function render(md: string, citations?: ReadonlyMap<number, ChatSource>): string {
  return renderToStaticMarkup(
    <ThemeProvider>
      <ChatMarkdown citations={citations}>{md}</ChatMarkdown>
    </ThemeProvider>,
  );
}

describe('ChatMarkdown', () => {
  it('renders bold emphasis as <strong>', () => {
    const html = render('This is **bold** text');
    expect(html).toContain('<strong>bold</strong>');
  });

  it('renders unordered lists as <ul>/<li>', () => {
    const html = render('- one\n- two');
    expect(html).toContain('<ul');
    expect(html).toMatch(/<li[^>]*>[^<]*one/);
    expect(html).toMatch(/<li[^>]*>[^<]*two/);
  });

  it('renders fenced code blocks inside a <pre>', () => {
    const html = render('```\nconst x = 1;\n```');
    expect(html).toContain('<pre');
    expect(html).toContain('const x = 1;');
  });

  it('renders inline code as <code>', () => {
    const html = render('call `foo()` please');
    expect(html).toContain('<code');
    expect(html).toContain('foo()');
  });

  it('opens links in a new tab with safe rel', () => {
    const html = render('[nasa](https://www.nasa.gov)');
    expect(html).toContain('href="https://www.nasa.gov"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('renders GFM tables (remark-gfm)', () => {
    const html = render('| a | b |\n| - | - |\n| 1 | 2 |');
    expect(html).toContain('<table');
    expect(html).toContain('<th');
    expect(html).toContain('<td');
  });

  it('does not render raw HTML (no rehype-raw, XSS-safe)', () => {
    const html = render('<script>alert(1)</script> and <img src=x onerror=alert(1)>');
    // Raw HTML is escaped to text, never emitted as live DOM.
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror');
    expect(html).toContain('&lt;script&gt;');
  });

  it.each([
    '```ts\nconst streaming = true;',
    '[streaming link](https://example.com',
  ])('tolerates incomplete streaming markdown: %s', (markdown) => {
    expect(() => render(markdown)).not.toThrow();
    expect(render(markdown)).toContain('streaming');
  });
  it('renders a resolved citation as a superscript linking to the source, never as a fragment', () => {
    const source = { itemId: 'i1', title: 'Saved post', url: 'https://example.com/p', platform: 'github' };
    const html = render(`Claim[1](${citationHref(1)}) and[2](${citationHref(2)})`, new Map([[1, source]]));
    expect(html).toContain('data-slot="chat-citation"');
    expect(html).toContain('href="https://example.com/p"');
    expect(html).toContain('>[1]</a></sup>');
    expect(html).not.toContain('#fb-cite-');
    // Citation 2 has no source: it renders nothing rather than a dead link.
    expect(html.match(/data-slot="chat-citation"/g)).toHaveLength(1);
  });
  it('keeps a citation that follows an exclamation mark a citation, not an image', () => {
    const source = { itemId: 'i1', title: 'Saved post', url: 'https://example.com/p', platform: 'github' };
    const { text, cited } = resolveCitations('Great! [cite:i1]', [source], (n) => `[${n}](${citationHref(n)})`);
    const html = render(text, new Map(cited.map((s, i) => [i + 1, s])));
    expect(html).not.toContain('<img');
    expect(html).toContain('Great!');
    expect(html).toContain('data-slot="chat-citation"');
  });
});
