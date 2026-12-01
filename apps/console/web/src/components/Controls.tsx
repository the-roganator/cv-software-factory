/**
 * Controls and Spend, the first and the last of the bottom row's right column, beside Needs you (`NeedsYou.tsx`), for
 * everyone: Controls, then Flags (`Flags.tsx`), Guardrails' summary (`Summaries.tsx`), then Spend. Controls holds the
 * line's controls (Autonomy, Switches, What the line takes) and Alerts, with a key to the key and a link to the audit
 * log; Spend, its meters and a link to the settings, which a press anywhere on the panel follows. The settings page
 * draws the line's controls (`LineControls`) and Spend's meters from here too.
 *
 * The line's controls are Martin's, in force as the latest `controls.changed` and policy's check say
 * (`projection/controls.ts`). Each change is one write to the admin service (`POST /admin/line/controls`), which
 * decides from what is in force whether it loosens, and so asks for the passkey again; the key is drawn where it will.
 * What a change did shows as its event arrives: the control moves. A visitor, or Martin previewing as one, sees every
 * control in its read-only form: the choice filled, a switch's track faded, nothing to press.
 *
 * Alerts is one switch, whether alerts reach the phone through Pushover (`policy/phone.ts`): his latest `alerts.switched`, or the
 * profile's default, off on the laptop. Each switch is one write (`POST /admin/alerts/phone`); off asks for the
 * passkey again.
 *
 * Spend is three meters in ink, since spend is no fault: the models today against the day's cap, this month against
 * the month's, and the dearest work item today against a work item's cap, with when the day resets, in UTC. A meter at
 * its cap turns `attn`.
 */
import {
  type Autonomy,
  AUTONOMY as LEVELS,
  TAKES as LOOSEST_FIRST,
  type Stage,
  type TakeKind,
} from '@software-factory/events';
import { type ControlChange, controlAction, TAKE, type Take } from '@software-factory/policy/line';
import { phoneInForce } from '@software-factory/policy/phone';
import type { Profile } from '@software-factory/policy/spend';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { CONTROL_STEP_UP, PHONE_STEP_UP } from '../access.ts';
import { type Admin, said as serviceSaid } from '../admin.ts';
import { AUTONOMY, money, shortWhen } from '../format.ts';
import type { Choice, Choices, ControlsView, Meter, SpendView } from '../projection/index.ts';
import { Glyph } from './Glyph.tsx';
import { type Asked, Key } from './StepUp.tsx';
import { Refusal } from './Words.tsx';
import { useWrite } from './Write.tsx';

function SpendMeter({ label, meter, note }: { label: string; meter: Meter; note?: string }) {
  const share = meter.capUsd ? Math.min(100, (meter.spentUsd / meter.capUsd) * 100) : 0;
  return (
    <div className="meter">
      <div className="meter-figures">
        <span>
          {label}
          {note && <span className="muted"> {note}</span>}
        </span>
        <span className="mono">
          {money(meter.spentUsd)}{' '}
          <span className="muted">{meter.capUsd === null ? 'no cap' : `of ${money(meter.capUsd)}`}</span>
          {meter.atCap && <span className="sr">, at the cap</span>}
        </span>
      </div>
      {meter.capUsd !== null && (
        // The figures say it in words; the bar draws them.
        <span className="bar ink" aria-hidden="true">
          <i className={meter.atCap ? 'attn' : undefined} style={{ width: `${share}%` }} />
        </span>
      )}
    </div>
  );
}

/** The three meters, today, this month and the dearest work item today, as the Spend panel and the settings draw them. */
function SpendMeters({ spend }: { spend: SpendView }) {
  return (
    <>
      <SpendMeter label="Models today" meter={spend.today} />
      <SpendMeter label="This month" meter={spend.month} />
      {spend.dearest ? (
        <SpendMeter label="Dearest work item today" note={`#${spend.dearest.workItem}`} meter={spend.dearest} />
      ) : (
        <p className="help">No work item has spent anything on models today.</p>
      )}
    </>
  );
}

/** When the day's spend starts again from nothing. */
const RESETS = 'resets at 00:00 UTC';

/** The Spend group, as the settings draw it for a visitor, under who changes them: the meters, under a label. */
export function SpendGroup({ spend }: { spend: SpendView }) {
  return (
    <div className="ctl-group">
      <span className="label">
        <span>Spend</span>
        <span>{RESETS}</span>
      </span>
      <SpendMeters spend={spend} />
    </div>
  );
}

/**
 * The Spend panel, the last of the bottom row's right column, for everyone: the meters, who sets the caps, and the
 * way to them. Nothing in it is a control, so it reads the same to Martin and to a visitor but for that line.
 */
