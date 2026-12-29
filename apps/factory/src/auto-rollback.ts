/**
 * Whether auto-rollback is on, as a gauge a worker reports: 1 if on, 0 if off, from Martin's latest `controls.changed`,
 * or policy's default. The admin service and the line each report one, read the same way, here; the canary's analysis
 * believes off only while both say it (docs/COMPONENTS/PROGRESSIVE-DELIVERY.md#auto-rollback).
 *
 * Read each time the SDK collects. A read that fails reports on, the safe side, on which a bad canary is rolled back.
 * The SDK would otherwise go on sending the last figure it had, so a worker that read off once, then lost the store,
 * would keep a bad canary from rolling back on a word nobody can confirm. The phone's gauge (`phone.ts`) keeps its last
 * read instead, as Martin chose: there, on is noise at night.
 */
import { type BatchObservableResult, metrics } from '@opentelemetry/api';
import { latestControls } from '@software-factory/store';
import type { Sql } from 'postgres';
import { controlsInForce } from '../../../policy/line.ts';
import type { Logger } from './log.ts';

/** A worker's gauge of auto-rollback: its meter's name, and the gauge's. */
export function autoRollbackGauge(meterName: string, name: string, description: string) {
  const meter = metrics.getMeter(meterName);
  const gauge = meter.createObservableGauge(name, { description });
  /** Reports auto-rollback as in force each time the SDK collects, until the function it gives back is called. */
  return (sql: Sql, log: Logger): (() => void) => {
    let failing = false;
    const callback = async (result: BatchObservableResult) => {
      let on: boolean;
      try {
        on = controlsInForce(await latestControls(sql)).autoRollback;
      } catch (error) {
        if (!failing) log.warn({ err: error }, 'could not read whether auto-rollback is on: reporting it on');
        failing = true;
        result.observe(gauge, 1);
        return;
      }
      if (failing) log.info('reading whether auto-rollback is on again');
      failing = false;
      result.observe(gauge, on ? 1 : 0);
    };
    meter.addBatchObservableCallback(callback, [gauge]);
    return () => meter.removeBatchObservableCallback(callback, [gauge]);
  };
}
