import * as vscode from 'vscode';
import { listServers, ServerCfg } from './config';

export interface ServerCommandArg {
  cfg: ServerCfg;
}

export function serverFromArg(arg: unknown): ServerCfg | undefined {
  if (isServerCfg(arg)) return arg;

  if (arg && typeof arg === 'object') {
    const cfg = (arg as Partial<ServerCommandArg>).cfg;
    if (isServerCfg(cfg)) return cfg;
  }

  return undefined;
}

function isServerCfg(value: unknown): value is ServerCfg {
  if (!value || typeof value !== 'object') return false;

  const cfg = value as ServerCfg;
  return (
    typeof cfg.label === 'string' &&
    typeof cfg.baseUrl === 'string' &&
    typeof cfg.rootPath === 'string' &&
    typeof cfg.username === 'string'
  );
}

class ServerTreeItem extends vscode.TreeItem implements ServerCommandArg {
  constructor(
    readonly cfg: ServerCfg,
    connected: boolean,
  ) {
    super(cfg.label, vscode.TreeItemCollapsibleState.None);

    this.id = cfg.label;
    this.description = connected ? 'connected' : 'saved';
    this.contextValue = connected
      ? 'bifrostWebdav.server.connected'
      : 'bifrostWebdav.server.disconnected';
    this.iconPath = new vscode.ThemeIcon(
      connected ? 'database' : 'server-environment',
    );
    this.tooltip = [
      cfg.label,
      cfg.baseUrl,
      `Root path: ${cfg.rootPath}`,
      cfg.username ? `User: ${cfg.username}` : 'Anonymous access',
      connected ? 'Connected in this window' : 'Saved connection',
    ].join('\n');
  }
}

export class ServersView implements vscode.TreeDataProvider<ServerTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    ServerTreeItem | undefined | null | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly isConnected: (cfg: ServerCfg) => boolean) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ServerTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ServerTreeItem): vscode.ProviderResult<ServerTreeItem[]> {
    if (element) return [];

    return listServers().map(
      (cfg) => new ServerTreeItem(cfg, this.isConnected(cfg)),
    );
  }
}
