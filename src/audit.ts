import type { McpServerConfig } from './discovery';

export interface AuditFinding {
  severity: 'critical' | 'warning';
  serverId: string;
  serverName: string;
  sourceLabel: string;
  configPath: string;
  fieldPath: string;
  message: string;
  suggestedEnvVar?: string;
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'GitHub Token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub Fine-Grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'OpenAI / Anthropic Key', regex: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'Google / Gemini API Key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Slack Token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'GitLab PAT', regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'npm Token', regex: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { label: 'Bearer Token', regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
];

const ENV_PLACEHOLDER_REGEX = /^\$\{(?:env:)?[A-Za-z0-9_.-]+\}$|^\$[A-Z0-9_]+$/;
const SENSITIVE_KEY_HINT = /(token|secret|password|passwd|api_?key|auth|credential|pat)/i;

function isPlaceholder(val: string): boolean {
  const trimmed = val.trim();
  return !trimmed || ENV_PLACEHOLDER_REGEX.test(trimmed) || /^YOUR_/i.test(trimmed) || /^<.*>$/.test(trimmed);
}

function toSafeEnvVarName(serverName: string, keyHint: string): string {
  const cleanServer = serverName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  const cleanKey = keyHint.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return `${cleanServer}_${cleanKey}`.replace(/__+/g, '_');
}

function detectSecret(value: string): string | null {
  if (isPlaceholder(value)) return null;
  for (const p of SECRET_PATTERNS) {
    if (p.regex.test(value)) return p.label;
  }
  return null;
}

export function auditMcpServer(server: McpServerConfig): AuditFinding[] {
  const findings: AuditFinding[] = [];

  if (server.transport === 'unknown') {
    findings.push({
      severity: 'warning',
      serverId: server.id,
      serverName: server.name,
      sourceLabel: server.sourceLabel,
      configPath: server.configPath,
      fieldPath: server.name,
      message: 'Missing "command" (stdio) or "url" (http/sse).',
    });
  }

  if (server.env) {
    for (const [k, v] of Object.entries(server.env)) {
      const matched = detectSecret(v);
      if (matched) {
        findings.push({
          severity: 'critical',
          serverId: server.id,
          serverName: server.name,
          sourceLabel: server.sourceLabel,
          configPath: server.configPath,
          fieldPath: `env.${k}`,
          message: `Hardcoded ${matched} found in env.${k}. Move to .env or \${env:${k}}.`,
          suggestedEnvVar: k.toUpperCase(),
        });
      } else if (SENSITIVE_KEY_HINT.test(k) && !isPlaceholder(v) && v.length >= 12) {
        findings.push({
          severity: 'warning',
          serverId: server.id,
          serverName: server.name,
          sourceLabel: server.sourceLabel,
          configPath: server.configPath,
          fieldPath: `env.${k}`,
          message: `Potentially sensitive credential in env.${k} should use \${env:...}.`,
          suggestedEnvVar: k.toUpperCase(),
        });
      }
    }
  }

  if (server.headers) {
    for (const [k, v] of Object.entries(server.headers)) {
      const matched = detectSecret(v);
      if (matched || (SENSITIVE_KEY_HINT.test(k) && !isPlaceholder(v) && v.length >= 12)) {
        const varName = toSafeEnvVarName(server.name, k);
        findings.push({
          severity: 'critical',
          serverId: server.id,
          serverName: server.name,
          sourceLabel: server.sourceLabel,
          configPath: server.configPath,
          fieldPath: `headers.${k}`,
          message: `Hardcoded ${matched || 'credential'} in headers.${k}.`,
          suggestedEnvVar: varName,
        });
      }
    }
  }

  if (server.args) {
    server.args.forEach((arg, idx) => {
      const matched = detectSecret(arg);
      if (matched) {
        findings.push({
          severity: 'critical',
          serverId: server.id,
          serverName: server.name,
          sourceLabel: server.sourceLabel,
          configPath: server.configPath,
          fieldPath: `args[${idx}]`,
          message: `Hardcoded ${matched} passed in CLI argument args[${idx}].`,
        });
      }
    });
  }

  if (server.url) {
    const matched = detectSecret(server.url);
    if (matched) {
      findings.push({
        severity: 'critical',
        serverId: server.id,
        serverName: server.name,
        sourceLabel: server.sourceLabel,
        configPath: server.configPath,
        fieldPath: 'url',
        message: `Hardcoded ${matched} embedded in server URL.`,
      });
    }
  }

  return findings;
}

export interface SecretExtractionResult {
  updatedJsonText: string;
  envEntries: Array<{ key: string; value: string }>;
  replacedCount: number;
}

/**
 * Pure transformation used by Pro command: extracts hardcoded env/header secrets
 * for a given server into `.env` entries and replaces them with `${env:VAR}` placeholders.
 */
export function extractSecretsFromConfigText(rawJsonText: string, serverName: string): SecretExtractionResult {
  const parsed = JSON.parse(rawJsonText) as Record<string, unknown>;
  const rootKey = parsed.servers && typeof parsed.servers === 'object' ? 'servers' : 'mcpServers';
  const container = parsed[rootKey] as Record<string, Record<string, unknown>> | undefined;
  const serverObj = container?.[serverName];

  if (!serverObj || typeof serverObj !== 'object') {
    return { updatedJsonText: rawJsonText, envEntries: [], replacedCount: 0 };
  }

  const envEntries: Array<{ key: string; value: string }> = [];

  if (serverObj.env && typeof serverObj.env === 'object' && !Array.isArray(serverObj.env)) {
    const envMap = serverObj.env as Record<string, unknown>;
    for (const [k, rawVal] of Object.entries(envMap)) {
      const val = String(rawVal ?? '');
      if (detectSecret(val) || (SENSITIVE_KEY_HINT.test(k) && !isPlaceholder(val) && val.length >= 12)) {
        const envKey = k.toUpperCase();
        envEntries.push({ key: envKey, value: val });
        envMap[k] = `\${env:${envKey}}`;
      }
    }
  }

  if (serverObj.headers && typeof serverObj.headers === 'object' && !Array.isArray(serverObj.headers)) {
    const hdrMap = serverObj.headers as Record<string, unknown>;
    for (const [k, rawVal] of Object.entries(hdrMap)) {
      const val = String(rawVal ?? '');
      if (detectSecret(val) || (SENSITIVE_KEY_HINT.test(k) && !isPlaceholder(val) && val.length >= 12)) {
        const envKey = toSafeEnvVarName(serverName, k);
        envEntries.push({ key: envKey, value: val });
        hdrMap[k] = `\${env:${envKey}}`;
      }
    }
  }

  return {
    updatedJsonText: `${JSON.stringify(parsed, null, 2)}\n`,
    envEntries,
    replacedCount: envEntries.length,
  };
}
