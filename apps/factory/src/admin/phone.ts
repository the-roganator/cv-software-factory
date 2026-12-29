/**
 * Whether alerts reach Martin's phone: every alert at its level, or none (`policy/phone.ts`), switched from the
 * console's Controls and told to Prometheus (docs/COMPONENTS/ADMIN-SERVICE.md#alerts-to-the-phone). What mutes the
 * alerts, and what a missing series does, is docs/COMPONENTS/ALERTING.md#alerts-to-the-phone.
 */
import { latestPhone, lockAppends } from '@software-factory/store';
import { z } from 'zod';
import { ACCESS } from '../../../../policy/access.ts';
import { phoneAction, phoneInForce } from '../../../../policy/phone.ts';
import type { Profile } from '../../../../policy/spend.ts';
import { phoneGauge } from '../phone.ts';
import { type AdminStore, adminEvent, Refused, type Session, steppedUpNow } from './store.ts';

/** A switch, as Controls sends it. */
export const SWITCH = z.strictObject({ phone: z.boolean() });
export type Switch = z.infer<typeof SWITCH>;

/** The summary of a switch, in the console's words. */
export const switchSummary = (phone: boolean) =>
  phone ? 'Martin sent every alert to his phone' : 'Martin stopped alerts reaching his phone';

/** Switches alerts to the phone, or refuses having changed nothing: whether they reach it now, and whether that changed. */
export async function switchPhone(
  store: AdminStore,
  profile: Profile,
  session: Session,
  asked: Switch,
): Promise<{ phone: boolean; changed: boolean }> {
  const changed = await store.record(
    async (tx) => {
      await lockAppends(tx);
      if (phoneInForce(profile, await latestPhone(tx)) === asked.phone) return false;
      if (ACCESS[phoneAction(asked.phone)].stepUp && !(await steppedUpNow(tx, session))) {
        throw new Refused('step-up', 403, 'This needs your passkey again.');
      }
      return true;
    },
    (changed) => (changed ? [adminEvent('alerts.switched', switchSummary(asked.phone), { phone: asked.phone })] : []),
  );
  return { phone: asked.phone, changed };
}

/** Reports the switch in force, read from the store, each time the SDK collects (`../phone.ts`). */
export const observePhone = phoneGauge(
  'factory-admin',
  'admin.alerts.phone',
  "Whether alerts reach Martin's phone, as he switched it or the profile's default: 1 if so, 0 if not",
);
