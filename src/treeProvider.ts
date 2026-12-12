import * as vscode from 'vscode';
import type { AuditFinding } from './audit';
import type { ConfigSourceResult, McpServerConfig } from './discovery';
import type { McpProbeResult } from './mcpClient';

export type WorkbenchNode = SourceTreeNode | ServerTreeNode | EmptyTreeNode;

export class SourceTreeNode extends vscode.TreeItem {
  constructor(
    public readonly source: ConfigSourceResult,
    public readonly findingsCount: number
  ) {
    super(
      source.sourceLabel,
      source.servers.length > 0
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None
    );
    this.contextValue = 'mcpSource';
    this.tooltip = source.parseError
      ? `${source.configPath}\nError: ${source.parseError}`
      : source.configPath;

    if (source.parseError) {
      this.description = 'Parse Error';
      this.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    } else if (!source.exists) {
      this.description = 'Not found';
      this.iconPath = new vscode.ThemeIcon('circle-outline');
    } else {
      const warnSuffix = findingsCount > 0 ? ` • ${findingsCount} warning(s)` : '';
      this.description = `${source.servers.length} server(s)${warnSuffix}`;
      this.iconPath = new vscode.ThemeIcon('folder');
    }
  }
}

export class ServerTreeNode extends vscode.TreeItem {
  constructor(
    public readonly server: McpServerConfig,
    public readonly findings: AuditFinding[],
    public readonly probe?: McpProbeResult
  ) {
    super(server.name, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'mcpServer';

    const parts: string[] = [server.transport.toUpperCase()];
    if (probe) {
      parts.push(
        probe.ok
          ? `${probe.tools.length} tools (${probe.latencyMs}ms)`
          : 'Probe failed'
      );
    }
    if (findings.length > 0) {
      parts.push(`${findings.length} security warning(s)`);
    }
    this.description = parts.join(' • ');

    const tooltipLines = [
      `${server.name} (${server.sourceLabel})`,
      `Transport: ${server.transport}`,
      server.command ? `Command: ${server.command} ${(server.args ?? []).join(' ')}` : undefined,
      server.url ? `URL: ${server.url}` : undefined,
      probe?.ok
        ? `Last probe: OK (${probe.tools.length} tools, ~${probe.estimatedSchemaTokens} schema tokens, ${probe.latencyMs}ms)`
        : probe?.error
          ? `Last probe failed: ${probe.error}`
          : undefined,
      ...findings.map((f) => `[${f.severity.toUpperCase()}] ${f.message}`),
    ].filter(Boolean);
    this.tooltip = tooltipLines.join('\n');

    if (findings.some((f) => f.severity === 'critical')) {
      this.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
    } else if (probe?.ok) {
      this.iconPath = new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
    } else if (probe && !probe.ok) {
      this.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    } else {
      this.iconPath = new vscode.ThemeIcon(server.transport === 'stdio' ? 'terminal' : 'globe');
    }
  }
}

export class EmptyTreeNode extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'mcpEmpty';
    this.iconPath = new vscode.ThemeIcon('info');
  }
}

export class McpWorkbenchTreeProvider implements vscode.TreeDataProvider<WorkbenchNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<WorkbenchNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private sources: ConfigSourceResult[] = [];
  private findingsByServer = new Map<string, AuditFinding[]>();
  private probesByServer = new Map<string, McpProbeResult>();

  update(
    sources: ConfigSourceResult[],
    findingsByServer: Map<string, AuditFinding[]>,
    probesByServer: Map<string, McpProbeResult>
  ): void {
    this.sources = sources;
    this.findingsByServer = findingsByServer;
    this.probesByServer = probesByServer;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: WorkbenchNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: WorkbenchNode): WorkbenchNode[] {
    if (!element) {
      const existing = this.sources.filter((s) => s.exists);
      if (existing.length === 0) {
        return [new EmptyTreeNode('No MCP config files found on this machine yet.')];
      }
      return existing.map((s) => {
        const count = s.servers.reduce(
          (acc, srv) => acc + (this.findingsByServer.get(srv.id)?.length ?? 0),
          0
        );
        return new SourceTreeNode(s, count);
      });
    }

    if (element instanceof SourceTreeNode) {
      if (element.source.servers.length === 0) {
        return [new EmptyTreeNode(element.source.parseError || 'No servers configured in this file.')];
      }
      return element.source.servers.map(
        (srv) =>
          new ServerTreeNode(
            srv,
            this.findingsByServer.get(srv.id) ?? [],
            this.probesByServer.get(srv.id)
          )
      );
    }

    return [];
  }
}
