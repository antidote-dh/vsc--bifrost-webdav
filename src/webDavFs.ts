import * as vscode from 'vscode';
import { DavClient, DavEntry, DavError } from './davClient';
import { baseUrlProblem, normalizeBaseUrl } from './serverUrl';

type DirectoryEntries = [string, vscode.FileType][];

interface CacheEntry<T> {
  at: number;
  value: T;
}

const MAX_CACHE_ENTRIES = 50_000;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 20_000;

/**
 * URI shape:  bifrost-webdav://<encoded-label>/<remote-path>/foo/bar.xml
 *   - scheme : registered once in extension.ts
 *   - path   : absolute WebDAV path to read or write
 */
export class WebDavFs implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly client: DavClient;

  private readonly _emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._emitter.event;

  private readonly statCache = new Map<string, CacheEntry<vscode.FileStat>>();
  private readonly directoryCache = new Map<string, CacheEntry<DirectoryEntries>>();
  private readonly pendingStats = new Map<string, Promise<vscode.FileStat>>();
  private readonly pendingDirectories = new Map<string, Promise<DirectoryEntries>>();
  private readonly pendingReads = new Map<string, Promise<Uint8Array>>();

  /**
   * Files whose content VS Code has seen. Before saving, VS Code compares their
   * `stat` with the version it opened, so for them it must never be cached.
   */
  private readonly openedFiles = new Set<string>();

  /**
   * Changes on every invalidation. A response requested before that may be
   * outdated by the time it arrives and must not enter the cache.
   */
  private cacheEpoch = 0;

  constructor(baseUrl: string, username: string, password: string) {
    const problem = baseUrlProblem(baseUrl);
    if (problem) throw new Error(problem);

    this.client = new DavClient({
      baseUrl: normalizeBaseUrl(baseUrl),
      username,
      password,
      timeoutMs: requestTimeoutMs,
    });
  }

  dispose(): void {
    this._emitter.dispose();
  }

  /** Checks the connection. Unlike `stat` it rejects with the original error. */
  async probe(uri: vscode.Uri): Promise<void> {
    await this.client.stat(
      this.toDavPath(uri),
      Math.min(PROBE_TIMEOUT_MS, requestTimeoutMs()),
    );
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const path = this.toDavPath(uri);

    const cached = this.openedFiles.has(path)
      ? undefined
      : this.statCache.get(path);
    if (cached && this.isFresh(cached.at, cacheTtlMs('statTtlMs'))) {
      return cached.value;
    }

    return this.shared(this.pendingStats, path, () => this.fetchStat(path, uri));
  }

  private async fetchStat(
    path: string,
    uri: vscode.Uri,
  ): Promise<vscode.FileStat> {
    const epoch = this.cacheEpoch;
    try {
      const stat = this.toStat(await this.client.stat(path));
      if (epoch === this.cacheEpoch) this.remember(this.statCache, path, stat);
      return stat;
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const path = this.toDavPath(uri);

    const cached = this.directoryCache.get(path);
    if (cached && this.isFresh(cached.at, cacheTtlMs('directoryTtlMs'))) {
      return this.copyDirectoryEntries(cached.value);
    }

    return this.copyDirectoryEntries(
      await this.shared(this.pendingDirectories, path, () =>
        this.fetchDirectory(path, uri),
      ),
    );
  }

  private async fetchDirectory(
    path: string,
    uri: vscode.Uri,
  ): Promise<DirectoryEntries> {
    const epoch = this.cacheEpoch;
    try {
      const items = await this.client.list(path);
      const entries = items.map(
        (item) => [item.name, this.fileType(item)] as [string, vscode.FileType],
      );

      if (epoch === this.cacheEpoch) {
        for (const item of items) {
          this.remember(
            this.statCache,
            this.joinPath(path, item.name),
            this.toStat(item),
          );
        }
        this.remember(this.directoryCache, path, entries);
      }

      return entries;
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const path = this.toDavPath(uri);
    return this.shared(this.pendingReads, path, async () => {
      try {
        const content = await this.client.read(path);
        this.openedFiles.add(path);
        return content;
      } catch (e) {
        throw this.toFsError(e, uri);
      }
    });
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const path = this.toDavPath(uri);
    const exists = await this.exists(path, uri);

    if (!exists && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (exists && options.create && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }

    await this.change([path], uri, async () => {
      // `overwrite` only matters for files that are being created.
      await this.client.write(path, content, {
        overwrite: exists || options.overwrite,
      });
    });
    this.openedFiles.add(path);
    this._emitter.fire([
      {
        type: exists
          ? vscode.FileChangeType.Changed
          : vscode.FileChangeType.Created,
        uri,
      },
    ]);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const path = this.toDavPath(uri);
    await this.change([path], uri, async () => {
      try {
        await this.client.createDirectory(path);
      } catch (e) {
        // MKCOL answers 405 when something already exists at that path.
        if (this.status(e) === 405) throw vscode.FileSystemError.FileExists(uri);
        throw e;
      }
    });
    this._emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
  }

  async delete(
    uri: vscode.Uri,
    _options: { recursive: boolean },
  ): Promise<void> {
    const path = this.toDavPath(uri);
    await this.change([path], uri, () => this.client.delete(path));
    this._emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const from = this.toDavPath(oldUri);
    const to = this.toDavPath(newUri);
    await this.change([from, to], oldUri, async () => {
      try {
        await this.client.move(from, to, options);
      } catch (e) {
        throw this.destinationError(e, newUri, options);
      }
    });
    this.moveOpenedFiles(from, to);
    this._emitter.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }

  async copy(
    source: vscode.Uri,
    destination: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const from = this.toDavPath(source);
    const to = this.toDavPath(destination);
    await this.change([to], source, async () => {
      try {
        await this.client.copy(from, to, options);
      } catch (e) {
        throw this.destinationError(e, destination, options);
      }
    });
    this._emitter.fire([
      { type: vscode.FileChangeType.Created, uri: destination },
    ]);
  }

  private moveOpenedFiles(from: string, to: string): void {
    for (const path of [...this.openedFiles]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      this.openedFiles.delete(path);
      this.openedFiles.add(to + path.slice(from.length));
    }
  }

  private async exists(path: string, uri: vscode.Uri): Promise<boolean> {
    try {
      await this.client.stat(path);
      return true;
    } catch (e) {
      if (this.status(e) === 404) return false;
      throw this.toFsError(e, uri);
    }
  }

  /**
   * Runs a modifying request. The cache is dropped even when it fails, because
   * the server may have applied all or part of it.
   */
  private async change(
    paths: string[],
    uri: vscode.Uri,
    request: () => Promise<void>,
  ): Promise<void> {
    try {
      await request();
    } catch (e) {
      throw this.toFsError(e, uri);
    } finally {
      for (const path of paths) {
        this.invalidatePath(path);
        this.invalidateParentDirectory(path);
      }
    }
  }

  private destinationError(
    e: unknown,
    destination: vscode.Uri,
    options: { overwrite: boolean },
  ): unknown {
    return this.status(e) === 412 && !options.overwrite
      ? vscode.FileSystemError.FileExists(destination)
      : e;
  }

  // Public refresh hook — called by the "Bifröst WebDAV: Refresh" command.
  //
  // Pass the URI of a folder (or file) to invalidate; everything beneath it
  // is dropped from the cache and a single Changed event is fired so VS Code
  // re-reads the tree on the next access.
  invalidate(root: vscode.Uri): void {
    this.invalidatePath(root.path);
    this._emitter.fire([{ type: vscode.FileChangeType.Changed, uri: root }]);
  }

  private toDavPath(uri: vscode.Uri): string {
    const p = uri.path || '/';
    return p === '' ? '/' : p;
  }

  private joinPath(dir: string, name: string): string {
    if (dir.endsWith('/')) return dir + name;
    return `${dir}/${name}`;
  }

  private copyDirectoryEntries(entries: DirectoryEntries): DirectoryEntries {
    return entries.map(([name, type]) => [name, type] as [string, vscode.FileType]);
  }

  private isFresh(at: number, ttl: number): boolean {
    return ttl > 0 && Date.now() - at < ttl;
  }

  /** Lets concurrent callers share one request. */
  private async shared<T>(
    pending: Map<string, Promise<T>>,
    path: string,
    start: () => Promise<T>,
  ): Promise<T> {
    const existing = pending.get(path);
    if (existing) return existing;

    const request = start();
    pending.set(path, request);
    try {
      return await request;
    } finally {
      // An invalidation may have made room for a newer request.
      if (pending.get(path) === request) pending.delete(path);
    }
  }

  private remember<T>(
    cache: Map<string, CacheEntry<T>>,
    path: string,
    value: T,
  ): void {
    cache.delete(path);
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(path, { at: Date.now(), value });
  }

  private fileType(entry: DavEntry): vscode.FileType {
    return entry.isDirectory ? vscode.FileType.Directory : vscode.FileType.File;
  }

  private toStat(entry: DavEntry): vscode.FileStat {
    return {
      type: this.fileType(entry),
      ctime: 0,
      mtime: entry.mtime,
      size: entry.size,
    };
  }

  private invalidatePath(path: string): void {
    this.cacheEpoch += 1;
    const prefix = path.endsWith('/') ? path : path + '/';
    for (const k of this.statCache.keys()) {
      if (k === path || k.startsWith(prefix)) this.statCache.delete(k);
    }
    for (const k of this.directoryCache.keys()) {
      if (k === path || k.startsWith(prefix)) this.directoryCache.delete(k);
    }
    for (const k of this.pendingStats.keys()) {
      if (k === path || k.startsWith(prefix)) this.pendingStats.delete(k);
    }
    for (const k of this.pendingDirectories.keys()) {
      if (k === path || k.startsWith(prefix)) this.pendingDirectories.delete(k);
    }
    for (const k of this.pendingReads.keys()) {
      if (k === path || k.startsWith(prefix)) this.pendingReads.delete(k);
    }
  }

  private invalidateParentDirectory(path: string): void {
    const parent = this.parentPath(path);
    this.directoryCache.delete(parent);
    this.pendingDirectories.delete(parent);
    this.statCache.delete(parent);
  }

  private parentPath(path: string): string {
    const normalized = path.replace(/\/+$/, '') || '/';
    if (normalized === '/') return '/';

    const slash = normalized.lastIndexOf('/');
    return slash <= 0 ? '/' : normalized.slice(0, slash);
  }

  private status(e: unknown): number | undefined {
    return e instanceof DavError && e.kind === 'http' ? e.status : undefined;
  }

  private toFsError(e: unknown, uri: vscode.Uri): Error {
    if (e instanceof vscode.FileSystemError) return e;
    if (!(e instanceof DavError)) {
      return e instanceof Error ? e : new Error(String(e));
    }

    switch (e.kind) {
      case 'network':
      case 'timeout':
        return vscode.FileSystemError.Unavailable(e.message);
      case 'http':
        break;
      default:
        return new vscode.FileSystemError(e.message);
    }

    switch (e.status) {
      case 401:
        return vscode.FileSystemError.NoPermissions(
          `The server rejected the username or password for ${uri.path}.`,
        );
      case 403:
        return vscode.FileSystemError.NoPermissions(uri);
      case 404:
        return vscode.FileSystemError.FileNotFound(uri);
      case 409:
        return new vscode.FileSystemError(
          `The server refused the change to ${uri.path} because of a conflict (409). The parent folder may be missing, or the server does not accept the content.`,
        );
      case 423:
        return vscode.FileSystemError.NoPermissions(
          `${uri.path} is locked on the server.`,
        );
      case 507:
        return vscode.FileSystemError.Unavailable(
          'The server does not have enough storage left.',
        );
      default:
        return new vscode.FileSystemError(`${e.message} (${uri.path})`);
    }
  }
}

function requestTimeoutMs(): number {
  const value = vscode.workspace
    .getConfiguration('bifrostWebdav')
    .get<number>('requestTimeoutMs', DEFAULT_REQUEST_TIMEOUT_MS);
  return value >= 1000 ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}

function cacheTtlMs(key: 'statTtlMs' | 'directoryTtlMs'): number {
  return vscode.workspace
    .getConfiguration('bifrostWebdav.cache')
    .get<number>(key, DEFAULT_TTL_MS);
}
