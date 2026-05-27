import * as vscode from 'vscode';
import { WebDavFs } from './webDavFs';
import { RoutingFs } from './routingFs';
import { serverFromArg, ServersView } from './serversView';
import {
  ServerCfg,
  findServer,
  addServer,
  removeServer,
  ensurePassword,
  promptForNewServer,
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

function connectionHint(error: unknown): string {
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

async function connect(
  ctx: vscode.ExtensionContext,
  cfg: ServerCfg,
  options: ConnectOptions = {},
) {
  const addWorkspaceFolder = options.addWorkspaceFolder ?? true;
  const notify = options.notify ?? true;
  const reveal = options.reveal ?? true;

  const pass = await ensurePassword(ctx.secrets, cfg);
  if (pass === undefined) return;

  const root = rootUriFor(cfg);
  if (mounted.has(cfg.label)) {
    const existing = mounted.get(cfg.label);
    const alreadyInWorkspace = hasWorkspaceFolder(root);
    const message = alreadyInWorkspace
      ? `Already connected to "${cfg.label}".`
      : connectedMessage(cfg, root, alreadyInWorkspace);

    if (notify && addWorkspaceFolder && !alreadyInWorkspace) {
      await savePendingConnectNotice(ctx, {
        label: cfg.label,
        message,
        root: root.toString(),
      });
    }

    try {
      if (addWorkspaceFolder) await addRootToWorkspace(cfg, root);
    } catch (error) {
      await clearPendingConnectNotice(ctx);
      throw error;
    }
    if (existing) await warmRoot(existing.fs, root);

    if (reveal) {
      await revealRoot(root);
      scheduleRevealRoot(root);
    }

    if (notify) {
      await finishConnectNotification(ctx, message, root);
    }
    return;
  }

  const fs = new WebDavFs(cfg.baseUrl, cfg.username, pass);
  try {
    await fs.stat(root);
  } catch (error) {
    throw new Error(
      `Could not connect to "${cfg.label}" at ${cfg.baseUrl} ${root.path}. ${errorMessage(error)}. ${connectionHint(error)}`,
    );
  }

  routingFs.set(cfg.label, fs);

  const alreadyInWorkspace = hasWorkspaceFolder(root);
  const message = connectedMessage(cfg, root, alreadyInWorkspace);
  if (notify && addWorkspaceFolder && !alreadyInWorkspace) {
    await savePendingConnectNotice(ctx, {
      label: cfg.label,
      message,
      root: root.toString(),
    });
  }

  if (addWorkspaceFolder && !alreadyInWorkspace) {
    try {
      await addRootToWorkspace(cfg, root);
    } catch (error) {
      await clearPendingConnectNotice(ctx);
      routingFs.unmount(cfg.label);
      throw error;
    }
  }

  mounted.set(cfg.label, { fs, root });
  await setConnectionContext();
  try {
    await warmRoot(fs, root);
  } catch (error) {
    mounted.delete(cfg.label);
    routingFs.unmount(cfg.label);
    await setConnectionContext();
    await clearPendingConnectNotice(ctx);
    throw error;
  }
  refreshServersView();

  if (reveal) {
    await revealRoot(root);
    scheduleRevealRoot(root);
  }

  if (notify) {
    await finishConnectNotification(ctx, message, root);
  }
}

async function pickServerForCommand(
  arg: unknown,
  prompt: string,
): Promise<ServerCfg | undefined> {
  return serverFromArg(arg) ?? pickServer(prompt);
}

async function pickConnectedServerForCommand(
  arg: unknown,
  prompt: string,
): Promise<ServerCfg | undefined> {
  const serverArg = serverFromArg(arg);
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
  await connect(ctx, cfg, {
    addWorkspaceFolder: false,
    notify: false,
    reveal: false,
  });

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
          await removeServer(cfg.label, ctx.secrets);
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

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const label = labelFromUri(folder.uri);
    if (!label) continue;

    const cfg = findServer(label);
    if (cfg && !mounted.has(label)) {
      try {
        await connect(ctx, cfg, {
          addWorkspaceFolder: false,
          notify: false,
          reveal: false,
        });
      } catch (error) {
        await vscode.window.showWarningMessage(
          `Could not reconnect to "${cfg.label}": ${errorMessage(error)}`,
        );
      }
    }
  }

  await showPendingConnectNotice(ctx);
}

export function deactivate() {}
