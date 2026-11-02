// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCountUp } from './use-count-up';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let seen: number[];

function Probe({ to }: { to: number }) {
  seen.push(useCountUp(to));
  return null;
}

const render = (to: number) => act(() => root.render(<Probe to={to} />));
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const latest = () => seen[seen.length - 1];

function mockReducedMotion(matches: boolean) {
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  seen = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useCountUp', () => {
  it('rolls from 0 and lands exactly on the target', () => {
    mockReducedMotion(false);
    render(240);
    expect(seen[0]).toBe(0);

    advance(300);
    expect(latest()).toBeGreaterThan(0);
    expect(latest()).toBeLessThan(240);

    advance(2000);
    expect(latest()).toBe(240);
  });

  it('jumps straight to the target under reduced motion', () => {
    mockReducedMotion(true);
    render(240);
    expect(latest()).toBe(240);
    // No intermediate frame was ever shown.
    expect(seen.filter((n) => n > 0 && n < 240)).toEqual([]);
  });

  it('continues from the shown value when the target changes', () => {
    mockReducedMotion(false);
    render(100);
    advance(2000);
    expect(latest()).toBe(100);

    const before = seen.length;
    render(120);
    advance(2000);
    // The refresh rolls 100 -> 120; it never drops back toward 0.
    expect(Math.min(...seen.slice(before))).toBeGreaterThanOrEqual(100);
    expect(latest()).toBe(120);
  });
});
