/**
 * Upstream calls from the analytics adapters give up after this long, so a hung YouTube, LinkedIn, Meta or Clarity
 * call can't hold a CRM request for minutes. Override with ANALYTICS_FETCH_TIMEOUT_MS.
 */
export const ANALYTICS_FETCH_TIMEOUT_MS = Number(process.env.ANALYTICS_FETCH_TIMEOUT_MS) || 15_000;

export function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ANALYTICS_FETCH_TIMEOUT_MS) });
}
