import * as vscode from 'vscode';
import { baseUrlProblem, isUnencryptedRemote } from './serverUrl';

export interface ServerCfg {
  label: string;
  baseUrl: string;
  rootPath: string;
  username: string;
  /** The user agreed to send the password over plain http:// to this server. */
  allowInsecureHttp?: boolean;
}

const SECTION = 'bifrostWebdav';
const KEY_SERVERS = 'servers';
const SECRET_PREFIX = 'bifrost-webdav.pass.v2.';
/** Version 1.0.0 stored passwords by label only. */
const LEGACY_SECRET_PREFIX = 'bifrost-webdav.pass.';
const SCHEME = 'bifrost-webdav';
const ENCODED_LABEL_PREFIX = 'x';
const READABLE_AUTHORITY_RE = /^[A-Za-z0-9._~-]+(?::[0-9]+)?$/;

function savedServers(): ServerCfg[] {
  const servers = vscode.workspace
    .getConfiguration(SECTION)
    .get<ServerCfg[]>(KEY_SERVERS);
  return Array.isArray(servers) ? servers : [];
}

/** Saved servers, without entries that were broken by editing settings.json. */
export function listServers(): ServerCfg[] {
  return savedServers().filter(isServerCfg);
}

export function isServerCfg(value: unknown): value is ServerCfg {
  if (!value || typeof value !== 'object') return false;

  const cfg = value as ServerCfg;
  return (
    typeof cfg.label === 'string' &&
    typeof cfg.baseUrl === 'string' &&
    typeof cfg.rootPath === 'string' &&
    typeof cfg.username === 'string'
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
  if (isLabelTaken(cfg.label)) {
    throw new Error(`A server with label "${cfg.label}" already exists.`);
  }
  await saveServers([...savedServers(), cfg]);
}

/** Labels end up in URIs, where VS Code does not preserve upper case. */
function isLabelTaken(label: string): boolean {
  return listServers().some((s) => s.label.toLowerCase() === label.toLowerCase());
}

export async function updateServer(
  label: string,
  patch: Partial<ServerCfg>,
): Promise<void> {
  await saveServers(
    savedServers().map((s) => (s?.label === label ? { ...s, ...patch } : s)),
  );
}

export async function removeServer(
  cfg: ServerCfg,
  secrets: vscode.SecretStorage,
): Promise<void> {
  await saveServers(savedServers().filter((s) => s?.label !== cfg.label));
  await secrets.delete(secretKey(cfg));
  await secrets.delete(LEGACY_SECRET_PREFIX + cfg.label);
}

/**
 * The key includes the origin and username, so that a password is never sent to
 * another server because a label was reused or the base URL was changed.
 */
function secretKey(cfg: ServerCfg): string {
  const { origin } = new URL(cfg.baseUrl);
  return SECRET_PREFIX + JSON.stringify([origin, cfg.username, cfg.label]);
}

export async function getPassword(
  secrets: vscode.SecretStorage,
  cfg: ServerCfg,
): Promise<string | undefined> {
  const password = await secrets.get(secretKey(cfg));
  if (password !== undefined) return password;

  const legacyKey = LEGACY_SECRET_PREFIX + cfg.label;
  const legacy = await secrets.get(legacyKey);
  if (legacy === undefined) return undefined;

  await setPassword(secrets, cfg, legacy);
  await secrets.delete(legacyKey);
  return legacy;
}

export async function setPassword(
  secrets: vscode.SecretStorage,
  cfg: ServerCfg,
  password: string,
): Promise<void> {
  await secrets.store(secretKey(cfg), password);
}

// ---------------------------------------------------------------------------
// Interactive helpers (used by commands)
// ---------------------------------------------------------------------------

export async function promptForPassword(
  cfg: ServerCfg,
  previousRejected: boolean,
): Promise<string | undefined> {
  const prefix = previousRejected
    ? 'The server rejected the username or password. '
    : '';
  return vscode.window.showInputBox({
    prompt: `${prefix}Password for ${cfg.username}@${cfg.label}. Leave empty for passwordless access.`,
    password: true,
    ignoreFocusOut: true,
  });
}

/** Asks before a password is sent over plain http://, and remembers a yes. */
export async function confirmInsecureHttp(cfg: ServerCfg): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `Send the password for "${cfg.label}" without encryption?`,
    {
      modal: true,
      detail: `${cfg.baseUrl} uses http://. Anyone on the network path can read the password and your files. Use https:// if the server supports it.`,
    },
    'Connect Anyway',
  );
  if (choice !== 'Connect Anyway') return false;

  await updateServer(cfg.label, { allowInsecureHttp: true });
  return true;
}

export function needsInsecureHttpConsent(cfg: ServerCfg): boolean {
  return (
    cfg.username !== '' &&
    cfg.allowInsecureHttp !== true &&
    isUnencryptedRemote(cfg.baseUrl)
  );
}

export async function promptForNewServer(): Promise<ServerCfg | undefined> {
  const baseUrl = await vscode.window.showInputBox({
    prompt: 'WebDAV base URL',
    placeHolder: 'https://webdav.example.org/remote.php/dav/files/alice',
    ignoreFocusOut: true,
    validateInput: (v) => {
      const problem = baseUrlProblem(v);
      if (problem) return problem;
      if (isUnencryptedRemote(v)) {
        return {
          message: 'HTTP sends passwords in clear text. Prefer HTTPS.',
          severity: vscode.InputBoxValidationSeverity.Warning,
        };
      }
      return null;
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

  const label = await vscode.window.showInputBox({
    prompt: 'Label (shown in the Explorer)',
    value: defaultLabel,
    ignoreFocusOut: true,
    validateInput: (v) => {
      const trimmed = v.trim();
      if (!trimmed) return 'Label cannot be empty';
      if (isLabelTaken(trimmed)) return 'A server with this label already exists';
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
  if (isReadableAuthority(label) && !isEncodedAuthority(label)) {
    // VS Code lower-cases authorities when it saves a URI. That is reversible
    // through the saved servers unless two labels differ only in case.
    const lower = label.toLowerCase();
    const ambiguous = listServers().some(
      (s) => s.label !== label && s.label.toLowerCase() === lower,
    );
    if (!ambiguous && !isEncodedAuthority(lower)) return lower;
  }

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
  if (uri.scheme !== SCHEME) return undefined;

  const label = labelFromAuthority(uri.authority);
  if (label === undefined || findServer(label)) return label;

  const matches = listServers().filter(
    (s) => s.label.toLowerCase() === label.toLowerCase(),
  );
  return matches.length === 1 ? matches[0].label : label;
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
