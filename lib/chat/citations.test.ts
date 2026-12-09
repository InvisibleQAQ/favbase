import { describe, expect, it } from 'vitest';

import { citationMarker, resolveCitations } from './citations';

const A = { itemId: '0b8e1c2a-1111-4aaa-8aaa-aaaaaaaaaaaa', title: 'A' };
const B = { itemId: '0b8e1c2a-2222-4bbb-8bbb-bbbbbbbbbbbb', title: 'B' };
const C = { itemId: '7f00d3e4-3333-4ccc-8ccc-cccccccccccc', title: 'C' };
const sources = [A, B, C];
const render = (n: number) => `<${n}>`;

describe('resolveCitations', () => {
  it('numbers sources by first citation and reuses the number on repeat', () => {
    const content = `x ${citationMarker(B.itemId)} y ${citationMarker(A.itemId)} z ${citationMarker(B.itemId)}`;
    const { text, cited } = resolveCitations(content, sources, render);
    expect(text).toBe('x<1> y<2> z<1>');
    expect(cited).toEqual([B, A]);
  });

  it('splits one marker holding several ids', () => {
    const { text, cited } = resolveCitations(`x [cite:${A.itemId}, ${C.itemId}]`, sources, render);
    expect(text).toBe('x<1><2>');
    expect(cited).toEqual([A, C]);
  });

  it('drops unknown and ambiguous ids instead of pointing nowhere', () => {
    const { text, cited } = resolveCitations(
      'x [cite:ffffffff-0000-4000-8000-000000000000] y [cite:0b8e1c2a] z [cite:abc]',
      sources,
      render,
    );
    expect(text).toBe('x y z');
    expect(cited).toEqual([]);
  });

  it('accepts a unique prefix of a truncated id, case-insensitively', () => {
    const { text, cited } = resolveCitations('x [cite:7F00D3E4-33]', sources, render);
    expect(text).toBe('x<1>');
    expect(cited).toEqual([C]);
  });

  it('leaves markers inside code alone', () => {
    const content = `a ${citationMarker(A.itemId)} \`[cite:${B.itemId}]\`\n\`\`\`\n[cite:${C.itemId}]\n\`\`\``;
    const { text, cited } = resolveCitations(content, sources, render);
    expect(text).toBe(`a<1> \`[cite:${B.itemId}]\`\n\`\`\`\n[cite:${C.itemId}]\n\`\`\``);
    expect(cited).toEqual([A]);
  });

  it('hides a marker that is still streaming in', () => {
    const { text } = resolveCitations('answer so far [cite:0b8e1c2a-11', sources, render);
    expect(text).toBe('answer so far ');
  });
});
