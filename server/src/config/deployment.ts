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
