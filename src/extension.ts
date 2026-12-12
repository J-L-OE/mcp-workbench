import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { auditMcpServer, extractSecretsFromConfigText, type AuditFinding } from './audit';
import {
  discoverAllMcpConfigs,
  getDefaultIdeTargets,
  type ConfigSourceResult,
  type McpServerConfig,
} from './discovery';
import { LicenseManager } from './license';
import { probeMcpServer, type McpProbeResult } from './mcpClient';
import { openToolPlaygroundPanel } from './playgroundPanel';
import { McpWorkbenchTreeProvider, ServerTreeNode, SourceTreeNode } from './treeProvider';

export function activate(context: vscode.ExtensionContext): void {
  const treeProvider = new McpWorkbenchTreeProvider();
  const licenseManager = new LicenseManager(context);
  const outputChannel = vscode.window.createOutputChannel('MCP Workbench');
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'mcpWorkbench.runSecurityAudit';

  let lastSources: ConfigSourceResult[] = [];
  let lastFindings: AuditFinding[] = [];
  const probesByServer = new Map<string, McpProbeResult>();

  const getProbeTimeout = () =>
    vscode.workspace.getConfiguration('mcpWorkbench').get<number>('probeTimeoutMs', 8000);

  async function refreshAll(): Promise<void> {
    const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const targets = getDefaultIdeTargets(workspaceRoots);
    lastSources = await discoverAllMcpConfigs(targets);

    const findingsByServer = new Map<string, AuditFinding[]>();
    lastFindings = [];

    for (const src of lastSources) {
      for (const srv of src.servers) {
        const srvFindings = auditMcpServer(srv);
        if (srvFindings.length > 0) {
          findingsByServer.set(srv.id, srvFindings);
          lastFindings.push(...srvFindings);
        }
      }
    }

    const totalServers = lastSources.reduce((acc, s) => acc + s.servers.length, 0);
    statusBar.text =
      lastFindings.length > 0
        ? `$(shield) MCP: ${totalServers} | $(warning) ${lastFindings.length}`
        : `$(plug) MCP: ${totalServers}`;
    statusBar.tooltip = 'Click to view MCP Workbench security & config audit';
    statusBar.show();

    treeProvider.update(lastSources, findingsByServer, probesByServer);
  }

  async function pickServer(node?: ServerTreeNode): Promise<McpServerConfig | undefined> {
    if (node instanceof ServerTreeNode) return node.server;
    const allServers = lastSources.flatMap((s) => s.servers);
    if (allServers.length === 0) {
      vscode.window.showInformationMessage('No MCP servers discovered yet.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      allServers.map((s) => ({
        label: s.name,
        description: `${s.sourceLabel} (${s.transport})`,
        server: s,
      })),
      { placeHolder: 'Select an MCP server' }
    );
    return picked?.server;
  }

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('mcpWorkbench.servers', treeProvider),
    outputChannel,
    statusBar,
    vscode.commands.registerCommand('mcpWorkbench.refresh', refreshAll),
    vscode.commands.registerCommand('mcpWorkbench.openConfigFile', async (node?: SourceTreeNode | ServerTreeNode) => {
      const targetPath =
        node instanceof SourceTreeNode
          ? node.source.configPath
          : node instanceof ServerTreeNode
            ? node.server.configPath
            : undefined;
      if (!targetPath) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      await vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('mcpWorkbench.testServer', async (node?: ServerTreeNode) => {
      const server = await pickServer(node);
      if (!server) return;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Testing MCP server "${server.name}"...`,
          cancellable: false,
        },
        async () => {
          const probe = await probeMcpServer(server, getProbeTimeout());
          probesByServer.set(server.id, probe);
          await refreshAll();
          if (probe.ok) {
            vscode.window.showInformationMessage(
              `MCP "${server.name}" OK: ${probe.tools.length} tool(s), ~${probe.estimatedSchemaTokens} schema tokens (${probe.latencyMs}ms).`
            );
          } else {
            vscode.window.showErrorMessage(`MCP "${server.name}" failed: ${probe.error}`);
          }
        }
      );
    }),
    vscode.commands.registerCommand('mcpWorkbench.runSecurityAudit', async () => {
      await refreshAll();
      outputChannel.clear();
      outputChannel.appendLine('=== MCP Workbench Security & Config Audit ===');
      outputChannel.appendLine(`Scanned ${lastSources.filter((s) => s.exists).length} config file(s).`);
      if (lastFindings.length === 0) {
        outputChannel.appendLine('No hardcoded secrets or schema warnings found.');
      } else {
        for (const f of lastFindings) {
          outputChannel.appendLine(
            `[${f.severity.toUpperCase()}] ${f.sourceLabel} -> ${f.serverName} (${f.fieldPath}): ${f.message}`
          );
        }
      }
      outputChannel.show(true);
    }),
    vscode.commands.registerCommand('mcpWorkbench.activateLicense', async () => {
      await licenseManager.promptAndActivate();
    }),
    vscode.commands.registerCommand('mcpWorkbench.openPlayground', async (node?: ServerTreeNode) => {
      if (!(await licenseManager.ensureProOrPromptUpgrade('Interactive Tool Playground'))) return;
      const server = await pickServer(node);
      if (!server) return;
      const cached = probesByServer.get(server.id)?.tools;
      await openToolPlaygroundPanel(server, cached, getProbeTimeout());
    }),
    vscode.commands.registerCommand('mcpWorkbench.syncServerToIde', async (node?: ServerTreeNode) => {
      if (!(await licenseManager.ensureProOrPromptUpgrade('Cross-IDE MCP Server Sync'))) return;
      const server = await pickServer(node);
      if (!server) return;

      const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      const targets = getDefaultIdeTargets(workspaceRoots).filter(
        (t) => t.configPath !== server.configPath
      );
      const picked = await vscode.window.showQuickPick(
        targets.map((t) => ({ label: t.sourceLabel, description: t.configPath, target: t })),
        { placeHolder: `Sync "${server.name}" to which IDE config?` }
      );
      if (!picked) return;

      let existingJson: Record<string, unknown> = {};
      try {
        const raw = await fs.readFile(picked.target.configPath, 'utf8');
        existingJson = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        await fs.mkdir(path.dirname(picked.target.configPath), { recursive: true });
      }

      const targetRootKey =
        existingJson.servers && typeof existingJson.servers === 'object'
          ? 'servers'
          : existingJson.mcpServers && typeof existingJson.mcpServers === 'object'
            ? 'mcpServers'
            : picked.target.rootKey;

      const section = (existingJson[targetRootKey] as Record<string, unknown>) ?? {};
      section[server.name] = server.raw;
      existingJson[targetRootKey] = section;

      await fs.writeFile(picked.target.configPath, `${JSON.stringify(existingJson, null, 2)}\n`, 'utf8');
      await refreshAll();
      vscode.window.showInformationMessage(`Synced "${server.name}" to ${picked.label}.`);
    }),
    vscode.commands.registerCommand('mcpWorkbench.extractSecretsToEnv', async (node?: ServerTreeNode) => {
      if (!(await licenseManager.ensureProOrPromptUpgrade('One-Click Secret-to-.env Extraction'))) return;
      const server = await pickServer(node);
      if (!server) return;

      const rawText = await fs.readFile(server.configPath, 'utf8');
      const result = extractSecretsFromConfigText(rawText, server.name);
      if (result.replacedCount === 0) {
        vscode.window.showInformationMessage(`No hardcoded secrets detected in "${server.name}".`);
        return;
      }

      const envPath = path.join(path.dirname(server.configPath), '.env');
      let existingEnv = '';
      try {
        existingEnv = await fs.readFile(envPath, 'utf8');
      } catch {
        // create new .env
      }

      const linesToAppend = result.envEntries
        .filter((e) => !existingEnv.includes(`${e.key}=`))
        .map((e) => `${e.key}=${e.value}`);
      const nextEnv =
        existingEnv +
        (existingEnv && !existingEnv.endsWith('\n') ? '\n' : '') +
        linesToAppend.join('\n') +
        (linesToAppend.length > 0 ? '\n' : '');

      await fs.writeFile(envPath, nextEnv, { encoding: 'utf8', mode: 0o600 });
      await fs.writeFile(server.configPath, result.updatedJsonText, 'utf8');
      await refreshAll();
      vscode.window.showInformationMessage(
        `Extracted ${result.replacedCount} secret(s) from "${server.name}" into ${envPath}.`
      );
    })
  );

  void refreshAll();
}

export function deactivate(): void {
  // No persistent background handles to clean up
}
