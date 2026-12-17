/** A request as a fake fetch sees it. */
export interface FakeRequest {
  url: string;
  body: string;
  headers: Headers;
  signal: AbortSignal | null;
}

/** A fetch that hands each request to `answer` instead of the network. */
export function fakeFetch(answer: (request: FakeRequest) => Promise<Response>): typeof fetch {
  return (input, init) =>
    answer({
      url: input instanceof Request ? input.url : input.toString(),
      body: typeof init?.body === "string" ? init.body : "",
      headers: new Headers(init?.headers),
      signal: init?.signal ?? null,
    });
}

/** A request that gets no answer: like fetch, it rejects with the signal's reason once the caller gives up. */
export function unanswered(signal: AbortSignal | null, onAbort: () => void = () => undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      onAbort();
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    });
  });
}
