import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { McpServerConfig } from './discovery';
import { callMcpTool, probeMcpServer, type McpToolInfo } from './mcpClient';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function openToolPlaygroundPanel(
  server: McpServerConfig,
  cachedTools: McpToolInfo[] | undefined,
  timeoutMs: number
): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    'mcpWorkbenchPlayground',
    `MCP Playground: ${server.name}`,
    vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  let tools = cachedTools ?? [];
  if (tools.length === 0) {
    const probe = await probeMcpServer(server, timeoutMs);
    if (probe.ok) {
      tools = probe.tools;
    }
  }

  const nonce = crypto.randomBytes(16).toString('hex');
  panel.webview.html = renderHtml(panel.webview, nonce, server, tools);

  panel.webview.onDidReceiveMessage(async (msg: { type: string; toolName?: string; argsJson?: string }) => {
    if (msg.type === 'refreshTools') {
      const probe = await probeMcpServer(server, timeoutMs);
      panel.webview.postMessage({
        type: 'toolsLoaded',
        ok: probe.ok,
        tools: probe.tools,
        latencyMs: probe.latencyMs,
        estimatedSchemaTokens: probe.estimatedSchemaTokens,
        error: probe.error,
      });
      return;
    }

    if (msg.type === 'runTool' && msg.toolName) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = msg.argsJson?.trim() ? (JSON.parse(msg.argsJson) as Record<string, unknown>) : {};
      } catch (err: unknown) {
        panel.webview.postMessage({
          type: 'toolResult',
          ok: false,
          latencyMs: 0,
          estimatedOutputTokens: 0,
          error: `Invalid JSON arguments: ${(err as Error)?.message}`,
        });
        return;
      }

      const res = await callMcpTool(server, msg.toolName, parsedArgs, timeoutMs);
      panel.webview.postMessage({
        type: 'toolResult',
        ...res,
      });
    }
  });
}

function renderHtml(
  webview: vscode.Webview,
  nonce: string,
  server: McpServerConfig,
  tools: McpToolInfo[]
): string {
  const toolsJson = JSON.stringify(tools).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MCP Playground</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
    h2 { margin-top: 0; }
    .meta { color: var(--vscode-descriptionForeground); margin-bottom: 16px; font-size: 12px; }
    .row { display: flex; gap: 12px; margin-bottom: 12px; align-items: center; }
    select, textarea, button { font-family: inherit; font-size: 13px; }
    select, textarea { width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 8px; border-radius: 4px; box-sizing: border-box; }
    textarea { min-height: 120px; font-family: var(--vscode-editor-font-family); }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 8px 14px; border-radius: 4px; cursor: pointer; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    pre { background: var(--vscode-textBlockQuote-background); padding: 12px; border-radius: 4px; overflow-x: auto; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 10px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); font-size: 11px; margin-right: 6px; }
  </style>
</head>
<body>
  <h2>MCP Tool Playground — ${escapeHtml(server.name)}</h2>
  <div class="meta">Source: ${escapeHtml(server.sourceLabel)} | Transport: ${escapeHtml(server.transport)}</div>

  <div class="row">
    <select id="toolSelect"></select>
    <button class="secondary" id="refreshBtn">Reload Tools</button>
  </div>
  <div id="toolDesc" class="meta"></div>

  <label for="argsInput"><strong>Arguments (JSON):</strong></label>
  <textarea id="argsInput">{}</textarea>

  <div class="row" style="margin-top:12px;">
    <button id="runBtn">Run Tool</button>
    <span id="metrics"></span>
  </div>

  <h3>Result</h3>
  <pre id="output">Select a tool and click "Run Tool".</pre>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let tools = ${toolsJson};
    const toolSelect = document.getElementById('toolSelect');
    const toolDesc = document.getElementById('toolDesc');
    const argsInput = document.getElementById('argsInput');
    const output = document.getElementById('output');
    const metrics = document.getElementById('metrics');

    function populateTools() {
      toolSelect.innerHTML = '';
      if (!tools.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No tools found (click Reload Tools)';
        toolSelect.appendChild(opt);
        toolDesc.textContent = '';
        return;
      }
      for (const t of tools) {
        const opt = document.createElement('option');
        opt.value = t.name;
        opt.textContent = t.name;
        toolSelect.appendChild(opt);
      }
      updateSelectedTool();
    }

    function updateSelectedTool() {
      const selected = tools.find(t => t.name === toolSelect.value);
      toolDesc.textContent = selected?.description || 'No description provided.';
      const props = selected?.inputSchema?.properties;
      if (props && typeof props === 'object') {
        const template = {};
        for (const key of Object.keys(props)) {
          template[key] = '';
        }
        argsInput.value = JSON.stringify(template, null, 2);
      } else {
        argsInput.value = '{}';
      }
    }

    toolSelect.addEventListener('change', updateSelectedTool);
    document.getElementById('refreshBtn').addEventListener('click', () => {
      output.textContent = 'Probing server...';
      vscode.postMessage({ type: 'refreshTools' });
    });
    document.getElementById('runBtn').addEventListener('click', () => {
      if (!toolSelect.value) return;
      output.textContent = 'Running ' + toolSelect.value + '...';
      metrics.innerHTML = '';
      vscode.postMessage({ type: 'runTool', toolName: toolSelect.value, argsJson: argsInput.value });
    });

    window.addEventListener('message', event => {
      const msg = event.data;
      if (msg.type === 'toolsLoaded') {
        tools = msg.tools || [];
        populateTools();
        output.textContent = msg.ok
          ? 'Loaded ' + tools.length + ' tools in ' + msg.latencyMs + 'ms (~' + msg.estimatedSchemaTokens + ' schema tokens).'
          : 'Error: ' + msg.error;
      } else if (msg.type === 'toolResult') {
        metrics.innerHTML =
          '<span class="badge">' + msg.latencyMs + ' ms</span>' +
          '<span class="badge">~' + msg.estimatedOutputTokens + ' output tokens</span>';
        output.textContent = msg.ok ? JSON.stringify(msg.result, null, 2) : 'Error: ' + msg.error;
      }
    });

    populateTools();
  </script>
</body>
</html>`;
}
