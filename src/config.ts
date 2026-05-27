import * as vscode from 'vscode';

export interface ServerCfg {
  label: string;
  baseUrl: string;
  rootPath: string;
  username: string;
}

const SECTION = 'bifrostWebdav';
const KEY_SERVERS = 'servers';
const SECRET_PREFIX = 'bifrost-webdav.pass.';
const SCHEME = 'bifrost-webdav';
const ENCODED_LABEL_PREFIX = 'x';
const READABLE_AUTHORITY_RE = /^[A-Za-z0-9._~-]+(?::[0-9]+)?$/;

export function listServers(): ServerCfg[] {
  return (
    vscode.workspace
      .getConfiguration(SECTION)
      .get<ServerCfg[]>(KEY_SERVERS) ?? []
  );
}

async function saveServers(servers: ServerCfg[]): Promise<void> {
  await vscode.workspace
    .getConfiguration(SECTION)
    .update(KEY_SERVERS, servers, vscode.ConfigurationTarget.Global);
}

export function findServer(label: string): ServerCfg | undefined {
  return listServers().find((s) => s.label === label);
}

export async function addServer(cfg: ServerCfg): Promise<void> {
  const servers = listServers();
  if (servers.some((s) => s.label === cfg.label)) {
    throw new Error(`A server with label "${cfg.label}" already exists.`);
  }
  await saveServers([...servers, cfg]);
}

export async function updateServer(
  label: string,
  patch: Partial<ServerCfg>,
): Promise<void> {
  const servers = listServers();
  const idx = servers.findIndex((s) => s.label === label);
  if (idx === -1) throw new Error(`No server with label "${label}".`);
  servers[idx] = { ...servers[idx], ...patch };
  await saveServers(servers);
}

export async function removeServer(
  label: string,
  secrets: vscode.SecretStorage,
): Promise<void> {
  const servers = listServers().filter((s) => s.label !== label);
  await saveServers(servers);
  await secrets.delete(SECRET_PREFIX + label);
}

export async function getPassword(
  secrets: vscode.SecretStorage,
  label: string,
): Promise<string | undefined> {
  return secrets.get(SECRET_PREFIX + label);
}

export async function setPassword(
  secrets: vscode.SecretStorage,
  label: string,
  password: string,
): Promise<void> {
  await secrets.store(SECRET_PREFIX + label, password);
}

export async function deletePassword(
  secrets: vscode.SecretStorage,
  label: string,
): Promise<void> {
  await secrets.delete(SECRET_PREFIX + label);
}

export async function ensurePassword(
  secrets: vscode.SecretStorage,
  cfg: ServerCfg,
): Promise<string | undefined> {
  if (!cfg.username.trim()) return '';

  const existing = await getPassword(secrets, cfg.label);
  if (existing !== undefined) return existing;

  const entered = await vscode.window.showInputBox({
    prompt: `Password for ${cfg.username}@${cfg.label}. Leave empty for passwordless access.`,
    password: true,
    ignoreFocusOut: true,
  });
  if (entered === undefined) return undefined;

  await setPassword(secrets, cfg.label, entered);
  return entered;
}

// ---------------------------------------------------------------------------
// Interactive helpers (used by commands)
// ---------------------------------------------------------------------------