export function SpendPanel({ spend, admin }: { spend: SpendView; admin: Admin }) {
  const martin = admin.kind === 'martin';
  return (
    <article className="panel spend opens" aria-labelledby="spend-title">
      <div className="panel-head">
        <h2 id="spend-title">Spend</h2>
        <span className="label">{RESETS}</span>
      </div>
      <div className="ctl-group">
        <SpendMeters spend={spend} />
      </div>
      <p className="help">
        {martin
          ? 'Each cap is yours to set within its ceiling in the settings. Raising one asks for your passkey again.'
          : 'Martin sets each cap within its ceiling, signed in with his passkey, and every change is an event for all to see.'}
      </p>
      <div className="links">
        <a className="opens-link" href="?view=settings">
          {martin ? 'Settings' : 'Models and spend caps'}
        </a>
      </div>
    </article>
  );
}

/** Who a line is said to: Martin, signed in, or anyone else, who reads of him. */
type Viewer = 'martin' | 'visitor';

/** What each autonomy level means, to Martin and to anyone else. */
const MEANS: Record<Autonomy, Record<Viewer, string>> = {
  supervised: {
    martin: 'You approve every merge and every release, but the factory’s own deploy pins, which merge on their own.',
    visitor:
      'Martin approves every merge and every release, but the factory’s own deploy pins, which merge on their own.',
  },
  guarded: {
    martin: 'Low-risk changes and the scan’s moves merge on their own. A major, and anything risky, waits for you.',
    visitor: 'Low-risk changes and the scan’s moves merge on their own. A major, and anything risky, waits for Martin.',
  },
  'lights-out': {
    martin:
      'Risky changes ship too, on the gates and the canary alone. Releases, improvements, code-owned paths and anything out of scope still wait for you.',
    visitor:
      'Risky changes ship too, on the gates and the canary alone. Releases, improvements, code-owned paths and anything out of scope still wait for Martin.',
  },
};

/** Who may set the app's repository's variables: Martin. */
const ONLY: Record<Viewer, string> = { martin: 'you', visitor: 'Martin' };

/**
 * Lights-out's note, while it is chosen: the review gate reads the level from a variable of the app's repository, which
 * only Martin can set, and the line from this setting, so the stricter of the two wins.
 */
const LightsOutLine = ({ viewer }: { viewer: Viewer }) => (
  <span className="ctl-note">
    Also needs <code>AUTONOMY</code> set to <code>lights-out</code> in the app’s repository, which only {ONLY[viewer]}{' '}
    can set.
  </span>
);

/** Lights-out's whole note, in the passkey's dialog that chooses it. */
const LIGHTS_OUT_NOTE = (
  <p className="ctl-note">
    <b>Lights-out takes two settings.</b> This one, and <code>AUTONOMY</code> set to <code>lights-out</code> in the
    app’s repository on GitHub, which only you can set. The line reads this one, and the review gate reads the variable,
    so the stricter wins: with only one of them set, risky changes still wait for you, as under Guarded. The gate names
    the rule that passed each pull request, and the line adds one to the queue only by a rule this level allows.
    Lights-out is never the default.
  </p>
);

const TAKE_LABEL: Record<TakeKind, string> = {
  every: 'Every ticket',
  'next-few': 'The next few',
  'just-one': 'Just one',
};

/**
 * What the line takes, tightest first, as Autonomy's levels are: the key sits on each choice looser than the one in
 * force. The vocabulary lists them loosest first.
 */
const TAKES: readonly TakeKind[] = [...LOOSEST_FIRST].reverse();

/** What the line will do with a choice but the next few, which `Count` says: with none set, it takes every ticket. */
function takeWords(kind: Exclude<TakeKind, 'next-few'>): string {
  switch (kind) {
    case 'every':
      return 'The oldest open ticket of the highest severity, one after another, then each improvement Martin asked for, oldest first, for as long as the line runs.';
    case 'just-one':
      return 'Only the work items chosen, one added at a time, each carried to its end however many are chosen after it. Each leaves the list as it closes, and every other work item stays where it is.';
  }
}

/** A take as Martin sends it: the admin service stamps when the next few start. */
type TakeBody =
  | { kind: 'every' }
  | { kind: 'next-few'; count: number }
  | { kind: 'just-one'; add: string }
  | { kind: 'just-one'; remove: string };

/** What Martin may send: one change, as `POST /admin/line/controls` takes it, or a switch of alerts to his phone. */
type Change = { autonomy: Autonomy } | { newWork: boolean } | { autoRollback: boolean } | { take: TakeBody } | Phone;
type Phone = { phone: boolean };

