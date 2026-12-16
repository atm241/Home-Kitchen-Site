export type DeploymentMode = 'self_hosted' | 'cloud';

export function getDeploymentMode(): DeploymentMode {
  return process.env.DEPLOYMENT_MODE?.trim().toLowerCase() === 'cloud' ? 'cloud' : 'self_hosted';
}

export function isCloudMode(): boolean {
  return getDeploymentMode() === 'cloud';
}

export function cloudPriceLabel(): string {
  return (process.env.CLOUD_PRICE_LABEL || '').trim() || '$6/month';
}

export function cloudTrialDays(): number {
  const raw = process.env.CLOUD_TRIAL_DAYS;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 14;
}

/**
 * Where "Support Simmer" sends people: the developer's own page, so it means
 * the same thing on every self-hosted copy. SUPPORT_URL replaces it (an
 * https:// address) or hides the link ("off"). Hidden in cloud mode, where
 * people already pay for hosting, and whenever there's no valid address.
 */
export const DEFAULT_SUPPORT_URL = 'https://ko-fi.com/piercegruidl';

export function supportUrl(): string | undefined {
  if (isCloudMode()) return undefined;
  // Empty (as compose passes an unset variable) means the default.
  const raw = process.env.SUPPORT_URL?.trim() || DEFAULT_SUPPORT_URL;
  if (!raw || raw.toLowerCase() === 'off') return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
