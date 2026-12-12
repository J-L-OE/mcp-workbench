import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export type TransportType = 'stdio' | 'http' | 'sse' | 'unknown';

export interface McpServerConfig {
  id: string;
  name: string;
  sourceLabel: string;
  configPath: string;
  rootKey: 'mcpServers' | 'servers';
  transport: TransportType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface ConfigSourceResult {
  sourceLabel: string;
  configPath: string;
  exists: boolean;
  parseError?: string;
  servers: McpServerConfig[];
}

export interface IdeTargetLocation {
  sourceLabel: string;
  configPath: string;
  rootKey: 'mcpServers' | 'servers';
}

export function getDefaultIdeTargets(
  workspaceRoots: string[] = [],
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): IdeTargetLocation[] {
  const targets: IdeTargetLocation[] = [];

  for (const root of workspaceRoots) {
    targets.push(
      { sourceLabel: `Workspace VS Code (${path.basename(root)})`, configPath: path.join(root, '.vscode', 'mcp.json'), rootKey: 'servers' },
      { sourceLabel: `Workspace .mcp.json (${path.basename(root)})`, configPath: path.join(root, '.mcp.json'), rootKey: 'mcpServers' },
      { sourceLabel: `Workspace Cursor (${path.basename(root)})`, configPath: path.join(root, '.cursor', 'mcp.json'), rootKey: 'mcpServers' }
    );
  }

  let vsCodeUserDir: string;
  let claudeDesktopPath: string;
  if (platform === 'darwin') {
    vsCodeUserDir = path.join(homeDir, 'Library', 'Application Support', 'Code', 'User');
    claudeDesktopPath = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  } else if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    vsCodeUserDir = path.join(appData, 'Code', 'User');
    claudeDesktopPath = path.join(appData, 'Claude', 'claude_desktop_config.json');
  } else {
    vsCodeUserDir = path.join(homeDir, '.config', 'Code', 'User');
    claudeDesktopPath = path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
  }

  targets.push(
    { sourceLabel: 'Global VS Code', configPath: path.join(vsCodeUserDir, 'mcp.json'), rootKey: 'servers' },
    { sourceLabel: 'Claude Desktop', configPath: claudeDesktopPath, rootKey: 'mcpServers' },
    { sourceLabel: 'Claude Code', configPath: path.join(homeDir, '.claude.json'), rootKey: 'mcpServers' },
    { sourceLabel: 'Cursor (Global)', configPath: path.join(homeDir, '.cursor', 'mcp.json'), rootKey: 'mcpServers' },
    { sourceLabel: 'Windsurf', configPath: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'), rootKey: 'mcpServers' },
    { sourceLabel: 'Antigravity', configPath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), rootKey: 'mcpServers' }
  );

  return targets;
}

function inferTransport(raw: Record<string, unknown>): TransportType {
  if (typeof raw.type === 'string') {
    const t = raw.type.toLowerCase();
    if (t === 'stdio') return 'stdio';
    if (t === 'sse') return 'sse';
    if (t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http';
  }
  if (typeof raw.command === 'string' && raw.command.trim()) return 'stdio';
  if (typeof raw.url === 'string' && raw.url.trim()) {
    return raw.url.toLowerCase().includes('/sse') ? 'sse' : 'http';
  }
  return 'unknown';
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function parseConfigFile(target: IdeTargetLocation): Promise<ConfigSourceResult> {
  let content: string;
  try {
    content = await fs.readFile(target.configPath, 'utf8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { sourceLabel: target.sourceLabel, configPath: target.configPath, exists: false, servers: [] };
    }
    return {
      sourceLabel: target.sourceLabel,
      configPath: target.configPath,
      exists: true,
      parseError: (err as Error)?.message || 'Unable to read file',
      servers: [],
    };
  }

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(content) as Record<string, unknown>;
  } catch (err: unknown) {
    return {
      sourceLabel: target.sourceLabel,
      configPath: target.configPath,
      exists: true,
      parseError: `Invalid JSON: ${(err as Error)?.message || 'parse error'}`,
      servers: [],
    };
  }

  const rootKey: 'mcpServers' | 'servers' =
    json.servers && typeof json.servers === 'object' && !Array.isArray(json.servers)
      ? 'servers'
      : 'mcpServers';

  const container = json[rootKey];
  if (!container || typeof container !== 'object' || Array.isArray(container)) {
    return { sourceLabel: target.sourceLabel, configPath: target.configPath, exists: true, servers: [] };
  }

  const servers: McpServerConfig[] = [];
  for (const [name, entry] of Object.entries(container as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    servers.push({
      id: `${target.configPath}::${name}`,
      name,
      sourceLabel: target.sourceLabel,
      configPath: target.configPath,
      rootKey,
      transport: inferTransport(raw),
      command: typeof raw.command === 'string' ? raw.command : undefined,
      args: Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : undefined,
      env: toStringRecord(raw.env),
      url: typeof raw.url === 'string' ? raw.url : undefined,
      headers: toStringRecord(raw.headers),
      raw,
    });
  }

  return {
    sourceLabel: target.sourceLabel,
    configPath: target.configPath,
    exists: true,
    servers,
  };
}

export async function discoverAllMcpConfigs(targets: IdeTargetLocation[]): Promise<ConfigSourceResult[]> {
  return Promise.all(targets.map((t) => parseConfigFile(t)));
}
