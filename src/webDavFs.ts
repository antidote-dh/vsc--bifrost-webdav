import * as vscode from 'vscode';
import {
  createClient,
  WebDAVClient,
  WebDAVClientOptions,
  FileStat as DavStat,
} from 'webdav';

type DirectoryEntries = [string, vscode.FileType][];

interface CacheEntry<T> {
  at: number;
  value: T;
}

function normalizeWebDavBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return baseUrl.trim();
  }
}

function createKeepAliveAgentOptions(): Pick<
  WebDAVClientOptions,
  'httpAgent' | 'httpsAgent'
> {
  if (
    typeof process === 'undefined' ||
    !process.versions?.node ||
    typeof module === 'undefined' ||
    typeof module.require !== 'function'
  ) {
    return {};
  }

  try {
    const http = module.require('node:http') as typeof import('node:http');
    const https = module.require('node:https') as typeof import('node:https');
    return {
      httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
      httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
    };
  } catch {
    return {};
  }
}

/**
 * URI shape:  bifrost-webdav://<encoded-label>/<remote-path>/foo/bar.xml
 *   - scheme : registered once in extension.ts
 *   - path   : absolute WebDAV path to read or write
 */
export class WebDavFs implements vscode.FileSystemProvider {
  private readonly client: WebDAVClient;

  private readonly _emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._emitter.event;

  private readonly statCache = new Map<string, CacheEntry<vscode.FileStat>>();
  private readonly directoryCache = new Map<string, CacheEntry<DirectoryEntries>>();
  private readonly pendingStats = new Map<string, Promise<vscode.FileStat>>();
  private readonly pendingDirectories = new Map<string, Promise<DirectoryEntries>>();
  private readonly pendingReads = new Map<string, Promise<Uint8Array>>();
  private static readonly DEFAULT_STAT_TTL = 60_000;
  private static readonly DEFAULT_DIRECTORY_TTL = 60_000;

  constructor(baseUrl: string, username: string, password: string) {
    const remoteUrl = normalizeWebDavBaseUrl(baseUrl);
    const options: WebDAVClientOptions = {
      ...createKeepAliveAgentOptions(),
      ...(username || password ? { username, password } : {}),
    };
    this.client = createClient(remoteUrl, options);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const path = this.toDavPath(uri);

    const cached = this.statCache.get(path);
    if (cached && this.isFresh(cached.at, this.statTtl())) {
      return cached.value;
    }

    const pending = this.pendingStats.get(path);
    if (pending) return pending;

    const request = this.fetchStat(path, uri);
    this.pendingStats.set(path, request);

    try {
      return await request;
    } finally {
      this.pendingStats.delete(path);
    }
  }

