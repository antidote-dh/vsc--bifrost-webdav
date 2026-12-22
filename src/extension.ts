import * as vscode from 'vscode';
import { DavError } from './davClient';
import { baseUrlProblem } from './serverUrl';
import { WebDavFs } from './webDavFs';
import { RoutingFs } from './routingFs';
import { serverFromArg, ServersView } from './serversView';
import {
  ServerCfg,
  findServer,
  listServers,
  addServer,
  removeServer,
  confirmInsecureHttp,
  getPassword,
  needsInsecureHttpConsent,
  promptForNewServer,
  promptForPassword,
  setPassword,
  pickServer,
  schemeFor,
  labelFromUri,
  rootUriFor,
} from './config';

const mounted = new Map<string, { fs: WebDavFs; root: vscode.Uri }>();
const routingFs = new RoutingFs();
let serversView: ServersView | undefined;
const WORKSPACE_FOLDER_UPDATE_TIMEOUT_MS = 10_000;
const SHOW_EXPLORER_ACTION = 'Show Explorer';
const PENDING_CONNECT_NOTICE_KEY = 'bifrostWebdav.pendingConnectNotice';
const PENDING_CONNECT_NOTICE_TTL_MS = 5 * 60_000;

interface ConnectOptions {
  addWorkspaceFolder?: boolean;
  notify?: boolean;
  reveal?: boolean;
  /** Whether the user may be asked for a password or for confirmation. */
  interactive?: boolean;
}

interface PendingConnectNotice {
  createdAt: number;
  label: string;
  message: string;
  root: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof vscode.FileSystemError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof DavError && error.status === 401;
}

function connectionHint(error: unknown): string {
  if (isUnauthorized(error)) {
    return 'Check the username and password.';
  }
  if (error instanceof DavError && error.status === 404) {
    return 'Check that the WebDAV base URL and remote path point to an existing collection or directory.';
  }
  if (error instanceof DavError && error.kind === 'redirect') return '';

  if (error instanceof vscode.FileSystemError) {
    switch (error.code) {
      case 'FileNotFound':
        return 'Check that the WebDAV base URL and remote path point to an existing collection or directory.';
      case 'NoPermissions':
        return 'Check the username/password, or leave both empty for anonymous access.';
      case 'Unavailable':
        return 'Check that the WebDAV server is running and reachable.';
    }
  }

  return 'Check that the WebDAV server is running and the base URL is correct.';
}

async function runCommand(
  action: string,
  callback: () => Promise<void>,
): Promise<void> {
  try {
    await callback();
  } catch (error) {
    await vscode.window.showErrorMessage(
      `${action} failed: ${errorMessage(error)}`,
    );
  }
}

function sameWorkspaceUri(a: vscode.Uri, b: vscode.Uri): boolean {
  const aLabel = labelFromUri(a);
  const bLabel = labelFromUri(b);

  return (
    a.scheme === b.scheme &&
    (a.authority === b.authority ||
      (aLabel !== undefined && aLabel === bLabel)) &&
    normalizeUriPath(a.path) === normalizeUriPath(b.path)
  );
}

function normalizeUriPath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryWorkspaceFolderUpdate(
  update: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (update()) return true;
    await delay(250);
  }

  return false;
}

function hasWorkspaceFolder(uri: vscode.Uri): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some((folder) =>
    sameWorkspaceUri(folder.uri, uri),
  );
}

function workspaceFolderIndex(uri: vscode.Uri): number {
  return (vscode.workspace.workspaceFolders ?? []).findIndex((folder) =>
    sameWorkspaceUri(folder.uri, uri),
  );
}

function workspaceFoldersForServer(
  label: string,
): { folder: vscode.WorkspaceFolder; index: number }[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .map((folder, index) => ({ folder, index }))
    .filter(
      ({ folder }) =>
        folder.uri.scheme === schemeFor() && labelFromUri(folder.uri) === label,
    );
}

function isServerConnected(cfg: ServerCfg): boolean {
  return mounted.has(cfg.label) || workspaceFoldersForServer(cfg.label).length > 0;
}

function connectedServerLabels(): string[] {
  const labels = new Set(mounted.keys());

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const label = labelFromUri(folder.uri);
    if (label) labels.add(label);
  }

  return Array.from(labels);
}