/** A wider take, as the passkey's dialog says it. */
const takeAsked = (take: Take) =>
  take.kind === 'every'
    ? 'The line takes every ticket, and each improvement after them.'
    : take.kind === 'next-few'
      ? `The line takes the next ${take.count === 1 ? 'work item' : `${take.count} work items`}, counted from now.`
      : 'The line takes only the work items chosen.';

/** A group's place in the panel, so a refusal shows under the control that was pressed. */
type Where = 'autonomy' | 'switches' | 'take' | 'alerts';

/** Martin's writes from Controls: each change, its passkey asked for when the service asks, and a refusal kept. */
function useChange(admin: Admin) {
  const writes = useWrite(admin.kind === 'martin' ? admin.session.token : undefined);
  // Where the last change was pressed, so what the service said of it shows there.
  const [pressed, setPressed] = useState<Where | undefined>(undefined);
  const change = async (where: Where, body: Change, asked: Asked): Promise<boolean> => {
    if (admin.kind !== 'martin') return false;
    const path = where === 'alerts' ? '/admin/alerts/phone' : '/admin/line/controls';
    const written = await writes.send(path, body, {
      passkey: asked,
      // Moved only by a write that is refused, as it says why: one pressed while another is under way is not sent,
      // and leaves the other's refusal under the control that was pressed for it.
      words: (got) => {
        setPressed(where);
        return serviceSaid(got);
      },
    });
    return written.kind === 'done';
  };
  /** What the service said of the last change, if it was pressed in this group. */
  const said = (where: Where) => (pressed === where ? writes.refusal : undefined);
  return { busy: writes.busy, said, change, fresh: writes.fresh };
}

type Changer = ReturnType<typeof useChange>;

/** Whether a change asks for the passkey again, as the access table says of the action it is. */
const asks = (change: ControlChange) => CONTROL_STEP_UP[controlAction(change)];

function AutonomyGroup({ controls, viewer, changer }: { controls: ControlsView; viewer: Viewer; changer: Changer }) {
  const id = useId();
  const { autonomy } = controls;
  const martin = viewer === 'martin';
  return (
    <div className="ctl-group">
      <span className="label" id={`${id}-autonomy`}>
        <span>Autonomy</span>
      </span>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset needs a legend, and the group's label is above it */}
      <div className={`seg ${martin ? '' : 'ro-seg'}`} role="group" aria-labelledby={`${id}-autonomy`}>
        {LEVELS.map((level) => {
          const change: ControlChange = { control: 'autonomy', before: autonomy, after: level };
          return (
            <button
              key={level}
              type="button"
              aria-pressed={level === autonomy}
              disabled={!martin}
              aria-disabled={(martin && changer.busy) || undefined}
              onClick={() => {
                if (level === autonomy) return;
                void changer.change(
                  'autonomy',
                  { autonomy: level },
                  {
                    title: asks(change) ? 'Loosen autonomy' : 'Tighten autonomy',
                    what: (
                      <>
                        <b>
                          Autonomy goes from {AUTONOMY[autonomy]} to {AUTONOMY[level]}.
                        </b>{' '}
                        {MEANS[level].martin}
                        {level === 'lights-out' && LIGHTS_OUT_NOTE}
                      </>
                    ),
                    why: 'Loosening autonomy lets more ship without you',
                  },
                );
              }}
            >
              {AUTONOMY[level]}
              {martin && !changer.fresh && level !== autonomy && asks(change) && <Key />}
            </button>
          );
        })}
      </div>
      {/* Every level's words, laid in one place, with only the chosen one shown: the box is as tall as the longest at
          any width, so nothing under it moves when the level changes. Lights-out's carries its note. */}
      <p className="help means">
        {LEVELS.map((level) => (
          <span
            key={level}
            className={level === autonomy ? 'chosen' : undefined}
            aria-hidden={level !== autonomy || undefined}
          >
            {MEANS[level][viewer]}
            {level === 'lights-out' && <LightsOutLine viewer={viewer} />}
          </span>
        ))}
      </p>
      <Refusal text={changer.said('autonomy')} />
    </div>
  );
}

function Switch({
  label,
  note,
  off = false,
  on,
  live,
  keyed,
  busy,
  onToggle,
}: {
  label: string;
  note: ReactNode;
  /** Its words say what is off that guards something: drawn darker than a note. */
  off?: boolean;
  on: boolean;
  /** Martin may press it; otherwise it is drawn read-only. */
  live: boolean;
  /** Pressing it asks for the passkey again. */
  keyed: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={on}
      disabled={!live}
      aria-disabled={(live && busy) || undefined}
      onClick={() => {
        if (!busy) onToggle();
      }}
    >
      <span>
        <span className="switch-what">
          {label}
          {keyed && <Key />}
        </span>
        <small className={off ? 'off' : undefined}>{note}</small>
      </span>
      <span className="track" aria-hidden="true" />
    </button>
  );
}

