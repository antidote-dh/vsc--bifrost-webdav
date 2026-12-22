import { XMLParser } from 'fast-xml-parser';

/**
 * Minimal WebDAV client on top of the built-in `fetch`.
 *
 * It deliberately covers only what a file system provider needs, and it never
 * reports success unless the server confirmed the operation.
 */

export type DavErrorKind =
  | 'http' // the server answered with an error status
  | 'network' // no usable connection
  | 'timeout'
  | 'redirect' // a redirect that is not safe to follow
  | 'partial' // 207: only part of the operation succeeded
  | 'protocol'; // the answer is not valid WebDAV

export class DavError extends Error {
  constructor(
    readonly kind: DavErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'DavError';
  }
}

export interface DavEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  /** Milliseconds since the epoch, 0 when the server does not report it. */
  mtime: number;
}

export interface DavClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  /** Longest silence accepted while reading. Changes get five times as long. */
  timeoutMs: () => number;
}

interface RequestOptions {
  /** Address the resource as a collection, i.e. with a trailing slash. */
  collection?: boolean;
  headers?: Record<string, string>;
  body?: Uint8Array;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

interface DavReply {
  status: number;
  body: Uint8Array;
}

interface MultistatusItem {
  /** Decoded path segments of the href. */
  segments: string[];
  status?: number;
  /** Undefined when the server returned no usable properties. */
  props?: Record<string, unknown>;
}

const MAX_REDIRECTS = 5;
const MAX_XML_BYTES = 64 * 1024 * 1024;
const WRITE_TIMEOUT_FACTOR = 5;
/** Slowest upload that is still given time to finish. */
const MIN_UPLOAD_BYTES_PER_MS = 50;
const READ_METHODS = new Set(['GET', 'PROPFIND']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class DavClient {
  private readonly base: URL;
  private readonly authorization: string | undefined;

  constructor(private readonly options: DavClientOptions) {
    this.base = new URL(options.baseUrl);
    if (options.username || options.password) {
      this.authorization = basicAuthorization(options.username, options.password);
    }
  }

  async stat(path: string, timeoutMs?: number): Promise<DavEntry> {
    const reply = await this.request('PROPFIND', path, {
      headers: { Accept: 'text/plain,application/xml', Depth: '0' },
      maxResponseBytes: MAX_XML_BYTES,
      timeoutMs,
    });

    const [item] = parseMultistatus(reply.body);
    if (!item) {
      throw new DavError('protocol', 'The server returned no properties.');
    }
    if (!item.props) throw httpError(item.status ?? 404);
    return toEntry(lastSegment(splitPath(path)), item.props);
  }

  async list(path: string): Promise<DavEntry[]> {
    const reply = await this.request('PROPFIND', path, {
      collection: true,
      headers: { Accept: 'text/plain,application/xml', Depth: '1' },
      maxResponseBytes: MAX_XML_BYTES,
    });

    const items = parseMultistatus(reply.body);
    const self = findSelf(items, [
      ...splitPath(decodePath(this.base.pathname)),
      ...splitPath(path),
    ]);

    const entries: DavEntry[] = [];
    for (const item of items) {
      const name = lastSegment(item.segments);
      if (item === self || !item.props || !isSafeName(name)) continue;
      entries.push(toEntry(name, item.props));
    }
    return entries;
  }

  async read(path: string): Promise<Uint8Array> {
    return (await this.request('GET', path)).body;
  }

  async write(
    path: string,
    content: Uint8Array,
    options: { overwrite: boolean },
  ): Promise<void> {
    await this.change('PUT', path, {
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(options.overwrite ? {} : { 'If-None-Match': '*' }),
      },
      body: content,
    });
  }

  async createDirectory(path: string): Promise<void> {
    await this.change('MKCOL', path, { collection: true });
  }

  async delete(path: string): Promise<void> {
    await this.change('DELETE', path);
  }

  async move(
    from: string,
    to: string,
    options: { overwrite: boolean },
  ): Promise<void> {
    await this.change('MOVE', from, {
      headers: {
        Destination: this.urlFor(to).href,
        Overwrite: options.overwrite ? 'T' : 'F',
      },
    });
  }

  async copy(
    from: string,
    to: string,
    options: { overwrite: boolean },
  ): Promise<void> {
    await this.change('COPY', from, {
      headers: {
        Destination: this.urlFor(to).href,
        Overwrite: options.overwrite ? 'T' : 'F',
        Depth: 'infinity',
      },
    });
  }

  private async change(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<void> {
    const upload = (options.body?.byteLength ?? 0) / MIN_UPLOAD_BYTES_PER_MS;
    const reply = await this.request(method, path, {
      ...options,
      maxResponseBytes: MAX_XML_BYTES,
      timeoutMs: this.options.timeoutMs() * WRITE_TIMEOUT_FACTOR + upload,
    });

    // 207 is a success status, but its body can list members that failed.
    if (reply.status !== 207) return;
    const failed = parseMultistatus(reply.body).find(
      (item) => (item.status ?? 0) >= 400,
    );
    if (failed) {
      throw new DavError(
        'partial',
        `The server completed only part of the operation: /${failed.segments.join('/')} failed with status ${failed.status}.`,
        failed.status,
      );
    }
  }

  private urlFor(path: string, collection = false): URL {
    const segments = splitPath(path);
    // URL parsing would resolve these and silently address another resource.
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw new DavError('protocol', `Invalid path: ${path}`);
    }

    const url = new URL(this.base.href);
    const basePath = url.pathname.replace(/\/+$/, '');
    const encoded = segments.map(encodeURIComponent).join('/');
    url.pathname = `${basePath}/${encoded}${collection && encoded ? '/' : ''}`;
    return url;
  }

  private async request(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<DavReply> {
    const isRead = READ_METHODS.has(method);
    let url = this.urlFor(path, options.collection);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const reply = await this.sendWithRetry(method, url, options, isRead);
      if (!('location' in reply)) return reply;
      url = safeRedirectTarget(url, reply, isRead);
    }

    throw new DavError('redirect', 'The server redirected too many times.');
  }

  private async sendWithRetry(
    method: string,
    url: URL,
    options: RequestOptions,
    isRead: boolean,
  ): Promise<DavReply | Redirect> {
    try {
      return await this.send(method, url, options, isRead);
    } catch (error) {
      // Servers may close an idle connection just as it is reused. Repeating a
      // read is harmless; a change may already have been applied.
      if (isRead && error instanceof DavError && error.kind === 'network') {
        return this.send(method, url, options, isRead);
      }
      throw error;
    }
  }

  private async send(
    method: string,
    url: URL,
    options: RequestOptions,
    isRead: boolean,
  ): Promise<DavReply | Redirect> {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const restartTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };

    // Node's types lack `cache`, which only matters in browsers.
    const init: RequestInit & { cache: 'no-store' } = {
      method,
      headers: {
        ...options.headers,
        ...(this.authorization ? { Authorization: this.authorization } : {}),
      },
      body: options.body as RequestInit['body'],
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    };

    restartTimer();
    try {
      let response = await fetch(url.href, init);
      if (response.type === 'opaqueredirect') {
        // Browsers hide the target of a manual redirect. They also drop the
        // Authorization header across origins, so reads can be left to them.
        if (!isRead) {
          throw new DavError('redirect', 'The server redirected the request.');
        }
        response = await fetch(url.href, { ...init, redirect: 'follow' });
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        discardBody(response);
        return {
          status: response.status,
          location: response.headers.get('location') ?? '',
        };
      }
      if (!response.ok) {
        discardBody(response);
        throw httpError(response.status);
      }

      return {
        status: response.status,
        body: await readBody(response, restartTimer, options.maxResponseBytes),
      };
    } catch (error) {
      if (error instanceof DavError) throw error;
      if (timedOut) {
        throw new DavError(
          'timeout',
          `The server did not respond within ${Math.round(timeoutMs / 1000)} seconds.`,
        );
      }
      throw new DavError('network', networkMessage(error));
    } finally {
      clearTimeout(timer);
    }
  }
}