export async function promptForNewServer(): Promise<ServerCfg | undefined> {
  const baseUrl = await vscode.window.showInputBox({
    prompt: 'WebDAV base URL',
    placeHolder: 'https://webdav.example.org/remote.php/dav/files/alice',
    ignoreFocusOut: true,
    validateInput: (v) => {
      try {
        const u = new URL(v);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
          return 'URL must start with http:// or https://';
        }
        if (u.protocol === 'http:') {
          return {
            message: 'HTTP sends passwords in clear text. Prefer HTTPS.',
            severity: vscode.InputBoxValidationSeverity.Warning,
          };
        }
        return null;
      } catch {
        return 'Not a valid URL';
      }
    },
  });
  if (!baseUrl) return undefined;

  const rootPath = await vscode.window.showInputBox({
    prompt: 'Remote path to open',
    placeHolder: '/ or /db',
    value: '/',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const trimmed = v.trim();
      if (
        v.includes(String.fromCharCode(10)) ||
        v.includes(String.fromCharCode(13))
      ) {
        return 'Path cannot contain line breaks';
      }
      if (/[?#]/.test(trimmed)) {
        return 'Path cannot contain query strings or fragments';
      }
      if (trimmed && !trimmed.startsWith('/')) {
        return 'Path must start with /';
      }
      return null;
    },
  });
  if (rootPath === undefined) return undefined;

  const username = await vscode.window.showInputBox({
    prompt: 'Username. Leave empty for anonymous access.',
    placeHolder: 'Leave empty for anonymous access',
    ignoreFocusOut: true,
  });
  if (username === undefined) return undefined;

  const defaultLabel = (() => {
    try {
      return new URL(baseUrl).host;
    } catch {
      return baseUrl;
    }
  })();

  const taken = new Set(listServers().map((s) => s.label));
  const label = await vscode.window.showInputBox({
    prompt: 'Label (shown in the Explorer)',
    value: defaultLabel,
    ignoreFocusOut: true,
    validateInput: (v) => {
      const trimmed = v.trim();
      if (!trimmed) return 'Label cannot be empty';
      if (taken.has(trimmed)) return 'A server with this label already exists';
      if (
        v.includes(String.fromCharCode(10)) ||
        v.includes(String.fromCharCode(13))
      ) {
        return 'Label cannot contain line breaks';
      }
      return null;
    },
  });
  if (!label) return undefined;

  return {
    label: label.trim(),
    baseUrl: baseUrl.trim(),
    rootPath: normalizeRootPath(rootPath),
    username: username.trim(),
  };
}

export async function pickServer(
  prompt = 'Select a Bifröst WebDAV server',
): Promise<ServerCfg | undefined> {
  const servers = listServers();
  if (servers.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      'No Bifröst WebDAV servers configured yet.',
      'Add server',
    );
    if (choice === 'Add server') {
      await vscode.commands.executeCommand('bifrostWebdav.addServer');
    }
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    servers.map((s) => ({
      label: s.label,
      description: `${s.username || 'anonymous'}@${s.baseUrl} ${normalizeRootPath(s.rootPath)}`,
      cfg: s,
    })),
    { placeHolder: prompt, ignoreFocusOut: true },
  );
  return picked?.cfg;
}

export function schemeFor(): string {
  return SCHEME;
}

export function authorityFor(label: string): string {
  if (isReadableAuthority(label) && !isEncodedAuthority(label)) return label;

  const bytes = new TextEncoder().encode(label);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return `${ENCODED_LABEL_PREFIX}${hex.join('')}`;
}

function isReadableAuthority(label: string): boolean {
  return READABLE_AUTHORITY_RE.test(label);
}

function isEncodedAuthority(authority: string): boolean {
  if (!authority.startsWith(ENCODED_LABEL_PREFIX)) return false;

  const hex = authority.slice(ENCODED_LABEL_PREFIX.length);
  return hex.length > 0 && hex.length % 2 === 0 && /^[\da-f]+$/i.test(hex);
}

function decodeLabel(payload: string): string | undefined {
  if (isEncodedAuthority(payload)) {
    const hex = payload.slice(ENCODED_LABEL_PREFIX.length);
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return new TextDecoder().decode(bytes);
  }

  try {
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

export function labelFromAuthority(authority: string): string | undefined {
  return decodeLabel(authority);
}

export function labelFromUri(uri: vscode.Uri): string | undefined {
  return uri.scheme === SCHEME ? labelFromAuthority(uri.authority) : undefined;
}

export function normalizeRootPath(rootPath: string | undefined): string {
  const trimmed = (rootPath ?? '/').trim();
  if (!trimmed) return '/';

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, '') || '/';
}

export function rootUriFor(cfg: ServerCfg): vscode.Uri {
  return vscode.Uri.from({
    scheme: SCHEME,
    authority: authorityFor(cfg.label),
    path: normalizeRootPath(cfg.rootPath),
  });
}
