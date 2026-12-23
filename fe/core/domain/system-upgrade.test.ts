import { describe, expect, it } from 'vitest';
import {
  applySystemReleaseOperation, checkSystemReleaseOperation, SystemUpgradeStore, systemInfoOperation, upgradePhaseLabel,
} from './system-upgrade.js';
import { decodeEventFrame } from '../events/protocol.js';
import { performApiRequest } from '../api/client.js';
import type { SystemInfoDto, SystemUpgradeReceipt } from '../api/perga-v1.js';
import type { SystemReleaseCheckResponse } from '../api/generated/wire.js';

const info: SystemInfoDto = Object.freeze({ releaseId: 'release-1', webBuildId: 'web-1', hostBuildId: 'host-1', bridgeBuildId: 'bridge-1', schemaVersion: 11, draining: false, activeDispatches: 0 });
const receipt: SystemUpgradeReceipt = Object.freeze({ jobId: 'job-1', oldReleaseId: 'release-1', newReleaseId: 'release-2', status: 'rolled-back', error: 'Health check failed', rollbackError: null, notifyTrackId: null, finishedAt: 100, changed: ['host'] });

describe('system release operations', () => {
  it('posts a bodyless manual check and decodes the nullable release fields', async () => {
    const release: SystemReleaseCheckResponse = {
      currentReleaseId: 'v1.0.0', currentVersion: '1.0.0', repository: 'keanji-x/perga', latestTag: 'v1.1.0',
      releaseName: null, htmlUrl: 'https://github.com/keanji-x/perga/releases/tag/v1.1.0', publishedAt: null, body: null,
      updateAvailable: true, canApply: false, cannotApplyReason: 'Manual installation',
      changedComponents: null, restartHost: null, restartTermBridge: null, checkedAtMs: 123,
    };
    const result = await performApiRequest({ send: request => {
      expect(request).toEqual({ method: 'POST', path: '/api/v1/system/updates/check', credentials: 'include' });
      return Promise.resolve({ status: 200, statusText: 'OK', body: release });
    } }, checkSystemReleaseOperation());
    expect(result).toEqual({ status: 'ready', value: release });
  });

  it('posts the tag and restart confirmation and decodes the accepted handoff', async () => {
    const body = { tag: 'v1.1.0', restartTermBridge: true };
    const handoff = { jobId: 'job-1', status: 'queued' };
    const result = await performApiRequest({ send: request => {
      expect(request).toEqual({ method: 'POST', path: '/api/v1/system/updates/apply', credentials: 'include',
        headers: { 'content-type': 'application/json' }, body });
      return Promise.resolve({ status: 202, statusText: 'Accepted', body: handoff });
    } }, applySystemReleaseOperation(body));
    expect(result).toEqual({ status: 'ready', value: handoff });
    expect(applySystemReleaseOperation({ tag: 'v1.1.0' }).body).toEqual({ tag: 'v1.1.0' });
  });
});