function waitForWorkspaceFolderState(
  uri: vscode.Uri,
  present: boolean,
): Promise<boolean> {
  if (hasWorkspaceFolder(uri) === present) return Promise.resolve(true);

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: boolean) => {
      if (timer) clearTimeout(timer);
      disposable.dispose();
      resolve(value);
    };

    const disposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (hasWorkspaceFolder(uri) === present) finish(true);
    });

    timer = setTimeout(() => {
      finish(hasWorkspaceFolder(uri) === present);
    }, WORKSPACE_FOLDER_UPDATE_TIMEOUT_MS);
  });
}

async function addRootToWorkspace(cfg: ServerCfg, root: vscode.Uri): Promise<void> {
  if (hasWorkspaceFolder(root)) return;

  const didAddWorkspaceFolder = await retryWorkspaceFolderUpdate(
    () =>
      hasWorkspaceFolder(root) ||
      vscode.workspace.updateWorkspaceFolders(
        vscode.workspace.workspaceFolders?.length ?? 0,
        0,
        { uri: root, name: cfg.label },
      ),
  );

  if (!didAddWorkspaceFolder) {
    throw new Error(
      `Connected to "${cfg.label}", but VS Code did not add ${root.path} to the Explorer.`,
    );
  }

  if (!(await waitForWorkspaceFolderState(root, true))) {
    throw new Error(
      `Connected to "${cfg.label}", but VS Code did not finish adding ${root.path} to the Explorer.`,
    );
  }
}

async function warmRoot(fs: WebDavFs, root: vscode.Uri): Promise<void> {
  fs.invalidate(root);
  await vscode.workspace.fs.stat(root);
  await vscode.workspace.fs.readDirectory(root);
}

async function revealRoot(root: vscode.Uri): Promise<void> {
  try {
    await vscode.commands.executeCommand('workbench.view.explorer');
  } catch {
    // Opening the Explorer is a convenience; the workspace folder is mounted.
  }

  try {
    await vscode.commands.executeCommand('workbench.files.action.focusFilesExplorer');
  } catch {
    try {
      await vscode.commands.executeCommand('workbench.explorer.fileView.focus');
    } catch {
      // Revealing the root below may still open the Explorer.
    }
  }

  try {
    await vscode.commands.executeCommand('revealInExplorer', root);
  } catch {
    // The workspace folder is mounted; revealing it is only a convenience.
  }
}

function scheduleRevealRoot(root: vscode.Uri): void {
  for (const ms of [100, 500]) {
    setTimeout(() => {
      void revealRoot(root);
    }, ms);
  }
}

async function showConnectedMessage(
  message: string,
  root: vscode.Uri,
): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    message,
    SHOW_EXPLORER_ACTION,
  );

  if (choice === SHOW_EXPLORER_ACTION) {
    await revealRoot(root);
  }
}

async function savePendingConnectNotice(
  ctx: vscode.ExtensionContext,
  notice: Omit<PendingConnectNotice, 'createdAt'>,
): Promise<void> {
  await ctx.globalState.update(PENDING_CONNECT_NOTICE_KEY, {
    ...notice,
    createdAt: Date.now(),
  } satisfies PendingConnectNotice);
}

async function clearPendingConnectNotice(
  ctx: vscode.ExtensionContext,
): Promise<void> {
  await ctx.globalState.update(PENDING_CONNECT_NOTICE_KEY, undefined);
}

async function showPendingConnectNotice(
  ctx: vscode.ExtensionContext,
): Promise<void> {
  const notice = ctx.globalState.get<PendingConnectNotice>(
    PENDING_CONNECT_NOTICE_KEY,
  );
  if (!notice) return;

  await clearPendingConnectNotice(ctx);

  if (Date.now() - notice.createdAt > PENDING_CONNECT_NOTICE_TTL_MS) return;

  const root = vscode.Uri.parse(notice.root);
  if (!hasWorkspaceFolder(root)) return;

  await revealRoot(root);
  scheduleRevealRoot(root);
  void showConnectedMessage(notice.message, root);
}

async function finishConnectNotification(
  ctx: vscode.ExtensionContext,
  message: string,
  root: vscode.Uri,
): Promise<void> {
  await clearPendingConnectNotice(ctx);
  void showConnectedMessage(message, root);
}

