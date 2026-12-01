import type { ApiOperation } from '../api/types.js';
import {
  systemInfoDtoSchema, systemReleaseApplyRequestSchema, systemReleaseCheckResponseSchema, systemUpgradeHandoffSchema,
  type SystemInfoDto, type SystemReleaseApplyRequest, type SystemReleaseCheckResponse,
  type SystemUpgradeHandoff, type SystemUpgradeReceipt, type SystemUpgradeStatusPayload,
} from '../api/perga-v1.js';

export function systemInfoOperation(): ApiOperation<SystemInfoDto> {
  return { method: 'GET', path: '/api/v1/system/info', responseSchema: systemInfoDtoSchema };
}

export function checkSystemReleaseOperation(): ApiOperation<SystemReleaseCheckResponse> {
  return {
    method: 'POST', path: '/api/v1/system/updates/check',
    responseSchema: systemReleaseCheckResponseSchema, expectedStatuses: [200],
  };
}

export function applySystemReleaseOperation(request: SystemReleaseApplyRequest): ApiOperation<SystemUpgradeHandoff> {
  return {
    method: 'POST', path: '/api/v1/system/updates/apply',
    body: systemReleaseApplyRequestSchema.parse(request),
    responseSchema: systemUpgradeHandoffSchema, expectedStatuses: [202],
  };
}

export type SystemUpgradeState = Readonly<{
  info: SystemInfoDto | null;
  baselineWebBuildId: string | null;
  webRefreshAvailable: boolean;
  draining: boolean;
  activeDispatches: number;
  receipt: SystemUpgradeReceipt | null;
  dismissedReceipt: string | null;
}>;

/** One in-memory baseline per loaded page. No reload, persistence, or platform effects. */
export class SystemUpgradeStore {
  private state: SystemUpgradeState = {
    info: null, baselineWebBuildId: null, webRefreshAvailable: false,
    draining: false, activeDispatches: 0, receipt: null, dismissedReceipt: null,
  };
  private statusRevision = 0;
  private readonly listeners = new Set<() => void>();
  readonly read = (): SystemUpgradeState => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  /** Capture before requesting info so an older HTTP response cannot undo a newer WS status. */
  revision(): number { return this.statusRevision; }
  acceptInfo(info: SystemInfoDto, revision = this.statusRevision): void {
    const baseline = this.state.baselineWebBuildId ?? (info.webBuildId || null);
    const status = revision === this.statusRevision ? info : this.state;
    this.update({ ...this.state, info: { ...info, draining: status.draining, activeDispatches: status.activeDispatches },
      baselineWebBuildId: baseline,
      webRefreshAvailable: baseline !== null && info.webBuildId !== '' && info.webBuildId !== baseline,
      draining: status.draining, activeDispatches: status.activeDispatches });
  }
  acceptStatus(status: SystemUpgradeStatusPayload): void {
    this.statusRevision++;
    this.update({ ...this.state, draining: status.draining, activeDispatches: status.activeDispatches,
      info: this.state.info && { ...this.state.info, draining: status.draining, activeDispatches: status.activeDispatches },
      receipt: this.latestReceipt(status.receipt) });
  }
  acceptReceipt(receipt: SystemUpgradeReceipt): void {
    const latest = this.latestReceipt(receipt);
    if (latest !== this.state.receipt) this.update({ ...this.state, receipt: latest });
  }
  dismissReceipt(): void {
    this.update({ ...this.state, dismissedReceipt: this.state.receipt?.jobId ?? null });
  }
  private latestReceipt(receipt: SystemUpgradeReceipt | null | undefined): SystemUpgradeReceipt | null {
    return receipt && (!this.state.receipt || receipt.finishedAt >= this.state.receipt.finishedAt)
      ? receipt : this.state.receipt;
  }
  private update(state: SystemUpgradeState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export function upgradeReceiptSummary(receipt: SystemUpgradeReceipt): string {
  return `Upgrade ${receipt.status}: ${receipt.oldReleaseId ?? 'unknown'} → ${receipt.newReleaseId ?? 'unknown'}`
    + (receipt.error ? ` · ${receipt.error}` : '')
    + (receipt.rollbackError ? ` · Rollback: ${receipt.rollbackError}` : '');
}