interface Redirect {
  status: number;
  location: string;
}

function safeRedirectTarget(from: URL, redirect: Redirect, isRead: boolean): URL {
  let target: URL;
  try {
    target = new URL(redirect.location, from);
  } catch {
    throw new DavError('redirect', 'The server sent an invalid redirect.');
  }

  // Never hand credentials or file contents to another origin.
  if (target.origin !== from.origin) {
    throw new DavError(
      'redirect',
      `The server redirects to ${target.origin}. If you trust that address, use it in the base URL.`,
    );
  }

  // A change may only be repeated for the same resource. Anything else, such as
  // a login page, could accept the request without saving anything.
  const sameResource =
    splitPath(decodePath(target.pathname)).join('/') ===
    splitPath(decodePath(from.pathname)).join('/');
  if (!isRead && (redirect.status === 303 || !sameResource)) {
    throw new DavError(
      'redirect',
      `The server redirected the request to ${target.pathname} instead of completing it.`,
    );
  }

  return target;
}

async function readBody(
  response: Response,
  onProgress: () => void,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onProgress();
    length += value.byteLength;
    if (length > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new DavError('protocol', 'The server response is too large.');
    }
    chunks.push(value);
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

function httpError(status: number): DavError {
  return new DavError('http', `The server answered with status ${status}.`, status);
}

function networkMessage(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  const detail =
    cause?.message || cause?.code || (error as Error)?.message || 'unknown error';
  return `Could not reach the server: ${detail.replace(/\.$/, '')}.`;
}

function basicAuthorization(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))}`;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function splitPath(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

function lastSegment(segments: string[]): string {
  return segments[segments.length - 1] ?? '';
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment; // Not valid percent-encoding: take the name literally.
  }
}

function decodePath(path: string): string {
  return splitPath(path).map(decodeSegment).join('/');
}

function isSafeName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/');
}

/**
 * A listing also contains the listed collection. Normally its href matches the
 * request, but not behind a proxy that rewrites the path. In that case it is
 * the collection that is the parent of every other item.
 */
function findSelf(
  items: MultistatusItem[],
  requested: string[],
): MultistatusItem | undefined {
  const key = (segments: string[]) => segments.join('/');
  const exact = items.find((item) => key(item.segments) === key(requested));
  if (exact) return exact;

  return items.find(
    (item) =>
      item.props !== undefined &&
      isCollection(item.props) &&
      items.every(
        (other) =>
          other === item ||
          key(other.segments.slice(0, -1)) === key(item.segments),
      ),
  );
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  processEntities: false, // decoded below, only for the values that are used
  isArray: (name) => name === 'response' || name === 'propstat',
});

export function parseMultistatus(body: Uint8Array): MultistatusItem[] {
  const xml = new TextDecoder().decode(body);
  // WebDAV never needs a DOCTYPE. This also catches HTML login pages.
  if (/<!DOCTYPE/i.test(xml)) throw notWebDav();

  let root: unknown;
  try {
    root = parser.parse(xml);
  } catch {
    throw notWebDav();
  }

  const multistatus = asRecord(root)?.multistatus;
  if (multistatus === undefined) throw notWebDav();

  const responses = asRecord(multistatus)?.response;
  if (!Array.isArray(responses)) return [];
  return responses.map(toMultistatusItem);
}

function toMultistatusItem(response: unknown): MultistatusItem {
  const record = asRecord(response) ?? {};
  const href = Array.isArray(record.href) ? record.href[0] : record.href;
  const path = toText(href).replace(/^https?:\/\/[^/]+/i, '');
  const item: MultistatusItem = {
    segments: splitPath(path).map(decodeSegment),
    status: parseStatus(record.status),
  };

  const propstats = Array.isArray(record.propstat) ? record.propstat : [];
  for (const propstat of propstats) {
    const { status: statusLine, prop } = asRecord(propstat) ?? {};
    const status = parseStatus(statusLine);
    if (status === undefined || (status >= 200 && status < 300)) {
      item.props = { ...item.props, ...asRecord(prop) };
    } else {
      item.status ??= status;
    }
  }
  return item;
}

function toEntry(name: string, props: Record<string, unknown>): DavEntry {
  const size = Number.parseInt(toText(props.getcontentlength), 10);
  const mtime = Date.parse(toText(props.getlastmodified));
  return {
    name,
    isDirectory: isCollection(props),
    size: size > 0 ? size : 0,
    mtime: Number.isNaN(mtime) ? 0 : mtime,
  };
}

function isCollection(props: Record<string, unknown>): boolean {
  return asRecord(props.resourcetype)?.collection !== undefined;
}

function parseStatus(value: unknown): number | undefined {
  const match = /\s(\d{3})(?:\s|$)/.exec(toText(value));
  return match ? Number(match[1]) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function toText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(
    /&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi,
    (match, hex?: string, decimal?: string, name?: string) => {
      if (name) return NAMED_ENTITIES[name.toLowerCase()];
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}

function notWebDav(): DavError {
  return new DavError(
    'protocol',
    'The server did not send a valid WebDAV response. Check the base URL.',
  );
}
