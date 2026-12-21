/**
 * A chunk that failed to load is fixed by a reload - once.
 *
 * The claim under test: a ChunkLoadError reloads the page at most once per
 * minute, and a real error never reloads at all.
 *
 * Why the cooldown matters: during a rolling deploy the browser holds HTML
 * from one build and fetches chunks from another. A reload gets the current
 * build - but if the reload does not help, a second one must not follow
 * automatically. A page that reloads itself forever is worse than a page that
 * says it broke: one is a spinner, the other is an explanation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isChunkLoadError, reloadForChunkError } from '../src/lib/chunk-recovery';

function fakeWindow() {
  const store = new Map<string, string>();
  const reload = vi.fn();
  const win = {
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
    location: { reload },
  };
  vi.stubGlobal('window', win);
  return { reload, store };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('recognising a failed chunk load', () => {
  it('knows the shapes a missing chunk arrives in', () => {
    expect(isChunkLoadError(new Error('Loading chunk 7177 failed.'))).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('x'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /_next/...'))).toBe(
      true,
    );
    expect(isChunkLoadError('Importing a module script failed.')).toBe(true);
  });

  it('does not call an ordinary failure a chunk problem', () => {
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(new Error('session expired'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe('reloading for it', () => {
  it('reloads once for a chunk failure', () => {
    const { reload } = fakeWindow();
    expect(reloadForChunkError(new Error('Loading chunk 7177 failed.'))).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload twice in a row', () => {
    const { reload } = fakeWindow();
    reloadForChunkError(new Error('Loading chunk 7177 failed.'));
    // The reload did not fix it (the deploy is still rolling): the second
    // failure must be SHOWN to the reader, not answered with another reload.
    expect(reloadForChunkError(new Error('Loading chunk 7177 failed.'))).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is willing again after the cooldown', () => {
    const { reload, store } = fakeWindow();
    reloadForChunkError(new Error('Loading chunk 7177 failed.'));
    // Move the memory of the last reload back past the cooldown.
    store.set('hrms.chunk-reload-at', String(Date.now() - 61_000));
    expect(reloadForChunkError(new Error('Loading chunk 7177 failed.'))).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('never reloads for a real error', () => {
    const { reload } = fakeWindow();
    expect(reloadForChunkError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does nothing when there is no window', () => {
    vi.stubGlobal('window', undefined);
    expect(reloadForChunkError(new Error('Loading chunk 7177 failed.'))).toBe(false);
  });

  it('refuses to reload without a memory of the last one', () => {
    // No sessionStorage (private mode): no reload, because the cooldown could
    // not be enforced and a reload loop would be the result.
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
      location: { reload: vi.fn() },
    });
    expect(reloadForChunkError(new Error('Loading chunk 7177 failed.'))).toBe(false);
  });
});