/**
 * What auto-rollback does, on and off, to Martin and to anyone else. The switch covers what the analysis judges of the
 * canary against its baseline, errors and latency; the journeys are a Job, which Argo Rollouts ends only passed or
 * failed, so a failed journeys check rolls a canary back whatever the switch says (`apps/factory/src/release/analysis.ts`).
 */
const ROLLBACK: Record<'on' | 'off', Record<Viewer, string>> = {
  on: {
    martin:
      'On: a canary the analysis judges bad rolls back by itself. Off, errors or latency judged bad would pause it for you instead.',
    visitor:
      'On: a canary the analysis judges bad rolls back by itself. Off, errors or latency judged bad would pause it for Martin instead.',
  },
  off: {
    martin:
      'Off: a canary whose errors or latency the analysis judges bad pauses for you, in Needs you, instead of rolling back. A failed journeys check still rolls it back, and Stop the line still aborts one.',
    visitor:
      'Off: a canary whose errors or latency the analysis judges bad pauses for Martin, in Needs you, instead of rolling back. A failed journeys check still rolls it back, and Stop the line still aborts one.',
  },
};

function SwitchesGroup({ controls, viewer, changer }: { controls: ControlsView; viewer: Viewer; changer: Changer }) {
  const martin = viewer === 'martin';
  const { newWork, autoRollback } = controls;
  const autoRollbackOff: ControlChange = { control: 'auto-rollback', before: autoRollback, after: !autoRollback };
  return (
    <div className="ctl-group">
      <span className="label">
        <span>Switches</span>
      </span>
      <div className="switches">
        <Switch
          label="Agents take new work"
          note="Off: each agent finishes its step, and nothing new is started."
          on={newWork}
          live={martin}
          keyed={false}
          busy={changer.busy}
          onToggle={() =>
            void changer.change(
              'switches',
              { newWork: !newWork },
              {
                title: newWork ? 'Stop agents taking new work' : 'Let agents take new work',
                what: <b>Agents take new work: {newWork ? 'off' : 'on'}.</b>,
                why: 'The admin service asks for it',
              },
            )
          }
        />
        {/* Off overrides a guardrail, so it asks for the passkey again; on asks for nothing. */}
        <Switch
          label="Auto-rollback"
          note={ROLLBACK[autoRollback ? 'on' : 'off'][viewer]}
          off={!autoRollback}
          on={autoRollback}
          live={martin}
          keyed={martin && !changer.fresh && asks(autoRollbackOff)}
          busy={changer.busy}
          onToggle={() =>
            void changer.change(
              'switches',
              { autoRollback: !autoRollback },
              autoRollback
                ? {
                    title: 'Turn off auto-rollback',
                    what: (
                      <>
                        <b>Auto-rollback: off.</b> A canary whose errors or latency the analysis judges bad pauses for
                        you, in Needs you, instead of rolling back, until you promote or abort it. A failed journeys
                        check still rolls it back, and Stop the line still aborts one.
                      </>
                    ),
                    why: 'Turning auto-rollback off overrides a guardrail',
                  }
                : {
                    title: 'Turn on auto-rollback',
                    what: (
                      <>
                        <b>Auto-rollback: on. A canary the analysis judges bad rolls back by itself.</b> One already
                        paused for you stays paused until you promote or abort it.
                      </>
                    ),
                    why: 'The admin service asks for it',
                  },
            )
          }
        />
      </div>
      <Refusal text={changer.said('switches')} />
    </div>
  );
}

/**
 * Alerts: whether they reach the phone, every one at its level, or none. They reach it through Pushover, with the keys
 * `make up` gives Alertmanager from the Keychain, so they reach the phone of whoever runs the factory, Martin's. Only off
 * asks for the passkey.
 */
function AlertsGroup({ on, viewer, changer }: { on: boolean; viewer: Viewer; changer: Changer }) {
  const martin = viewer === 'martin';
  return (
    <div className="ctl-group">
      <span className="label">
        <span>Alerts</span>
      </span>
      <div className="switches">
        <Switch
          label={martin ? 'Alerts to your phone (Pushover)' : 'Alerts to Martin’s phone'}
          note={DASHBOARD}
          on={on}
          live={martin}
          keyed={martin && !changer.fresh && on && PHONE_STEP_UP['phone.off']}
          busy={changer.busy}
          onToggle={() =>
            void changer.change(
              'alerts',
              { phone: !on },
              { title: 'Stop alerts to your phone', what: <b>{DASHBOARD}</b>, why: 'It keeps every page from you' },
            )
          }
        />
      </div>
      <Refusal text={changer.said('alerts')} />
    </div>
  );
}

