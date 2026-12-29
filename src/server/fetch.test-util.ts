import type { Mock } from "vitest";

/** The first request a stubbed `fetch` was given, its JSON body parsed. */
export function firstRequest(fetchMock: Mock) {
  const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
  return { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
}