function connectedMessage(
  cfg: ServerCfg,
  root: vscode.Uri,
  alreadyInWorkspace: boolean,
): string {
  const location = alreadyInWorkspace ? 'is available' : 'was added';
  return `Connected to "${cfg.label}" and ${root.path} ${location} in the Explorer.`;
}

function refreshServersView(): void {
  serversView?.refresh();
}

async function setConnectionContext(): Promise<void> {
  await vscode.commands.executeCommand(
    'setContext',
    'bifrostWebdav.hasConnectedServers',
    connectedServerLabels().length > 0,
  );
}

/**
 * Connects to a server without touching the workspace. Returns undefined when
 * the user cancels.
 */
async function openConnection(
  ctx: vscode.ExtensionContext,
  cfg: ServerCfg,
  interactive: boolean,
): Promise<WebDavFs | undefined> {
  const problem = baseUrlProblem(cfg.baseUrl);
  if (problem) throw new Error(`Invalid base URL for "${cfg.label}": ${problem}.`);

  if (needsInsecureHttpConsent(cfg)) {
    if (!interactive) {
      throw new Error(
        `"${cfg.label}" uses http://, which sends the password without encryption. Connect to confirm.`,
      );
    }
    if (!(await confirmInsecureHttp(cfg))) return undefined;
  }

  const root = rootUriFor(cfg);
  let password = cfg.username ? await getPassword(ctx.secrets, cfg) : '';
  let entered = false;
  let rejected = false;

  for (;;) {
    if (password === undefined) {
      if (!interactive) {
        throw new Error(`The password for "${cfg.label}" is needed.`);
      }
      password = await promptForPassword(cfg, rejected);
      if (password === undefined) return undefined;
      entered = true;
    }

    const fs = new WebDavFs(cfg.baseUrl, cfg.username, password);
    try {
      await fs.probe(root);
    } catch (error) {
      fs.dispose();
      if (interactive && cfg.username && isUnauthorized(error)) {
        password = undefined;
        rejected = true;
        continue;
      }
      throw new Error(
        `Could not connect to "${cfg.label}" at ${cfg.baseUrl} ${root.path}. ${errorMessage(error)} ${connectionHint(error)}`.trim(),
      );
    }

    // Only keep passwords that the server accepted.
    if (entered) await setPassword(ctx.secrets, cfg, password);
    return fs;
  }
}

/** Returns the existing connection unless its password no longer works. */
async function usableConnection(
  label: string,
  root: vscode.Uri,
): Promise<WebDavFs | undefined> {
  const fs = mounted.get(label)?.fs;
  if (!fs) return undefined;

  try {
    await fs.probe(root);
  } catch (error) {
    if (isUnauthorized(error)) return undefined;
    throw error;
  }
  return fs;
}

/** Returns false when the user cancels. */
async function connect(
  ctx: vscode.ExtensionContext,
  cfg: ServerCfg,
  options: ConnectOptions = {},
): Promise<boolean> {
  const addWorkspaceFolder = options.addWorkspaceFolder ?? true;
  const notify = options.notify ?? true;
  const reveal = options.reveal ?? true;
  const interactive = options.interactive ?? true;

  const root = rootUriFor(cfg);
  const previousAttempt = routingFs.waitForMount(cfg.label);
  const attempt = (async () => {
    await previousAttempt;
    const existing = await usableConnection(cfg.label, root);
    if (existing) return { fs: existing, isNew: false };

    const opened = await openConnection(ctx, cfg, interactive);
    if (!opened) return undefined;
    routingFs.set(cfg.label, opened);
    mounted.set(cfg.label, { fs: opened, root });
    return { fs: opened, isNew: true };
  })();
  // Before anything is awaited, so that no file request can slip in between.
  routingFs.trackMount(cfg.label, attempt);

  const connection = await attempt;
  if (!connection) return false;
  const { fs, isNew } = connection;

  const alreadyInWorkspace = hasWorkspaceFolder(root);
  const message =
    !isNew && alreadyInWorkspace
      ? `Already connected to "${cfg.label}".`
      : connectedMessage(cfg, root, alreadyInWorkspace);

  try {
    if (addWorkspaceFolder && !alreadyInWorkspace) {
      if (notify) {
        await savePendingConnectNotice(ctx, {
          label: cfg.label,
          message,
          root: root.toString(),
        });
      }
      await addRootToWorkspace(cfg, root);
    }
    await warmRoot(fs, root);
  } catch (error) {
    if (isNew) {
      mounted.delete(cfg.label);
      routingFs.unmount(cfg.label);
    }
    await clearPendingConnectNotice(ctx);
    throw error;
  } finally {
    await setConnectionContext();
    refreshServersView();
  }

  if (reveal) {
    await revealRoot(root);
    scheduleRevealRoot(root);
  }

  if (notify) {
    await finishConnectNotification(ctx, message, root);
  }
  return true;
}