const DASHBOARD = 'Off: none reaches the phone. Grafana’s Alerts dashboard still shows every one.';

/** How many the next few's field offers first. */
const FIRST_FEW = 3;

/** What Martin is choosing under What the line takes, before he sets it: how many, or Just one's first work item. */
type Draft = { kind: 'next-few'; count: string } | { kind: 'just-one' };

/** The next few a count would set, as the admin service would make it, or none while it is not one policy allows. */
function nextFewOf(count: string, now: number): Take | undefined {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > TAKE.most) return undefined;
  // Whatever the number, they count again from now.
  return { kind: 'next-few', count: n, since: new Date(now).toISOString() };
}

/** The next few in force, as they are counted: how many have been taken, never more than were asked for, and are left. */
function counted(take: Take, nextFew: ControlsView['nextFew']) {
  if (take.kind !== 'next-few') return undefined;
  const taken = Math.min(nextFew?.taken ?? 0, take.count);
  return { of: take.count, taken, left: take.count - taken, since: nextFew?.since ?? Date.parse(take.since) };
}

type Counted = NonNullable<ReturnType<typeof counted>>;

/** The next few in force: how many are left to take, a segment for each, filled once taken, and what happens then. */
function Count({ count, viewer }: { count: Counted; viewer: Viewer }) {
  const { of, taken, left, since } = count;
  return (
    <>
      <div className="take-count">
        <span>{left ? `${left} left to take` : of === 1 ? 'All taken' : `All ${of} taken`}</span>
        <span className="mono">
          {taken} of {of}
          <span className="sr"> taken</span>
        </span>
      </div>
      {/* The figures say it in words; the segments draw them. */}
      <span className="take-pips" aria-hidden="true">
        {Array.from({ length: of }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a segment is its place in the count
          <i key={i} className={i < taken ? 'on' : undefined} />
        ))}
      </span>
      <p className="help">
        Since {shortWhen(since)}.{' '}
        {left
          ? 'Then nothing new; each is carried to its end.'
          : `Nothing new until ${viewer === 'martin' ? 'you ask' : 'Martin asks'} for more; those taken are carried to their end.`}
      </p>
    </>
  );
}

/** What asking again part-way does to the count in force: it starts again, and what was left is not added. */
const replaces = (count: Counted | undefined) =>
  count?.left ? `Replaces the ${count.left} left: the count starts again.` : undefined;

/**
 * Asking for the next few: a number, and one button that says what it will do. It is there whatever the count in force,
 * so the same number can be asked for again, and it fills once the count is spent. It says "more" only then, when
 * nothing is left for the number to replace.
 */
function Ask({
  typed,
  after,
  count,
  keyed,
  busy,
  onType,
  onAsk,
}: {
  typed: string;
  /** The take the number would set, or none while it is not one policy allows. */
  after: Take | undefined;
  /** The next few in force, if they are. */
  count: Counted | undefined;
  keyed: boolean;
  busy: boolean;
  onType: (typed: string) => void;
  onAsk: () => void;
}) {
  const n = Number(typed);
  const spent = count?.left === 0;
  const note = replaces(count);
  const step = (by: 1 | -1) => {
    const to = Math.max(1, Math.min(TAKE.most, Math.trunc(n || 0) + by));
    // At an end the button stays focusable, and does nothing.
    const end = after !== undefined && to === n;
    return (
      <button
        type="button"
        className="take-by"
        aria-label={by > 0 ? 'One more' : 'One fewer'}
        aria-disabled={end || undefined}
        onClick={() => !end && onType(String(to))}
      >
        {by > 0 ? '+' : '−'}
      </button>
    );
  };
  return (
    <>
      <form
        className="take-ask"
        onSubmit={(event) => {
          event.preventDefault();
          if (after && !busy) onAsk();
        }}
      >
        <span className="take-step">
          {step(-1)}
          <input
            type="number"
            aria-label="How many"
            min={1}
            max={TAKE.most}
            step={1}
            value={typed}
            onChange={(event) => onType(event.currentTarget.value)}
          />
          {step(1)}
        </span>
        <button
          type="submit"
          className={`btn small${spent ? ' primary' : ''}`}
          disabled={!after}
          aria-disabled={busy || undefined}
        >
          {!after
            ? `From 1 to ${TAKE.most}`
            : !count
              ? `Take the next ${n}`
              : spent
                ? `Take ${n} more`
                : `Take ${n} from now`}
          {after && keyed && <Key />}
        </button>
      </form>
      {note && <p className="help">{note}</p>}
    </>
  );
}

