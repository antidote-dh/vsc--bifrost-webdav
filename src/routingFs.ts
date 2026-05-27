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
    this.mounted.delete(label);
  }

  dispose(): void {
    for (const label of this.mounted.keys()) this.unmount(label);
    this._emitter.dispose();
  }

  watch(uri: vscode.Uri): vscode.Disposable {
    return this.fsFor(uri).watch();
  }

  stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.fsFor(uri).stat(uri);
  }

  readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return this.fsFor(uri).readDirectory(uri);
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.fsFor(uri).readFile(uri);
  }

  writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    return this.fsFor(uri).writeFile(uri, content, options);
  }

  createDirectory(uri: vscode.Uri): Promise<void> {
    return this.fsFor(uri).createDirectory(uri);
  }

  delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    return this.fsFor(uri).delete(uri, options);
  }

  rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const oldFs = this.fsFor(oldUri);
    const newFs = this.fsFor(newUri);
    if (oldFs !== newFs) {
      throw vscode.FileSystemError.Unavailable('Moving files between Bifröst WebDAV servers is not supported.');
    }

    return oldFs.rename(oldUri, newUri, options);
  }

  copy(
    source: vscode.Uri,
    destination: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    const sourceFs = this.fsFor(source);
    const destinationFs = this.fsFor(destination);
    if (sourceFs !== destinationFs) {
      throw vscode.FileSystemError.Unavailable('Copying files between Bifröst WebDAV servers is not supported.');
    }

    return sourceFs.copy(source, destination, options);
  }

  private fsFor(uri: vscode.Uri): WebDavFs {
    const label = labelFromUri(uri);
    if (!label) throw vscode.FileSystemError.FileNotFound(uri);

    const mounted = this.mounted.get(label);
    if (!mounted) throw vscode.FileSystemError.Unavailable(uri);

    return mounted.fs;
  }
}
