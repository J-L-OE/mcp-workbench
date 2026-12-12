import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import esbuild from 'esbuild';

// Bundle pure non-vscode modules to a temp test bundle so we test exact TypeScript sources cleanly
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-workbench-test-'));

await esbuild.build({
  entryPoints: ['src/discovery.ts', 'src/audit.ts', 'src/mcpClient.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outdir: tmpDir,
  outExtension: { '.js': '.mjs' },
});

const { discoverAllMcpConfigs, getDefaultIdeTargets } = await import(path.join(tmpDir, 'discovery.mjs'));
const { auditMcpServer, extractSecretsFromConfigText } = await import(path.join(tmpDir, 'audit.mjs'));
const { probeMcpServer, callMcpTool } = await import(path.join(tmpDir, 'mcpClient.mjs'));

try {
  // 1. Discovery & resilient JSON parsing test
  const fakeWorkspace = path.join(tmpDir, 'workspace');
  await fs.mkdir(path.join(fakeWorkspace, '.vscode'), { recursive: true });
  await fs.mkdir(path.join(fakeWorkspace, '.cursor'), { recursive: true });

  const fakeGithubToken = 'ghp_TESTFAKE123456789012345678901234567890';
  const vscodeMcp = {
    servers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: fakeGithubToken,
          SAFE_VAR: '${env:SAFE_VAR}',
        },
      },
      broken: {
        args: ['--missing-command'],
      },
    },
  };
  const vscodeMcpPath = path.join(fakeWorkspace, '.vscode', 'mcp.json');
  await fs.writeFile(vscodeMcpPath, JSON.stringify(vscodeMcp, null, 2), 'utf8');
  await fs.writeFile(path.join(fakeWorkspace, '.cursor', 'mcp.json'), '{ invalid json', 'utf8');

  const targets = getDefaultIdeTargets([fakeWorkspace], path.join(tmpDir, 'no-home'), 'darwin');
  const results = await discoverAllMcpConfigs(targets);

  const vscodeRes = results.find((r) => r.configPath === vscodeMcpPath);
  assert.ok(vscodeRes?.exists);
  assert.equal(vscodeRes.servers.length, 2);

  const cursorRes = results.find((r) => r.configPath === path.join(fakeWorkspace, '.cursor', 'mcp.json'));
  assert.ok(cursorRes?.parseError?.includes('Invalid JSON'));

  // 2. Security Audit test (catches fake ghp_, ignores ${env:...}, catches missing command)
  const githubServer = vscodeRes.servers.find((s) => s.name === 'github');
  const githubFindings = auditMcpServer(githubServer);
  assert.equal(githubFindings.length, 1);
  assert.equal(githubFindings[0].severity, 'critical');
  assert.equal(githubFindings[0].fieldPath, 'env.GITHUB_PERSONAL_ACCESS_TOKEN');

  const brokenServer = vscodeRes.servers.find((s) => s.name === 'broken');
  const brokenFindings = auditMcpServer(brokenServer);
  assert.equal(brokenFindings.length, 1);
  assert.equal(brokenFindings[0].severity, 'warning');

  // 3. Secret-to-.env extraction transformation test
  const rawText = await fs.readFile(vscodeMcpPath, 'utf8');
  const extracted = extractSecretsFromConfigText(rawText, 'github');
  assert.equal(extracted.replacedCount, 1);
  assert.equal(extracted.envEntries[0].key, 'GITHUB_PERSONAL_ACCESS_TOKEN');
  assert.equal(extracted.envEntries[0].value, fakeGithubToken);
  assert.ok(extracted.updatedJsonText.includes('${env:GITHUB_PERSONAL_ACCESS_TOKEN}'));
  assert.ok(!extracted.updatedJsonText.includes(fakeGithubToken));

  // 4. Live stdio JSON-RPC handshake + tools/list + tools/call against inline mock MCP server
  const mockServerPath = path.join(tmpDir, 'mock-mcp-server.mjs');
  await fs.writeFile(
    mockServerPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-mcp', version: '1.0.0' }, capabilities: { tools: {} } }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'echo_sum', description: 'Adds a + b', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const { a, b } = msg.params.arguments;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: String(Number(a) + Number(b)) }] }
    }) + '\\n');
  }
});
`,
    'utf8'
  );

  const mockServerConfig = {
    id: 'mock::echo',
    name: 'mock-echo',
    sourceLabel: 'Test',
    configPath: vscodeMcpPath,
    rootKey: 'servers',
    transport: 'stdio',
    command: process.execPath,
    args: [mockServerPath],
    raw: {},
  };

  const probe = await probeMcpServer(mockServerConfig, 5000);
  assert.equal(probe.ok, true, `Probe failed: ${probe.error}`);
  assert.equal(probe.serverInfo?.name, 'mock-mcp');
  assert.equal(probe.tools.length, 1);
  assert.equal(probe.tools[0].name, 'echo_sum');
  assert.ok(probe.estimatedSchemaTokens > 0);

  const callRes = await callMcpTool(mockServerConfig, 'echo_sum', { a: 19, b: 23 }, 5000);
  assert.equal(callRes.ok, true, `Tool call failed: ${callRes.error}`);
  assert.equal(callRes.result.content[0].text, '42');

  console.log('All MCP Workbench unit & live stdio JSON-RPC tests passed!');
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