describe('system upgrade store', () => {
  it('recovers a missed terminal event over HTTP and does not announce it again after a refresh', async () => {
    const body = { ...info, upgradeReceipt: receipt };
    const result = await performApiRequest({ send: () => Promise.resolve({ status: 200, statusText: 'OK', body }) }, systemInfoOperation());
    if (result.status !== 'ready') throw new Error('Expected system info');
    const store = new SystemUpgradeStore();
    store.acceptInfo({ ...info, upgradeProgress: { jobId: receipt.jobId, phase: 'staging', newReleaseId: null, mode: null } });
    store.acceptInfo(result.value);
    expect(store.read().receipt).toEqual(receipt);
    expect(store.read().dismissedReceipt).toBeNull();
    const refreshed = new SystemUpgradeStore();
    refreshed.acceptInfo(result.value);
    expect(refreshed.read().receipt).toEqual(receipt);
    expect(refreshed.read().dismissedReceipt).toBe(receipt.jobId);
  });
  it('decodes system info through the production operation', async () => {
    const result = await performApiRequest({ send: request => {
      expect(request.path).toBe('/api/v1/system/info');
      expect(request.method).toBe('GET');
      return Promise.resolve({ status: 200, statusText: 'OK', body: info });
    } }, systemInfoOperation());
    expect(result).toEqual({ status: 'ready', value: info });
  });
  it('compares a stable non-empty web baseline, never release identity', () => {
    const store = new SystemUpgradeStore();
    store.acceptInfo({ ...info, webBuildId: '' });
    expect(store.read().baselineWebBuildId).toBeNull();
    store.acceptInfo(info);
    store.acceptInfo({ ...info, releaseId: 'release-2' });
    expect(store.read().webRefreshAvailable).toBe(false);
    store.acceptInfo({ ...info, webBuildId: 'web-2' });
    store.acceptInfo({ ...info, webBuildId: 'web-2' });
    expect(store.read().webRefreshAvailable).toBe(true);
    expect(store.read().baselineWebBuildId).toBe('web-1');
    store.acceptInfo(info); // rollback to the loaded build
    expect(store.read().webRefreshAvailable).toBe(false);
    store.acceptInfo({ ...info, webBuildId: '' });
    expect(store.read().webRefreshAvailable).toBe(false);
    const refreshed = new SystemUpgradeStore();
    refreshed.acceptInfo({ ...info, webBuildId: 'web-2' });
    expect(refreshed.read().webRefreshAvailable).toBe(false);
  });
  it('accepts actual transient WS frames, retains dismissed receipts, and fences stale HTTP drain values', () => {
    const store = new SystemUpgradeStore();
    store.acceptInfo(info);
    const revision = store.revision();
    const decoded = decodeEventFrame({ kind: 'system.upgrade_status', payload: { draining: true, activeDispatches: 2, receipt }, eventVersion: 1 });
    expect(decoded.status).toBe('ready');
    if (decoded.status !== 'ready' || decoded.frame.type !== 'event' || decoded.frame.event.ev !== 'system.upgrade_status') throw new Error('Expected upgrade event');
    store.acceptStatus(decoded.frame.event.data);
    store.acceptInfo(info, revision);
    expect(store.read().info?.draining).toBe(true);
    expect(store.read().activeDispatches).toBe(2);
    store.dismissReceipt();
    store.acceptStatus({ draining: false, activeDispatches: 0, receipt });
    expect(store.read().dismissedReceipt).toBe(receipt.jobId);
    expect(store.read().receipt).toEqual(receipt);
    store.acceptStatus({ draining: false, activeDispatches: 0, receipt: { ...receipt, jobId: 'older', finishedAt: 1 } });
    expect(store.read().receipt?.jobId).toBe('job-1');
  });
  it('rejects malformed upgrade counts', () => {
    expect(decodeEventFrame({ kind: 'system.upgrade_status', payload: { draining: true, activeDispatches: -1 } })).toMatchObject({ status: 'ready', frame: { type: 'malformed-event' } });
  });
  it('accepts durable upgrade receipts on the same timeline as transient status', () => {
    const store = new SystemUpgradeStore();
    store.acceptStatus({ draining: true, activeDispatches: 2, receipt });
    const result = { ...receipt, jobId: 'job-2', status: 'failed' };
    const decoded = decodeEventFrame({ kind: 'system.upgrade_result', payload: result, eventId: 42, eventVersion: 1 });
    expect(decoded).toEqual({ status: 'ready', frame: {
      type: 'event', event: { ev: 'system.upgrade_result', data: result }, meta: { id: 42, eventVersion: 1 },
    } });
    if (decoded.status !== 'ready' || decoded.frame.type !== 'event' || decoded.frame.event.ev !== 'system.upgrade_result') throw new Error('Expected upgrade result');
    store.acceptReceipt(decoded.frame.event.data);
    expect(store.read()).toMatchObject({ receipt: result, draining: true, activeDispatches: 2 });

    const older = { ...receipt, finishedAt: receipt.finishedAt - 1 };
    store.acceptReceipt(older);
    store.acceptStatus({ draining: false, activeDispatches: 0, receipt: older });
    expect(store.read().receipt).toEqual(result);
  });

  it('tracks active upgradeProgress from system info and clears it when the matching receipt arrives', () => {
    const store = new SystemUpgradeStore();
    const progress = { jobId: 'job-9', phase: 'staging', newReleaseId: 'v1.2.0', mode: 'restart' };
    store.acceptInfo({ ...info, upgradeProgress: progress });
    expect(store.read().info?.upgradeProgress).toEqual(progress);

    // Unrelated receipt leaves active progress intact.
    store.acceptReceipt({ ...receipt, jobId: 'other-job', finishedAt: 200 });
    expect(store.read().info?.upgradeProgress).toEqual(progress);

    // Matching receipt clears progress immediately and suppresses stale HTTP polls for the same job.
    store.acceptReceipt({ ...receipt, jobId: 'job-9', status: 'succeeded', finishedAt: 201 });
    expect(store.read().info?.upgradeProgress).toBeNull();
    store.acceptInfo({ ...info, upgradeProgress: progress });
    expect(store.read().info?.upgradeProgress).toBeNull();
  });

  it('clears progress on a matching status snapshot and accepts the next job', () => {
    const store = new SystemUpgradeStore();
    const progress = { jobId: receipt.jobId, phase: 'queued', newReleaseId: null, mode: null };
    store.acceptInfo({ ...info, upgradeProgress: progress });
    store.acceptStatus({ draining: false, activeDispatches: 0, receipt });
    expect(store.read().info?.upgradeProgress).toBeNull();
    store.acceptInfo({ ...info, upgradeProgress: { ...progress, jobId: 'next' } });
    expect(store.read().info?.upgradeProgress?.jobId).toBe('next');
  });

  it('formats human-readable phase labels for upgrade progress', () => {
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'staging', newReleaseId: null, mode: 'restart' }, { fallbackTag: 'v1.2.0' }))
      .toBe('Downloading and verifying v1.2.0…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'draining', newReleaseId: 'v1.2.0', mode: 'restart' }, { activeDispatches: 3 }))
      .toBe('Draining active dispatches (3)…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'activating', newReleaseId: 'v1.2.0', mode: 'reload' }))
      .toBe('Reloading v1.2.0…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'activating', newReleaseId: 'v1.2.0', mode: 'restart' }, { connected: false }))
      .toBe('Reconnecting during upgrade…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'staging', newReleaseId: 'v1.2.0', mode: 'restart' }, { connected: false }))
      .toBe('Reconnecting during upgrade…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'rolling-back', newReleaseId: 'v1.2.0', mode: 'restart' }))
      .toBe('Rolling back upgrade…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'prepared', newReleaseId: 'v1.2.0', mode: 'restart' }, { draining: true }))
      .toBe('Draining active dispatches before restart…');
    expect(upgradePhaseLabel({ jobId: 'j', phase: 'restoring-database', newReleaseId: null, mode: 'restart' }))
      .toBe('Restoring database backup…');
  });
});
