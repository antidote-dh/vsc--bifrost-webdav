export interface SentRequest {
  method: string;
  url: string;
  headers: Headers;
  body?: Uint8Array;
}

type Handler = (request: SentRequest, index: number) => Response | Promise<Response>;

/** Replaces the global `fetch` and records every request. */
export function mockFetch(handler: Handler): SentRequest[] {
  const sent: SentRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const request = {
      method: init.method ?? 'GET',
      url,
      headers: new Headers(init.headers),
      body: init.body as unknown as Uint8Array | undefined,
    };
    sent.push(request);
    const aborted = new Promise<never>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
    return Promise.race([handler(request, sent.length - 1), aborted]);
  }) as typeof fetch;
  return sent;
}

export const MODIFIED = 'Mon, 01 Jan 2024 00:00:00 GMT';

export function item(
  href: string,
  options: { dir?: boolean; size?: number; modified?: string } = {},
): string {
  return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>
    <D:getlastmodified>${options.modified ?? MODIFIED}</D:getlastmodified>
    <D:getcontentlength>${options.size ?? 5}</D:getcontentlength>
    <D:resourcetype>${options.dir ? '<D:collection/>' : ''}</D:resourcetype>
    </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

export function multistatus(...items: string[]): Response {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items.join('')}</D:multistatus>`,
    { status: 207 },
  );
}

export function reply(status: number, headers?: Record<string, string>): Response {
  return new Response(null, { status, headers });
}