/** The take a button offers, as it would first set it: the next few at the field's first number, Just one with one. */
const offered = (kind: TakeKind): Take =>
  kind === 'every'
    ? { kind }
    : kind === 'next-few'
      ? { kind, count: FIRST_FEW, since: new Date().toISOString() }
      : { kind, workItems: ['1'] };

/** A stage's name, as the line's stations say it. */
const stageName = (stage: Stage) => stage[0]?.toUpperCase() + stage.slice(1);

/** Whether a work item matches what Martin typed in the picker: its number from the start, or any of its words. */
function matches(choice: Choice, typed: string): boolean {
  const words = typed.trim().toLowerCase().replace(/^#/, '');
  if (!words) return true;
  return choice.workItem.startsWith(words) || `${choice.title} ${choice.what}`.toLowerCase().includes(words);
}

/**
 * The picker: a field that narrows the open work by number or words, and the list it narrows, as a combobox. The
 * arrows move through the list, Enter chooses, Escape closes it; a press chooses too.
 */
function Picker({
  offers,
  keyed,
  onChoose,
  onClose,
}: {
  offers: readonly Choice[];
  keyed: boolean;
  onChoose: (workItem: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState('');
  const [active, setActive] = useState(0);
  const shown = offers.filter((choice) => matches(choice, typed));
  const at = Math.min(active, shown.length - 1);
  const optionId = (workItem: string) => `${id}-${workItem}`;
  // The picker opens at Martin's press, to be typed in.
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <div className="pick">
      <label className="label" htmlFor={`${id}-q`}>
        Add a work item{keyed && <Key />}
      </label>
      <div className="pick-row">
        <input
          id={`${id}-q`}
          className="field"
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={shown[at] ? optionId(shown[at].workItem) : undefined}
          autoComplete="off"
          ref={field}
          placeholder="A number or some words"
          value={typed}
          onChange={(event) => {
            setTyped(event.currentTarget.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (shown.length) setActive((at + (event.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const chosen = shown[at];
              if (chosen) onChoose(chosen.workItem);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            }
          }}
        />
        <button type="button" className="btn small" onClick={onClose}>
          Cancel
        </button>
      </div>
      <div className="pick-list" role="listbox" id={`${id}-list`} aria-label="Open work items">
        {shown.length === 0 && (
          <div className="pick-none">
            {offers.length ? 'No open work item matches.' : 'Every open work item is chosen already.'}
          </div>
        )}
        {shown.map((choice, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the field above takes the keys, as a combobox's list does
          <div
            key={choice.workItem}
            id={optionId(choice.workItem)}
            role="option"
            // Reached by the field's arrows, as a combobox's options are, never by Tab.
            tabIndex={-1}
            aria-selected={i === at}
            // Pressed, the field keeps its focus.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChoose(choice.workItem)}
          >
            <Glyph name={choice.category} />
            <span className="pick-title">
              <span className="mono">#{choice.workItem}</span> {choice.title}
            </span>
            <span className="pick-what">
              {choice.what}
              {choice.stage && ` · at ${stageName(choice.stage)}`}
            </span>
          </div>
        ))}
      </div>
      <p className="help">Open tickets and improvements, newest first.</p>
    </div>
  );
}

/** Just one's work items, chosen and still open, each where it stands: one not yet taken may be taken back. */
function Chosen({
  chosen,
  martin,
  busy,
  onRemove,
}: {
  chosen: readonly Choice[];
  martin: boolean;
  busy: boolean;
  onRemove: (workItem: string) => void;
}) {
  if (!chosen.length) {
    return <p className="chosen-empty">Nothing chosen: the line takes nothing new until a work item is added.</p>;
  }
  return (
    <ul className="take-chosen" aria-label="Chosen work items">
      {chosen.map((choice) => (
        <li key={choice.workItem}>
          <Glyph name={choice.category} />
          <span className="chosen-title">
            <span className="mono">#{choice.workItem}</span> {choice.title}
          </span>
          {martin && !choice.taken ? (
            <button
              type="button"
              className="chosen-x"
              aria-label={`Take #${choice.workItem} back`}
              title="Take it back, unless the line has just taken it"
              aria-disabled={busy || undefined}
              onClick={() => !busy && onRemove(choice.workItem)}
            >
              <Glyph name="cross" />
            </button>
          ) : (
            <span />
          )}
          <span className={`chosen-where${choice.taken ? '' : ' untaken'}`}>
            {!choice.taken
              ? 'No step recorded yet'
              : choice.stage
                ? stageName(choice.stage)
                : 'Taken, and waits to come back onto the line'}
          </span>
        </li>
      ))}
    </ul>
  );
}

function TakeGroup({
  controls,
  choices,
  viewer,
  changer,
}: {
  controls: ControlsView;
  choices: Choices;
  viewer: Viewer;
  changer: Changer;
}) {
  const martin = viewer === 'martin';
  const { take, nextFew } = controls;
  const id = useId();
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  // A first work item chosen from another take: Just one stays pressed, with no picker, until its event arrives.
  const [arriving, setArriving] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  // Focus goes to Add another once it is drawn, after a choice or a close of the picker.
  const focusAdd = useRef(false);
  useEffect(() => {
    if (arriving && take.kind === 'just-one') {
      setArriving(false);
      setDraft(undefined);
    }
    if (focusAdd.current && addRef.current) {
      focusAdd.current = false;
      addRef.current.focus();
    }
  });
  const pressed = draft?.kind ?? take.kind;
  const count = counted(take, nextFew);
  // The number offers what was last asked for until Martin changes it.
  const typed = draft?.kind === 'next-few' ? draft.count : count ? String(count.of) : undefined;
  const after = typed === undefined ? undefined : nextFewOf(typed, Date.now());
  const chosen = take.kind === 'just-one' ? choices.chosen : [];
  const offers = choices.open.filter((choice) => !chosen.some((c) => c.workItem === choice.workItem));
  // Adding one, from whatever is in force: the key shows where the access table asks for the passkey again.
  const adding: ControlChange = {
    control: 'take',
    before: take,
    after: { kind: 'just-one', workItems: [...chosen.map((c) => c.workItem), '0'] },
  };

  const set = async (next: Take) => {
    const body: TakeBody = next.kind === 'next-few' ? { kind: 'next-few', count: next.count } : { kind: 'every' };
    const done = await changer.change(
      'take',
      { take: body },
      {
        // The next few count again from now, fewer too: with some taken already, that may be more work.
        title: next.kind === 'next-few' ? 'Count the next few from now' : 'Take more work',
        what: (
          <>
            <b>{takeAsked(next)}</b>
            {next.kind === 'next-few' && count?.left ? ` ${replaces(count)}` : ''}
          </>
        ),
        why:
          next.kind === 'next-few'
            ? 'Counting again may take more work, and raise spend'
            : 'Taking more work raises spend',
      },
    );
    if (done) setDraft(undefined);
  };

  const add = async (workItem: string) => {
    const done = await changer.change(
      'take',
      { take: { kind: 'just-one', add: workItem } },
      {
        title: 'Take more work',
        what: (
          <b>
            {chosen.length
              ? `The line takes #${workItem} too, and carries it to its end, as it does those chosen already.`
              : `The line takes only #${workItem}, and carries it to its end.`}
          </b>
        ),
        why: 'Taking more work raises spend',
      },
    );
    if (!done) return;
    setPicking(false);
    focusAdd.current = true;
    if (take.kind === 'just-one') setDraft(undefined);
    else setArriving(true);
  };

  const remove = (workItem: string) =>
    void changer.change(
      'take',
      { take: { kind: 'just-one', remove: workItem } },
      {
        title: 'Take a work item back',
        what: <b>The line will not take #{workItem}.</b>,
        why: 'Taking work back',
      },
    );

  const closePicker = () => {
    setPicking(false);
    setDraft(undefined);
    // Back to Add another under Just one; from another take the picker's press goes with it.
    focusAdd.current = take.kind === 'just-one';
  };

  return (
    <div className="ctl-group">
      <span className="label" id={`${id}-label`}>
        <span>What the line takes</span>
      </span>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset needs a legend, and the group's label is above it */}
      <div className={`seg ${martin ? '' : 'ro-seg'}`} role="group" aria-labelledby={`${id}-label`}>
        {TAKES.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={kind === pressed}
            disabled={!martin}
            aria-disabled={(martin && changer.busy) || undefined}
            onClick={() => {
              if (changer.busy) return;
              setPicking(false);
              setArriving(false);
              if (kind === 'every') {
                setDraft(undefined);
                if (take.kind !== 'every') void set({ kind: 'every' });
                return;
              }
              if (kind === take.kind) return setDraft(undefined);
              setDraft(kind === 'next-few' ? { kind, count: String(FIRST_FEW) } : { kind });
            }}
          >
            {TAKE_LABEL[kind]}
            {martin &&
              !changer.fresh &&
              kind !== take.kind &&
              asks({ control: 'take', before: take, after: offered(kind) }) && <Key />}
          </button>
        ))}
      </div>
      {pressed !== 'next-few' ? (
        <p className="help">{takeWords(pressed)}</p>
      ) : count ? (
        <Count count={count} viewer={viewer} />
      ) : (
        <p className="help">
          Until you choose, the line still takes {take.kind === 'every' ? 'every ticket' : 'only the work items chosen'}
          .
        </p>
      )}
      {pressed === 'just-one' && take.kind === 'just-one' && (
        <Chosen chosen={chosen} martin={martin} busy={changer.busy} onRemove={remove} />
      )}
      {martin && pressed === 'just-one' && !arriving && (take.kind !== 'just-one' || picking) && (
        <Picker
          offers={offers}
          keyed={!changer.fresh && asks(adding)}
          onChoose={(workItem) => !changer.busy && void add(workItem)}
          onClose={closePicker}
        />
      )}
      {martin && pressed === 'just-one' && take.kind === 'just-one' && !picking && (
        <button
          ref={addRef}
          type="button"
          className="btn small take-add"
          aria-disabled={changer.busy || undefined}
          onClick={() => !changer.busy && setPicking(true)}
        >
          {chosen.length ? 'Add another' : 'Add a work item'}
          {!changer.fresh && asks(adding) && <Key />}
        </button>
      )}
      {martin && typed !== undefined && pressed === 'next-few' && (
        <Ask
          typed={typed}
          after={after}
          count={count}
          keyed={after !== undefined && !changer.fresh && asks({ control: 'take', before: take, after })}
          busy={changer.busy}
          onType={(value) => setDraft({ kind: 'next-few', count: value })}
          onAsk={() => after && void set(after)}
        />
      )}
      <Refusal text={changer.said('take')} />
    </div>
  );
}

/**
 * The line's controls: Autonomy, Switches and What the line takes, as Controls and the settings page draw them. Each
 * place keeps its own refusal and busy state; both read the same controls in force, so a change made in one shows in
 * the other as its event arrives.
 */
export function LineControls({ controls, choices, admin }: { controls: ControlsView; choices: Choices; admin: Admin }) {
  const viewer: Viewer = admin.kind === 'martin' ? 'martin' : 'visitor';
  const changer = useChange(admin);
  return (
    <>
      <AutonomyGroup controls={controls} viewer={viewer} changer={changer} />
      <SwitchesGroup controls={controls} viewer={viewer} changer={changer} />
      <TakeGroup controls={controls} choices={choices} viewer={viewer} changer={changer} />
    </>
  );
}

/** The key to the key, for Martin: what the glyph after a control means. */
export function KeyLegend() {
  return (
    <span className="legend">
      <Glyph name="key" className="glyph key" /> asks for your passkey again, unless you gave it in the last five
      minutes.
    </span>
  );
}

interface ControlsProps {
  /** The page's profile, whose default says whether alerts reach the phone before Martin switches them. */
  profile: Profile;
  controls: ControlsView;
  /** Just one's choices: those chosen and still open, and the open work Martin may add. */
  choices: Choices;
  admin: Admin;
  /** Opens Guardrails' sheet, which its line on the guardrails names. */
  onGuardrails: () => void;
}

/** The Controls panel, the first of the bottom row's right column: the line's controls and Alerts, nothing else. */
export function Controls({ profile, controls, choices, admin, onGuardrails }: ControlsProps) {
  const martin = admin.kind === 'martin';
  const changer = useChange(admin);
  return (
    <article className="panel controls" aria-labelledby="controls-title">
      <div className="panel-head">
        <h2 id="controls-title">Controls</h2>
        {!martin && <span className="label">Read only</span>}
      </div>
      <LineControls controls={controls} choices={choices} admin={admin} />
      <AlertsGroup
        on={phoneInForce(profile, controls.phone)}
        viewer={martin ? 'martin' : 'visitor'}
        changer={changer}
      />
      <p className="help">
        Gates, image signing and the egress fence are always on: they have no switch, and{' '}
        <button type="button" className="linkish" onClick={onGuardrails}>
          Guardrails
        </button>{' '}
        shows each one’s last proof.
        {martin && (
          <>
            {' '}
            <KeyLegend />
          </>
        )}
      </p>
      {!martin && (
        <p className="help">
          Only Martin changes these, signed in with his passkey, and every change is an event for all to see.
        </p>
      )}
      <div className="links">
        <a href="?view=audit">Audit log</a>
      </div>
    </article>
  );
}
