// The small part of the VS Code API that the tested modules use.

export class FileSystemError extends Error {
  code = 'Unknown';
  static make(code: string, detail?: unknown): FileSystemError {
    const text =
      typeof detail === 'string' ? detail : (detail as { path?: string })?.path;
    const error = new FileSystemError(text);
    error.code = code;
    return error;
  }
  static FileNotFound = (d?: unknown) => FileSystemError.make('FileNotFound', d);
  static FileExists = (d?: unknown) => FileSystemError.make('FileExists', d);
  static NoPermissions = (d?: unknown) => FileSystemError.make('NoPermissions', d);
  static Unavailable = (d?: unknown) => FileSystemError.make('Unavailable', d);
}

export const FileType = { Unknown: 0, File: 1, Directory: 2 };
export const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 };
export const ConfigurationTarget = { Global: 1 };
export const InputBoxValidationSeverity = { Info: 1, Warning: 2, Error: 3 };

export class Disposable {
  constructor(readonly dispose: () => void) {}
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>();
  readonly event = (listener: (event: T) => void) => {
    this.listeners.add(listener);
    return new Disposable(() => this.listeners.delete(listener));
  };
  fire(event: T): void {
    for (const listener of this.listeners) listener(event);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export const Uri = {
  // Like VS Code, `toString` lower-cases the authority.
  from: (parts: { scheme: string; authority: string; path: string }) => ({
    ...parts,
    toString: () =>
      `${parts.scheme}://${parts.authority.toLowerCase()}${parts.path}`,
  }),
};

/** Settings by full key, e.g. `bifrostWebdav.servers`. */
export const settings = new Map<string, unknown>();

export const workspace = {
  getConfiguration: (section: string) => ({
    get: (key: string, fallback?: unknown) =>
      settings.has(`${section}.${key}`)
        ? settings.get(`${section}.${key}`)
        : fallback,
    update: async (key: string, value: unknown) => {
      settings.set(`${section}.${key}`, value);
    },
  }),
};

export const window = {};
export const commands = {};
