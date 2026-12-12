import { spawn } from 'node:child_process';
import type { McpServerConfig } from './discovery';

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpProbeResult {
  ok: boolean;
  latencyMs: number;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolInfo[];
  estimatedSchemaTokens: number;
  error?: string;
}

export interface McpToolCallResult {
  ok: boolean;
  latencyMs: number;
  result?: unknown;
  estimatedOutputTokens: number;
  error?: string;
}

function estimateTokens(value: unknown): number {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.ceil(serialized.length / 4);
}

function resolveEnvPlaceholders(env?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') merged[k] = v;
  }
  if (!env) return merged;
  for (const [k, v] of Object.entries(env)) {
    merged[k] = v.replace(/\$\{(?:env:)?([A-Za-z0-9_.-]+)\}/g, (_, varName: string) => process.env[varName] ?? '');
  }
  return merged;
}

async function runStdioSession<T>(
  server: McpServerConfig,
  timeoutMs: number,
  action: (rpc: (method: string, params?: unknown) => Promise<unknown>, notify: (method: string, params?: unknown) => void) => Promise<T>
): Promise<T> {
  if (!server.command) {
    throw new Error('Server has no command configured.');
  }

  const child = spawn(server.command, server.args ?? [], {
    env: resolveEnvPlaceholders(server.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buffer = '';
  let stderr = '';
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

  const cleanup = () => {
    for (const [, p] of pending) {
      p.reject(new Error('MCP process closed before responding'));
    }
    pending.clear();
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  };

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const entry = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || 'JSON-RPC error'));
            } else {
              entry.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON log lines printed by server
        }
      }
      newlineIdx = buffer.indexOf('\n');
    }
  });

  const spawnErrorPromise = new Promise<never>((_, reject) => {
    child.on('error', (err) => reject(err));
    child.on('exit', (code) => {
      if (pending.size > 0) {
        reject(new Error(`Server exited with code ${code}${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`));
      }
    });
  });

  const timeoutPromise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', () => clearTimeout(timer));
  });

  const rpc = (method: string, params?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      child.stdin.write(`${payload}\n`);
    });

  const notify = (method: string, params?: unknown) => {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    child.stdin.write(`${payload}\n`);
  };

  try {
    return await Promise.race([action(rpc, notify), spawnErrorPromise, timeoutPromise]);
  } finally {
    cleanup();
  }
}

async function probeHttpServer(server: McpServerConfig, timeoutMs: number): Promise<McpProbeResult> {
  const started = Date.now();
  if (!server.url) {
    return { ok: false, latencyMs: 0, tools: [], estimatedSchemaTokens: 0, error: 'Missing server URL' };
  }
  try {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(server.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-workbench', version: '0.1.0' },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return {
        ok: false,
        latencyMs,
        tools: [],
        estimatedSchemaTokens: 0,
        error: `HTTP ${res.status} ${res.statusText}`,
      };
    }

    const bodyText = await res.text();
    let parsed: { result?: { serverInfo?: { name?: string; version?: string } } } | null = null;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      const dataLine = bodyText.split('\n').find((l) => l.startsWith('data:'));
      if (dataLine) {
        parsed = JSON.parse(dataLine.slice(5).trim());
      }
    }

    return {
      ok: true,
      latencyMs,
      serverInfo: parsed?.result?.serverInfo,
      tools: [],
      estimatedSchemaTokens: 0,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      tools: [],
      estimatedSchemaTokens: 0,
      error: (err as Error)?.message || 'HTTP probe failed',
    };
  }
}

export async function probeMcpServer(server: McpServerConfig, timeoutMs = 8000): Promise<McpProbeResult> {
  if (server.transport === 'http' || server.transport === 'sse') {
    return probeHttpServer(server, timeoutMs);
  }
  if (server.transport !== 'stdio') {
    return {
      ok: false,
      latencyMs: 0,
      tools: [],
      estimatedSchemaTokens: 0,
      error: 'Unsupported or incomplete server configuration.',
    };
  }

  const started = Date.now();
  try {
    return await runStdioSession(server, timeoutMs, async (rpc, notify) => {
      const initResult = (await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcp-workbench', version: '0.1.0' },
      })) as { serverInfo?: { name?: string; version?: string } };

      notify('notifications/initialized');

      let tools: McpToolInfo[] = [];
      try {
        const toolsRes = (await rpc('tools/list', {})) as { tools?: McpToolInfo[] };
        if (Array.isArray(toolsRes?.tools)) {
          tools = toolsRes.tools;
        }
      } catch {
        // Some servers initialize cleanly without exposing tools/list
      }

      return {
        ok: true,
        latencyMs: Date.now() - started,
        serverInfo: initResult?.serverInfo,
        tools,
        estimatedSchemaTokens: estimateTokens(tools),
      };
    });
  } catch (err: unknown) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      tools: [],
      estimatedSchemaTokens: 0,
      error: (err as Error)?.message || 'Stdio handshake failed',
    };
  }
}

export async function callMcpTool(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 10000
): Promise<McpToolCallResult> {
  const started = Date.now();
  if (server.transport !== 'stdio') {
    return {
      ok: false,
      latencyMs: 0,
      estimatedOutputTokens: 0,
      error: 'Interactive tool calls currently require stdio transport.',
    };
  }

  try {
    return await runStdioSession(server, timeoutMs, async (rpc, notify) => {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcp-workbench', version: '0.1.0' },
      });
      notify('notifications/initialized');
      const result = await rpc('tools/call', { name: toolName, arguments: args });
      return {
        ok: true,
        latencyMs: Date.now() - started,
        result,
        estimatedOutputTokens: estimateTokens(result),
      };
    });
  } catch (err: unknown) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      estimatedOutputTokens: 0,
      error: (err as Error)?.message || 'Tool call failed',
    };
  }
}
