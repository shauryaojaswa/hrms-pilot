/**
 * Recovery from a failed chunk load.
 *
 * During a rolling deploy the load balancer carries two builds of the web app
 * for a minute or two. HTML from one build can ask for a JavaScript chunk that
 * only the other build has, the request 404s, and the page dies with
 * ChunkLoadError - "the application shell failed to render" - while the
 * person's session and data are perfectly fine. It looks exactly like the app
 * flapping, and it heals on a reload.
 *
 * So the reload happens by itself: a chunk-load failure reloads the page ONCE
 * and remembers when it last did. A reload that does not fix it must not
 * become a reload loop - that would be trading one flapping page for another.
 */

const KEY = 'hrms.chunk-reload-at';
const COOLDOWN_MS = 60_000;

/** Whether this failure is a chunk that could not be loaded, not a real bug. */
export function isChunkLoadError(error: unknown): boolean {
  const text =
    error instanceof Error ? `${error.name} ${error.message}` : typeof error === 'string' ? error : '';
  return /ChunkLoadError|Loading chunk \d+ failed|Failed to fetch dynamically imported module|Importing a module script failed/i.test(
    text,
  );
}

/**
 * Reload the page for a chunk-load failure, at most once a minute.
 *
 * Returns true when it is reloading, so a caller can skip rendering anything
 * - the document is about to be replaced anyway.
 */
export function reloadForChunkError(error: unknown): boolean {
  if (typeof window === 'undefined') return false;
  if (!isChunkLoadError(error)) return false;
  let last = 0;
  try {
    last = Number(window.sessionStorage.getItem(KEY) ?? 0);
    const now = Date.now();
    if (Number.isFinite(last) && now - last < COOLDOWN_MS) return false;
    window.sessionStorage.setItem(KEY, String(now));
  } catch {
    // No storage (private mode): no reload. Without a memory of the last one a
    // reload could loop forever, and a broken page is better than a spinning
    // one.
    return false;
  }
  window.location.reload();
  return true;
}
