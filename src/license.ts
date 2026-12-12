import * as vscode from 'vscode';

const SECRET_LICENSE_KEY = 'mcpWorkbench.polarLicenseKey';
const SECRET_LICENSE_VALIDATED_AT = 'mcpWorkbench.polarValidatedAt';
const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
const POLAR_VALIDATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';

export interface PolarValidationResult {
  valid: boolean;
  message: string;
}

export async function validatePolarLicenseKey(
  key: string,
  organizationId: string
): Promise<PolarValidationResult> {
  const trimmedKey = key.trim();
  const trimmedOrg = organizationId.trim();

  if (!trimmedKey) {
    return { valid: false, message: 'License key cannot be empty.' };
  }
  if (!trimmedOrg || trimmedOrg === 'PLACEHOLDER_POLAR_ORG_ID') {
    return {
      valid: false,
      message: 'Polar Organization ID is not configured yet (mcpWorkbench.polarOrganizationId).',
    };
  }

  try {
    const res = await fetch(POLAR_VALIDATE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: trimmedKey,
        organization_id: trimmedOrg,
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      let detail = res.statusText;
      try {
        const errJson = (await res.json()) as { detail?: string };
        if (errJson?.detail) detail = String(errJson.detail);
      } catch {
        // ignore JSON parse error
      }
      return { valid: false, message: `Validation failed: ${detail}` };
    }

    const data = (await res.json()) as { status?: string };
    if (data.status && data.status !== 'granted') {
      return { valid: false, message: `License status is "${data.status}".` };
    }
    return { valid: true, message: 'MCP Workbench Pro license activated!' };
  } catch (err: unknown) {
    return {
      valid: false,
      message: `Network error contacting Polar.sh: ${(err as Error)?.message || 'unknown error'}`,
    };
  }
}

export class LicenseManager {
  constructor(private readonly context: vscode.ExtensionContext) {}

  private getConfig(): { orgId: string; checkoutUrl: string } {
    const cfg = vscode.workspace.getConfiguration('mcpWorkbench');
    return {
      orgId: cfg.get<string>('polarOrganizationId', 'PLACEHOLDER_POLAR_ORG_ID'),
      checkoutUrl: cfg.get<string>('proCheckoutUrl', 'https://polar.sh'),
    };
  }

  async isPro(): Promise<boolean> {
    const key = await this.context.secrets.get(SECRET_LICENSE_KEY);
    if (!key) return false;

    const lastValidatedRaw = await this.context.secrets.get(SECRET_LICENSE_VALIDATED_AT);
    const lastValidated = lastValidatedRaw ? Number(lastValidatedRaw) : 0;
    if (Date.now() - lastValidated < GRACE_PERIOD_MS) {
      return true;
    }

    const { orgId } = this.getConfig();
    const recheck = await validatePolarLicenseKey(key, orgId);
    if (recheck.valid) {
      await this.context.secrets.store(SECRET_LICENSE_VALIDATED_AT, String(Date.now()));
      return true;
    }
    return false;
  }

  async promptAndActivate(): Promise<boolean> {
    const existing = await this.context.secrets.get(SECRET_LICENSE_KEY);
    if (existing) {
      const choice = await vscode.window.showQuickPick(
        ['Re-validate / Enter New License Key', 'Deactivate Current License'],
        { placeHolder: 'Pro license is currently stored on this machine.' }
      );
      if (!choice) return false;
      if (choice.startsWith('Deactivate')) {
        await this.context.secrets.delete(SECRET_LICENSE_KEY);
        await this.context.secrets.delete(SECRET_LICENSE_VALIDATED_AT);
        vscode.window.showInformationMessage('MCP Workbench Pro license deactivated.');
        return false;
      }
    }

    const key = await vscode.window.showInputBox({
      title: 'Activate MCP Workbench Pro',
      prompt: 'Paste your Polar.sh license key',
      ignoreFocusOut: true,
      password: true,
    });
    if (!key) return false;

    const { orgId } = this.getConfig();
    const result = await validatePolarLicenseKey(key, orgId);
    if (result.valid) {
      await this.context.secrets.store(SECRET_LICENSE_KEY, key.trim());
      await this.context.secrets.store(SECRET_LICENSE_VALIDATED_AT, String(Date.now()));
      vscode.window.showInformationMessage(result.message);
      return true;
    }

    vscode.window.showErrorMessage(result.message);
    return false;
  }

  async ensureProOrPromptUpgrade(featureName: string): Promise<boolean> {
    if (await this.isPro()) return true;

    const { checkoutUrl } = this.getConfig();
    const action = await vscode.window.showInformationMessage(
      `${featureName} is an MCP Workbench Pro feature ($15 one-time license).`,
      'Get Pro License',
      'Enter License Key'
    );

    if (action === 'Get Pro License') {
      await vscode.env.openExternal(vscode.Uri.parse(checkoutUrl));
    } else if (action === 'Enter License Key') {
      return this.promptAndActivate();
    }
    return false;
  }
}