/** Reconnects a workspace folder at startup, without interrupting the user. */
async function reconnect(
  ctx: vscode.ExtensionContext,
  cfg: ServerCfg,
): Promise<void> {
  try {
    await connect(ctx, cfg, {
      addWorkspaceFolder: false,
      notify: false,
      reveal: false,
      interactive: false,
    });
  } catch (error) {
    void vscode.window
      .showWarningMessage(
        `Could not reconnect to "${cfg.label}": ${errorMessage(error)}`,
        'Connect',
      )
      .then((choice) => {
        if (choice === 'Connect') {
          void vscode.commands.executeCommand('bifrostWebdav.connect', cfg);
        }
      });
  }
}

/**
 * Commands can be called by other extensions, so an argument only selects one
 * of the saved servers.
 */
function savedServerFromArg(arg: unknown): ServerCfg | undefined {
  const cfg = serverFromArg(arg);
  return cfg && findServer(cfg.label);
}

async function pickServerForCommand(
  arg: unknown,
  prompt: string,
): Promise<ServerCfg | undefined> {
  return savedServerFromArg(arg) ?? pickServer(prompt);
}

async function pickConnectedServerForCommand(
  arg: unknown,
  prompt: string,
): Promise<ServerCfg | undefined> {
  const serverArg = savedServerFromArg(arg);
  if (serverArg) return serverArg;

  const connectedServers = connectedServerLabels()
    .map((label) => findServer(label))
    .filter((cfg): cfg is ServerCfg => cfg !== undefined);

  if (connectedServers.length === 0) {
    await vscode.window.showInformationMessage(
      'No connected Bifröst WebDAV servers in this window.',
    );
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(
    connectedServers.map((cfg) => ({
      label: cfg.label,
      description: `${cfg.username || 'anonymous'}@${cfg.baseUrl} ${cfg.rootPath}`,
      cfg,
    })),
    { placeHolder: prompt, ignoreFocusOut: true },
  );

  return picked?.cfg;
}

async function openServerInNewWindow(
  ctx: vscode.ExtensionContext,
  cfg: ServerCfg,
): Promise<void> {
  const connected = await connect(ctx, cfg, {
    addWorkspaceFolder: false,
    notify: false,
    reveal: false,
  });
  if (!connected) return;

  await vscode.commands.executeCommand('vscode.openFolder', rootUriFor(cfg), {
    forceNewWindow: true,
  });
}

async function disconnect(cfg: ServerCfg, notify = true): Promise<void> {
  const mountedServer = mounted.get(cfg.label);
  const workspaceFolders = workspaceFoldersForServer(cfg.label);

  if (!mountedServer && workspaceFolders.length === 0) {
    if (notify) {
      await vscode.window.showInformationMessage(
        `"${cfg.label}" is not connected in this window.`,
      );
    }
    return;
  }

  for (const workspaceFolder of [...workspaceFolders].reverse()) {
    const root = workspaceFolder.folder.uri;

    if ((vscode.workspace.workspaceFolders ?? []).length === 1) {
      await vscode.commands.executeCommand('workbench.action.closeFolder');
    } else {
      const didRemoveWorkspaceFolder = await retryWorkspaceFolderUpdate(
        () => {
          const currentIndex = workspaceFolderIndex(root);
          return (
            currentIndex === -1 ||
            vscode.workspace.updateWorkspaceFolders(currentIndex, 1)
          );
        },
      );

      if (!didRemoveWorkspaceFolder) {
        throw new Error(
          `VS Code did not remove "${cfg.label}" from the workspace.`,
        );
      }
    }

    if (!(await waitForWorkspaceFolderState(root, false))) {
      throw new Error(
        `VS Code did not finish removing "${cfg.label}" from the workspace.`,
      );
    }
  }

  mounted.delete(cfg.label);
  routingFs.unmount(cfg.label);
  await setConnectionContext();
  refreshServersView();

  if (notify) {
    await vscode.window.showInformationMessage(
      `Disconnected "${cfg.label}" from this workspace.`,
    );
  }
}

export async function activate(ctx: vscode.ExtensionContext) {
  serversView = new ServersView(isServerConnected);
  await setConnectionContext();

  ctx.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(schemeFor(), routingFs, {
      isCaseSensitive: true,
    }),
    routingFs,

    vscode.window.registerTreeDataProvider('bifrostWebdav.servers', serversView),

    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      const removedLabels = new Set<string>();

      for (const folder of event.removed) {
        const label = labelFromUri(folder.uri);
        if (label) removedLabels.add(label);
      }

      for (const label of removedLabels) {
        if (workspaceFoldersForServer(label).length === 0) {
          mounted.delete(label);
          routingFs.unmount(label);
        }
      }

      refreshServersView();
      void setConnectionContext();
    }),

    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('bifrostWebdav.servers')) {
        refreshServersView();
        void setConnectionContext();
      }
    }),

    vscode.commands.registerCommand('bifrostWebdav.addServer', () =>
      runCommand('Add Bifröst WebDAV server', async () => {
        const cfg = await promptForNewServer();
        if (!cfg) return;
        await addServer(cfg);
        refreshServersView();
        await connect(ctx, cfg);
      }),
    ),

    vscode.commands.registerCommand('bifrostWebdav.connect', (arg?: unknown) =>
      runCommand('Connect Bifröst WebDAV server', async () => {
        const cfg = await pickServerForCommand(
          arg,
          'Connect Bifröst WebDAV server',
        );
        if (cfg) await connect(ctx, cfg);
      }),
    ),

    vscode.commands.registerCommand('bifrostWebdav.openServer', (arg?: unknown) =>
      runCommand('Open Bifröst WebDAV server', async () => {
        const cfg = await pickServerForCommand(
          arg,
          'Open Bifröst WebDAV server in a new window',
        );
        if (cfg) await openServerInNewWindow(ctx, cfg);
      }),
    ),

    vscode.commands.registerCommand('bifrostWebdav.disconnect', (arg?: unknown) =>
      runCommand('Disconnect Bifröst WebDAV server', async () => {
        const cfg = await pickConnectedServerForCommand(
          arg,
          'Disconnect Bifröst WebDAV server',
        );
        if (cfg) await disconnect(cfg);
      }),
    ),

    vscode.commands.registerCommand('bifrostWebdav.removeServer', (arg?: unknown) =>
      runCommand('Remove Bifröst WebDAV server', async () => {
        const cfg = await pickServerForCommand(
          arg,
          'Remove Bifröst WebDAV server',
        );
        if (!cfg) return;
        const yes = await vscode.window.showWarningMessage(
          `Remove "${cfg.label}"? Stored password will be deleted.`,
          { modal: true },
          'Remove',
        );
        if (yes === 'Remove') {
          await disconnect(cfg, false);
          await removeServer(cfg, ctx.secrets);
          refreshServersView();
        }
      }),
    ),

    vscode.commands.registerCommand(
      'bifrostWebdav.refresh',
      (resourceOrServer?: vscode.Uri | unknown) =>
        runCommand('Refresh Bifröst WebDAV server', async () => {
          const cfg = serverFromArg(resourceOrServer);

          if (cfg) {
            const mountedServer = mounted.get(cfg.label);
            if (mountedServer) mountedServer.fs.invalidate(mountedServer.root);
          } else if (resourceOrServer instanceof vscode.Uri) {
            const label = labelFromUri(resourceOrServer);
            if (label) mounted.get(label)?.fs.invalidate(resourceOrServer);
          } else {
            for (const { fs, root } of mounted.values()) fs.invalidate(root);
          }
          refreshServersView();
          await vscode.commands.executeCommand(
            'workbench.files.action.refreshFilesExplorer',
          );
        }),
    ),
  );

  // Not awaited: a slow or unreachable server must not hold up activation.
  const folderLabels = new Set(
    (vscode.workspace.workspaceFolders ?? []).map((f) => labelFromUri(f.uri)),
  );
  const reconnects = listServers()
    .filter((cfg) => folderLabels.has(cfg.label))
    .map((cfg) => reconnect(ctx, cfg));
  void Promise.all(reconnects).then(() => showPendingConnectNotice(ctx));
}

export function deactivate() {}
