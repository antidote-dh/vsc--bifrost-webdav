import * as vscode from 'vscode';
import { labelFromUri } from './config';
import { WebDavFs } from './webDavFs';

interface MountedFs {
  fs: WebDavFs;
  subscription: vscode.Disposable;
}

export class RoutingFs implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly _emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._emitter.event;
  private readonly mounted = new Map<string, MountedFs>();
  private readonly mounting = new Map<string, Promise<unknown>>();

  /**
   * Announces a connection attempt. Requests for that server wait for it, for
   * example when VS Code restores editors before the server is connected.
   */
  trackMount(label: string, attempt: Promise<unknown>): void {
    const settled = attempt
      .catch(() => {})
      .then(() => {
        if (this.mounting.get(label) === settled) this.mounting.delete(label);
      });
    this.mounting.set(label, settled);
  }

  /** Resolves when no connection attempt for the server is running. */
  async waitForMount(label: string): Promise<void> {
    await this.mounting.get(label);
  }

  has(label: string): boolean {
    return this.mounted.has(label);
  }

  get(label: string): WebDavFs | undefined {
    return this.mounted.get(label)?.fs;
  }

  set(label: string, fs: WebDavFs): void {
    this.unmount(label);
    this.mounted.set(label, {
      fs,
      subscription: fs.onDidChangeFile((events) => this._emitter.fire(events)),
    });
  }

  unmount(label: string): void {
    const mounted = this.mounted.get(label);
    if (!mounted) return;

    mounted.subscription.dispose();
    mounted.fs.dispose();
    this.mounted.delete(label);
  }

  dispose(): void {
    for (const label of this.mounted.keys()) this.unmount(label);
    this._emitter.dispose();
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return (await this.fsFor(uri)).stat(uri);
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return (await this.fsFor(uri)).readDirectory(uri);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await this.fsFor(uri)).readFile(uri);
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    return (await this.fsFor(uri)).writeFile(uri, content, options);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    return (await this.fsFor(uri)).createDirectory(uri);
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    return (await this.fsFor(uri)).delete(uri, options);
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const oldFs = await this.fsFor(oldUri);
    const newFs = await this.fsFor(newUri);
    if (oldFs !== newFs) {
      throw vscode.FileSystemError.Unavailable('Moving files between Bifröst WebDAV servers is not supported.');
    }

    return oldFs.rename(oldUri, newUri, options);
  }

  async copy(
    source: vscode.Uri,
    destination: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const sourceFs = await this.fsFor(source);
    const destinationFs = await this.fsFor(destination);
    if (sourceFs !== destinationFs) {
      throw vscode.FileSystemError.Unavailable('Copying files between Bifröst WebDAV servers is not supported.');
    }

    return sourceFs.copy(source, destination, options);
  }

  private async fsFor(uri: vscode.Uri): Promise<WebDavFs> {
    const label = labelFromUri(uri);
    if (!label) throw vscode.FileSystemError.FileNotFound(uri);

    if (!this.mounted.has(label)) await this.waitForMount(label);

    const mounted = this.mounted.get(label);
    if (!mounted) throw vscode.FileSystemError.Unavailable(uri);

    return mounted.fs;
  }
}