  private async fetchStat(
    path: string,
    uri: vscode.Uri,
  ): Promise<vscode.FileStat> {
    try {
      const s = (await this.client.stat(path)) as DavStat;
      const stat: vscode.FileStat = {
        type:
          s.type === 'directory'
            ? vscode.FileType.Directory
            : vscode.FileType.File,
        ctime: 0,
        mtime: s.lastmod ? Date.parse(s.lastmod) : 0,
        size: s.size ?? 0,
      };
      this.statCache.set(path, { at: Date.now(), value: stat });
      return stat;
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const path = this.toDavPath(uri);

    const cached = this.directoryCache.get(path);
    if (cached && this.isFresh(cached.at, this.directoryTtl())) {
      return this.copyDirectoryEntries(cached.value);
    }

    const pending = this.pendingDirectories.get(path);
    if (pending) return this.copyDirectoryEntries(await pending);

    const request = this.fetchDirectory(path, uri);
    this.pendingDirectories.set(path, request);

    try {
      return this.copyDirectoryEntries(await request);
    } finally {
      this.pendingDirectories.delete(path);
    }
  }

  private async fetchDirectory(
    path: string,
    uri: vscode.Uri,
  ): Promise<DirectoryEntries> {
    try {
      const items = (await this.client.getDirectoryContents(path, {
        deep: false,
      })) as DavStat[];

      const now = Date.now();
      for (const i of items) {
        const childPath = this.joinPath(path, i.basename);
        this.statCache.set(childPath, {
          at: now,
          value: {
            type:
              i.type === 'directory'
                ? vscode.FileType.Directory
                : vscode.FileType.File,
            ctime: 0,
            mtime: i.lastmod ? Date.parse(i.lastmod) : 0,
            size: i.size ?? 0,
          },
        });
      }

      const entries = items.map(
        (i) =>
          [
            i.basename,
            i.type === 'directory'
              ? vscode.FileType.Directory
              : vscode.FileType.File,
          ] as [string, vscode.FileType],
      );

      this.directoryCache.set(path, { at: now, value: entries });
      this.statCache.set(path, {
        at: now,
        value: {
          type: vscode.FileType.Directory,
          ctime: 0,
          mtime: 0,
          size: 0,
        },
      });

      return entries;
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const path = this.toDavPath(uri);

    const pending = this.pendingReads.get(path);
    if (pending) return pending;

    const request = this.fetchFile(path, uri);
    this.pendingReads.set(path, request);

    try {
      return await request;
    } finally {
      this.pendingReads.delete(path);
    }
  }

  private async fetchFile(
    path: string,
    uri: vscode.Uri,
  ): Promise<Uint8Array> {
    try {
      const buf = (await this.client.getFileContents(path, {
        format: 'binary',
      })) as ArrayBuffer | Buffer;

      // Node returns Buffer (which is a Uint8Array), browser returns ArrayBuffer
      if (buf instanceof Uint8Array) return new Uint8Array(buf);
      return new Uint8Array(buf as ArrayBuffer);
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const path = this.toDavPath(uri);

    let exists = false;
    try {
      await this.client.stat(path);
      exists = true;
    } catch {
      /* 404 → does not exist */
    }

    if (!exists && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (exists && options.create && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }

    try {
      await this.client.putFileContents(
        path,
        content as unknown as ArrayBuffer,
        { overwrite: options.overwrite },
      );
      this.invalidatePath(path);
      this.invalidateParentDirectory(path);
      this._emitter.fire([
        {
          type: exists
            ? vscode.FileChangeType.Changed
            : vscode.FileChangeType.Created,
          uri,
        },
      ]);
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const path = this.toDavPath(uri);
    try {
      await this.client.createDirectory(path);
      this.invalidatePath(path);
      this.invalidateParentDirectory(path);
      this._emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async delete(
    uri: vscode.Uri,
    _options: { recursive: boolean },
  ): Promise<void> {
    const path = this.toDavPath(uri);
    try {
      await this.client.deleteFile(path);
      this.invalidatePath(path);
      this.invalidateParentDirectory(path);
      this._emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    } catch (e) {
      throw this.toFsError(e, uri);
    }
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const from = this.toDavPath(oldUri);
    const to = this.toDavPath(newUri);
    try {
      await this.client.moveFile(from, to);
      this.invalidatePath(from);
      this.invalidatePath(to);
      this.invalidateParentDirectory(from);
      this.invalidateParentDirectory(to);
      this._emitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
    } catch (e) {
      if (this.status(e) === 412 && !options.overwrite) {
        throw vscode.FileSystemError.FileExists(newUri);
      }
      throw this.toFsError(e, oldUri);
    }
  }

  async copy(
    source: vscode.Uri,
    destination: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const from = this.toDavPath(source);
    const to = this.toDavPath(destination);
    try {
      await this.client.copyFile(from, to);
      this.invalidatePath(to);
      this.invalidateParentDirectory(to);
      this._emitter.fire([
        { type: vscode.FileChangeType.Created, uri: destination },
      ]);
    } catch (e) {
      if (this.status(e) === 412 && !options.overwrite) {
        throw vscode.FileSystemError.FileExists(destination);
      }
      throw this.toFsError(e, source);
    }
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

  private statTtl(): number {
    return vscode.workspace
      .getConfiguration('bifrostWebdav.cache')
      .get<number>('statTtlMs', WebDavFs.DEFAULT_STAT_TTL);
  }

  private directoryTtl(): number {
    return vscode.workspace
      .getConfiguration('bifrostWebdav.cache')
      .get<number>('directoryTtlMs', WebDavFs.DEFAULT_DIRECTORY_TTL);
  }

  private invalidatePath(path: string): void {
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
    this.directoryCache.delete(this.parentPath(path));
  }

  private parentPath(path: string): string {
    const normalized = path.replace(/\/+$/, '') || '/';
    if (normalized === '/') return '/';

    const slash = normalized.lastIndexOf('/');
    return slash <= 0 ? '/' : normalized.slice(0, slash);
  }

  private status(e: unknown): number | undefined {
    if (e && typeof e === 'object') {
      const anyE = e as any;
      return anyE.status ?? anyE.response?.status;
    }
    return undefined;
  }

  private toFsError(e: unknown, uri: vscode.Uri): Error {
    const s = this.status(e);
    switch (s) {
      case 401:
      case 403:
        return vscode.FileSystemError.NoPermissions(uri);
      case 404:
        return vscode.FileSystemError.FileNotFound(uri);
      case 405: // Method Not Allowed — usually MKCOL on existing collection
      case 409: // Conflict — parent missing
        return vscode.FileSystemError.FileExists(uri);
      case 507:
        return vscode.FileSystemError.Unavailable(uri);
      default: {
        const msg =
          (e as any)?.message ??
          (typeof e === 'string' ? e : 'WebDAV request failed');
        return new Error(`WebDAV error${s ? ` (${s})` : ''}: ${msg}`);
      }
    }
  }
}
