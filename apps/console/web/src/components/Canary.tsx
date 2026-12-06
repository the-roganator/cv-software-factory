/**
 * The Canary panel: the release in flight against the version it would replace, for everyone, full width under the
 * line. It is always there; before the first release, it is one line. Under the steps and the measures are Martin's controls: buttons for
 * him, and for a visitor the same controls as labels beside what each does.
 */
import { cutShort, type ReleaseControl } from '@software-factory/events';
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Admin } from '../admin.ts';
import { clockSeconds, duration, isCommit, shortVersion, times } from '../format.ts';
import type { CanaryView, Carried, Measured, Release } from '../projection/index.ts';
import {
  ALLOWED,
  abortWords,
  actingWords,
  afterFigures,
  BACKGROUND,
  broughtLabel,
  type Control,
  CUT,
  controlsOf,
  type Fig,
  failedAfter,
  failedFigures,
  failedLooks,
  figureOf,
  firstMeasured,
  horizon,
  JUDGED,
  judgedSaid,
  keepsLastLook,
  keptVerdict,
  liveFigures,
  lookOf,
  lookVerdict,
  MEASURES,
  measureLabel,
  measuring,
  nextLookDue,
  nextWords,
  note,
  ownTitle,
  ownWords,
  phaseOf,
  pointsAfter,
  pointsOf,
  rollouts,
  room,
  SIGNALLED,
  type Switched,
  sawOf,
  showsMeasures,
  skippedFrom,
  standing,
  stepLeft,
  stepPhase,
  stoppedBy,
  type Tone,
  type VerdictPhase,
  waitsForAnalysis,
  written,
} from '../projection/release.ts';
import { Dialog } from './Dialog.tsx';
import { Glyph, type GlyphName } from './Glyph.tsx';
import { ToolMark } from './Logos.tsx';
import { type Asked, Key } from './StepUp.tsx';
import { Refusal } from './Words.tsx';
import { useWrite } from './Write.tsx';

/** A measure's verdict, from the analysis's own phases: in flight is ink, only a pass is green, a failure is warm. */
export const VERDICT: Record<VerdictPhase, [word: string, tone: Tone, glyph: GlyphName]> = {
  successful: ['passed', 'ok', 'check'],
  failed: ['failed', 'attn', 'cross'],
  running: ['measuring', 'signal', 'ring'],
  pending: ['waiting', 'faint', 'dash'],
  error: ['could not measure', 'faint', 'dash'],
  // Judged bad with auto-rollback off, which Argo Rollouts calls inconclusive: the line holds the canary for Martin.
  inconclusive: ['held · waits for Martin', 'attn', 'ring'],
  // Stopped before it judged anything, when another measure or the release ended its run.
  stopped: ['not finished', 'faint', 'dash'],
  // A measure the analysis judged bad in a canary Martin then aborted: a rollback all the same.
  judged: ['judged bad', 'attn', 'cross'],
  dry: ['recorded', 'faint', 'dash'],
  none: ['not measured', 'faint', 'dash'],
};

/** A verdict in words, in its tone, with its glyph. */
type Said = [word: string, tone: Tone, glyph: GlyphName];

function Words({ said: [word, tone, glyph] }: { said: Said }) {
  return (
    <span className={`v tone-${tone}`}>
      <Glyph name={glyph} />
      {word}
    </span>
  );
}

/**
 * A verdict, and for a measure a rollback failed, how many of its looks failed when the event counted them, and by how
 * much the last went over: "failed twice · 64 ms over".
 */
export function Verdict({
  phase,
  looks,
  over,
}: {
  phase: keyof typeof VERDICT;
  looks?: number | undefined;
  over?: string | undefined;
}) {
  const [word, tone, glyph] = VERDICT[phase];
  const counted = looks === undefined ? word : `${word} ${times(looks)}`;
  return <Words said={[over ? `${counted} · ${over}` : counted, tone, glyph]} />;
}

/** How long the bar takes to run from one step's weight to the next. */
const SURGE_MS = 1300;

/**
 * A step up, while the page watches: the bar runs from the weight before to the new one, eased, with a lit head, and
 * the stop it reaches comes up with a ring going out from it as the bar gets there, while the stop it leaves takes its
 * mark; a release that starts while the page is open runs up from nothing. The Rollout moves the traffic at once; the
 * run is the page's, to say that it moved. It is all the browser's: one Web Animation for the bar, and CSS for the
 * rest, started by data attributes React does not draw, so nothing renders while it runs. A load, or motion off,
 * draws the bar where it is.
 */
function useSurge(id: string, weight: number, motion: boolean) {
  const fill = useRef<HTMLSpanElement>(null);
  const stops = useRef<HTMLOListElement>(null);
  const was = useRef({ id, weight });
  useLayoutEffect(() => {
    const before = was.current;
    was.current = { id, weight };
    const bar = fill.current;
    const list = stops.current;
    // A release that starts while the page watches runs up from nothing to its first step.
    const start = before.id === id ? before.weight : 0;
    if (!motion || !bar || !list || weight <= start) return;
    const marked = [...list.querySelectorAll<HTMLElement>('li[data-weight]')].flatMap((li) => {
      const at = Number(li.dataset.weight);
      const surge = at === weight ? 'reached' : at === start ? 'left' : undefined;
      if (surge) li.dataset.surge = surge;
      return surge ? [li] : [];
    });
    const run = bar.animate([{ width: `${start}%` }, { width: `${weight}%` }], {
      duration: SURGE_MS,
      easing: 'cubic-bezier(0.65, 0, 0.35, 1)',
    });
    bar.dataset.surge = '';
    list.dataset.surging = '';
    const done = () => {
      delete bar.dataset.surge;
      delete list.dataset.surging;
      for (const li of marked) delete li.dataset.surge;
    };
    // The stop's own animations end a little after the bar's.
    const timer = setTimeout(done, SURGE_MS + 1000);
    return () => {
      clearTimeout(timer);
      run.cancel();
      done();
    };
  }, [id, weight, motion]);
  return { fill, stops };
}

/**
 * How far the bar reaches: the canary's weight, or, promoted early, the step Martin promoted it from, unless its
 * analysis had judged it: he is on the stop, and what it skipped is dashed.
 */
function barFrom(r: Release): number | undefined {
  const skipped = skippedFrom(r);
  return skipped && Math.max(skipped.weight, 0);
}

/**
 * What the panel says, but for the bar: through a step up the page watches, what it said before, until the bar lands,
 * so a promotion is said as the bar reaches all of the traffic, not as it sets out. Worked out as it draws, so no part
 * of the panel draws the new step first; the one render of its own is the landing. A new release, a load, or motion
 * off says it at once.
 */
function useLanded<T>(id: string | undefined, weight: number, motion: boolean, value: T): T {
  // What the panel last said in full, and of which step: it stays so through a step up.
  const said = useRef({ id, weight, value });
  const latest = useRef(value);
  const [, land] = useState(0);
  const rising = motion && id !== undefined && said.current.id === id && weight > said.current.weight;
  useLayoutEffect(() => {
    latest.current = value;
    if (!rising) said.current = { id, weight, value };
  });
  useLayoutEffect(() => {
    if (!rising) return;
    const timer = setTimeout(() => {
      said.current = { id, weight, value: latest.current };
      land((n) => n + 1);
    }, SURGE_MS);
    return () => clearTimeout(timer);
  }, [rising, id, weight]);
  return rising ? said.current.value : value;
}

/** The steps: a bar that is the canary's share of the traffic, with a stop at each step's weight. */
function Steps({ r, tone, motion }: { r: Release; tone: Tone; motion: boolean }) {
  const { end } = r;
  const skipped = skippedFrom(r);
  const from = barFrom(r);
  const weight = from ?? r.weight;
  const { fill, stops } = useSurge(r.id, weight, motion);
  return (
    <div className={`steps-track ${r.dryRun ? 'dry' : ''}`} style={{ '--surge': `${SURGE_MS}ms` } as CSSProperties}>
      <span className="rl" />
      <span ref={fill} className={`fill tone-${r.dryRun ? 'faint' : tone}`} style={{ width: `${weight}%` }} />
      {from !== undefined && <span className="skip" style={{ left: `${from}%` }} />}
      {r.steps[0] && r.steps[0].weight >= 10 && (
        <span className="origin" aria-hidden="true">
          0%
        </span>
      )}
      <ol ref={stops} aria-label="The canary’s steps">
        {r.steps.map(({ weight, pauseSeconds: pause, analysis }, index) => {
          // Only a step the analysis judges is measured: a plan may hold its weight twice, a pause and then a judgement.
          const m = analysis ? r.measured.find((x) => x.weight === weight) : undefined;
          let [cls, t, glyph, how]: [string, Tone, GlyphName | '', string] = ['', 'faint', '', 'to come'];
          if (end && end.kind !== 'promoted' && weight === end.weight)
            [cls, t, glyph, how] = [
              'done cut',
              'attn',
              end.kind === 'rolled-back' ? 'cross' : 'dash',
              `${CUT[stoppedBy(end) ?? 'rolled-back']} here`,
            ];
          else if (m || (end?.kind === 'promoted' && weight === 100)) {
            const [word, tone, mark] = VERDICT[r.dryRun ? 'dry' : m ? stepPhase(m) : 'successful'];
            [cls, t, glyph, how] = ['done', tone, mark, word];
          } else if (skipped && weight === from)
            [cls, glyph, how] = skipped.byMartin
              ? ['by', 'person', 'Martin promoted it here']
              : ['by here', '', 'promoted here'];
          else if (from !== undefined && (weight > from || analysis) && weight < 100) [cls, how] = ['over', 'skipped'];
          else if (!end && index === r.step && r.judgedBad)
            [cls, t, glyph, how] = ['done', 'attn', 'ring', 'judged bad here, waiting for Martin'];
          else if (!end && index === r.step) [cls, how] = ['now', analysis ? 'measuring now' : 'here now'];
          else if (index < r.step) [cls, how] = ['done', analysis ? 'passed' : 'not judged'];
          const held =
            weight === 100
              ? 'all'
              : !r.planned
                ? ''
                : (pause === null ? 'waits' : pause % 60 ? `${pause}s` : `${pause / 60}min`) +
                  (analysis ? '' : ' · not judged');
          return (
            <li
              key={`${weight}-${pause}-${analysis}`}
              className={`stop ${cls} tone-${t}`}
              style={{ left: `${weight}%` }}
              data-weight={weight}
            >
              <i>{glyph && <Glyph name={glyph} />}</i>
              <b>{weight}%</b>
              <small>{held}</small>
              <span className="sr">, {how}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** How long a figure counts up to its new value. */
const COUNT_MS = 650;

/**
 * A cell whose figure a look changes. When a new look lands it counts up from the figure before, writing React's own
 * text node through a ref each frame, so nothing renders while it counts (the console's rule for anything that runs
 * every frame), and the cell comes up from faint to its own colour. Nothing moves. With motion off, the figure is
 * simply written.
 */
function Fresh({
  fig: { value, text, unit },
  look,
  motion,
  className,
  children,
}: {
  fig: Fig;
  look: number | undefined;
  motion: boolean;
  className: string;
  children?: ReactNode;
}) {
  const cell = useRef<HTMLTableCellElement>(null);
  const was = useRef({ look, value });
  // What React draws now: a count cut short ends there, not at the figure it was counting to.
  const drawn = useRef(text);
  drawn.current = text;
  useLayoutEffect(() => {
    const before = was.current;
    was.current = { look, value };
    const td = cell.current;
    if (!td || !motion || look === undefined || before.look === undefined || before.look === look) return;
    td.classList.remove('landed');
    // Read a layout, so the animation starts again from its beginning.
    void td.offsetWidth;
    td.classList.add('landed');
    const node = td.firstChild;
    const from = before.value;
    if (value === null || from === null || from === value || !(node instanceof Text)) return;
    node.nodeValue = written(unit, from);
    // Timed by the frames' own clock, from the first, and never back: a clock that jumps, either way, ends the count
    // or holds it, and cannot carry the figure outside the two it counts between.
    let start: number | undefined;
    let k = 0;
    let frame = requestAnimationFrame(function step(now) {
      start ??= now;
      k = Math.max(k, Math.min(1, (now - start) / COUNT_MS));
      node.nodeValue = written(unit, from + (value - from) * (1 - (1 - k) ** 3));
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => {
      cancelAnimationFrame(frame);
      node.nodeValue = drawn.current;
    };
  }, [look, value, unit, motion]);
  return (
    <td ref={cell} className={className}>
      {text}
      {children}
    </td>
  );
}

const [W, H] = [150, 30];

/** Martin's promotion, in a measure's line: a mark in the tone of a release that reached all of the traffic. */
function Promoted({ x }: { x: number }) {
  return (
    <>
      <line className="go" x1={x} x2={x} y1={0} y2={H} />
      <circle className="go-dot" cx={x} cy={0} r={2.5} />
    </>
  );
}

/**
 * A measure over the release, under the trend column: errors and latency as a line each for the canary (ink) and the
 * baseline (faint), with the limit dashed and warm, and a dotted tick at each step; the requests as a bar with a mark
 * at the least the window needs; the journeys as a dot for each run, hollow and warm for one that failed. Promoted early, a
 * mark says when, and the canary's line goes on over a wash, beside the dotted level of the version before. It is drawn
 * for the eye: the figures and the verdict beside it say the same in words.
 */
function Trend({ r, name }: { r: Release; name: string }) {
  const [from, to] = horizon(r);
  const x = (at: number) => 3 + ((at - from) / Math.max(1, to - from)) * (W - 6);
  const skipped = skippedFrom(r);
  const go = skipped && x(skipped.at);
  if (name === 'enough-requests') {
    const n = (r.after.at(-1) ?? lookOf(r, name))?.figures?.canary.requests;
    const min = BACKGROUND.minRequests;
    const top = Math.max(3 * min, n ?? 0);
    return (
      <td className="trend" aria-hidden="true">
        {n != null && (
          <span className={`reqbar ${n >= min ? 'enough' : ''}`}>
            <span className="f" style={{ width: `${(n / top) * 100}%` }} />
            <i className="m" style={{ left: `${(min / top) * 100}%` }} />
          </span>
        )}
      </td>
    );
  }
  if (name === 'journeys') {
    // A run Argo Rollouts stopped before it finished is no run of the checks.
    const runs = r.looks.filter((l) => l.measures.some((m) => m.name === name && !cutShort(m)));
    return (
      <td className="trend" aria-hidden="true">
        {(runs.length > 0 || go !== undefined) && (
          <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
            {runs.map((l) => (
              <circle
                key={l.at}
                className={l.measures.some((m) => m.name === name && m.phase === 'failed') ? 'pip bad' : 'pip'}
                cx={x(l.at)}
                cy={H / 2}
                r={3.5}
              />
            ))}
            {go !== undefined && <Promoted x={go} />}
          </svg>
        )}
      </td>
    );
  }
  const points = name === 'errors' || name === 'latency' ? pointsOf(r, name) : [];
  const after = name === 'errors' || name === 'latency' ? pointsAfter(r, name) : [];
  const last = after.at(-1) ?? points.at(-1);
  if (!last && go === undefined) return <td className="trend" aria-hidden="true" />;
  const before = after.at(-1)?.before ?? null;
  const all = [
    ...points.flatMap((p) => [p.canary, p.baseline, p.limit]),
    ...after.map((p) => p.canary),
    ...(before === null ? [] : [before, before + ALLOWED[name === 'latency' ? 'latency' : 'errors']]),
  ];
  if (!all.length) all.push(0);
  const pad = (Math.max(...all) - Math.min(...all)) * 0.12 || 1;
  const [lo, hi] = [Math.min(...all) - pad, Math.max(...all) + pad];
  const y = (v: number) => H - 2 - ((v - lo) / (hi - lo)) * (H - 4);
  const line = (k: 'canary' | 'baseline' | 'limit') =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)} ${y(p[k]).toFixed(1)}`).join(' ');
  const canary = [...points, ...after]
    .map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)} ${y(p.canary).toFixed(1)}`)
    .join(' ');
  const ticks = [...r.measured.map((m) => m.at), ...(r.end ? [] : [r.until ?? 0])].filter(
    (at) => at > from && at <= to,
  );
  return (
    <td className="trend" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
        {ticks.map((at) => (
          <line key={at} className="tick" x1={x(at)} x2={x(at)} y1={0} y2={H} />
        ))}
        <path className="lim" d={line('limit')} />
        <path className="bl" d={line('baseline')} />
        {go !== undefined && last && after.length > 0 && (
          <rect className="wash" x={go} y={0} width={Math.max(0, x(last.at) - go)} height={H} />
        )}
        {go !== undefined && last && after.length > 0 && before !== null && (
          <path className="bl held" d={`M${go.toFixed(1)} ${y(before).toFixed(1)} H${x(last.at).toFixed(1)}`} />
        )}
        <path className="cn" d={canary} />
        {go !== undefined && <Promoted x={go} />}
        {last && after.length > 0 && <circle className="pt" cx={x(last.at)} cy={y(last.canary)} r={2.6} />}
        {points.map((p) =>
          p.failed || p === last ? (
            <circle
              key={p.at}
              className={p.failed ? 'pt over' : 'pt'}
              cx={x(p.at)}
              cy={y(p.canary)}
              r={p === last ? 2.6 : 2.2}
            />
          ) : null,
        )}
      </svg>
    </td>
  );
}

/**
 * Calls `draw` with the time now once a second while the console's clock runs, counted on from `t`. What it draws it
 * writes through refs, so the panel never renders for it; a clock that stands still (a recording, `?t=`) draws nothing
 * more.
 */
function useEachSecond(t: number, ticking: boolean, draw: (now: number) => void) {
  const latest = useRef(draw);
  latest.current = draw;
  useEffect(() => {
    if (!ticking) return;
    const from = Date.now();
    const timer = setInterval(() => latest.current(t + Date.now() - from), 1000);
    return () => clearInterval(timer);
  }, [t, ticking]);
}

/**
 * Writes new words into the one text node React drew in an element, so React's next render finds its own node there
 * and draws over it: setting `textContent` would put a node of its own in its place, which React never updates.
 */
function rewrite(el: HTMLElement | null, words: string) {
  const node = el?.firstChild;
  if (node instanceof Text) node.nodeValue = words;
}

/** The console's clock, for the parts of the panel that move with it. */
export interface Clock {
  t: number;
  /** Whether it moves on by itself: live, and not pinned by `?t=`. */
  ticking: boolean;
  motion: boolean;
}

const STILL: Clock = { t: 0, ticking: false, motion: false };

/**
 * The measures: as each look of the background analysis lands while the release is in flight, or at the latest step
 * measured. Before the first step is measured and before any look, the same rows wait for it, with no figures, each
 * measuring. With looks, a column draws each measure over the release. Promoted early, it goes on with the looks after
 * the promotion, the version's figures now beside the version before's; until the first, and for an abort before a step
 * was measured, it keeps the last look.
 */
function Measures({
  r,
  m,
  until,
  clock: { t, ticking, motion } = STILL,
}: {
  r: Release;
  m: Measured | undefined;
  until?: number | undefined;
  clock?: Clock;
}) {
  // A step that judged the canary bad is the story: its own figures, not the latest look's.
  const live = measuring(r) && !(r.judgedBad && m && m.at === r.judgedBad.at);
  const after = r.after.at(-1);
  const kept = !after && keepsLastLook(r);
  const trend = r.looks.length > 0 || after !== undefined;
  // A look the line did not take (the work item closed) is not waited for: past due a while, it is no longer said.
  const due = nextLookDue(r, t);
  const next = useRef<HTMLSpanElement>(null);
  const nextLook = due ? r.nextLook : undefined;
  useEachSecond(t, ticking && (live || r.end?.kind === 'promoted') && nextLook !== undefined, (now) => {
    if (nextLook !== undefined) rewrite(next.current, nextWords(nextLook - now));
  });
  const failedOf = (name: string) => (r.end?.kind === 'rolled-back' ? r.end.failed.filter((f) => f.name === name) : []);
  const { judgedBad } = r;
  return (
    <table className={`measures ${trend ? 'trended' : ''}`}>
      <caption className="label">
        {judgedBad ? (
          `At the ${judgedBad.weight}% step · judged bad ${clockSeconds(judgedBad.at)}`
        ) : after || kept ? (
          <>
            {after
              ? `At all the traffic · last look ${clockSeconds(after.at)}`
              : `At the ${r.looks.at(-1)?.weight}% step · last look ${clockSeconds(r.looks.at(-1)?.at ?? 0)}`}
            {nextLook !== undefined && (
              <>
                {' · '}
                <span ref={next}>{nextWords(nextLook - t)}</span>
              </>
            )}
          </>
        ) : live ? (
          <>
            At the {r.weight}% step · {r.until === undefined ? 'measuring' : `measuring until ${clockSeconds(r.until)}`}
            {nextLook !== undefined && (
              <>
                {' · '}
                <span ref={next}>{nextWords(nextLook - t)}</span>
              </>
            )}
          </>
        ) : m ? (
          <>
            At the {m.weight}% step ·{' '}
            {r.dryRun ? `recorded ${clockSeconds(m.at)} by the dry run` : `measured ${clockSeconds(m.at)}`}
            {r.end && failedAfter(r.end, m) && ` · failed ${clockSeconds(r.end.at)}`}
          </>
        ) : (
          `At the ${r.weight}% step · measuring until ${until === undefined ? '' : clockSeconds(until)}`
        )}
      </caption>
      <colgroup>
        <col className="name" />
        <col className="fig" />
        <col className="fig base" />
        {trend && <col className="tr" />}
        <col className="vd" />
      </colgroup>
      <thead>
        <tr>
          <th className="label">Measure</th>
          <th className="label">{after ? 'Now' : 'Canary'}</th>
          <th className="label base">{after ? 'Before' : 'Baseline'}</th>
          {trend && <th className="label tr">Over the release</th>}
          <th className="label">Verdict</th>
        </tr>
      </thead>
      <tbody>
        {MEASURES.map(([name, label, rule]) => {
          const since = after && afterFigures(r, name);
          if (since) {
            const warm = since.kind === 'warm';
            const [, tone, glyph] = since.kind === 'warm' ? (['', 'attn', 'ring'] as const) : VERDICT[since.kind];
            return (
              <tr key={name} className={warm ? 'failed' : ''}>
                <td>
                  {label}
                  <small className="measure-rule">{rule}</small>
                </td>
                <Fresh className="mono" fig={since.now} look={after.at} motion={motion}>
                  <span className="base-inline">before {since.before.text}</span>
                </Fresh>
                <td className="mono base">{since.before.text}</td>
                <Trend r={r} name={name} />
                <td>
                  <Words said={[since.words, tone, glyph]} />
                </td>
              </tr>
            );
          }
          if (live || kept) {
            const { words, kind, ruled } = kept ? keptVerdict(r, name) : lookVerdict(r, name);
            const [word, tone, glyph] = kind === 'warm' ? (['', 'attn', 'ring'] as const) : VERDICT[kind];
            const { canary, baseline } = liveFigures(r, name);
            const latest = lookOf(r, name);
            const look = latest?.at;
            const message = latest?.measures.find((x) => x.name === name)?.message;
            return (
              <tr key={name} className={ruled ? 'failed' : ''}>
                <td>
                  {label}
                  <small className="measure-rule">{rule}</small>
                </td>
                <Fresh className="mono" fig={canary} look={look} motion={motion}>
                  <span className="base-inline">baseline {baseline.text}</span>
                </Fresh>
                <Fresh className="mono base" fig={{ ...baseline, value: null }} look={look} motion={motion} />
                <Trend r={r} name={name} />
                <td>
                  <Words said={[words || word, tone, glyph]} />
                  {kind === 'error' && message && <small>{message}</small>}
                </td>
              </tr>
            );
          }
          const measure = m?.stepped.analysis.measures.find((x) => x.name === name);
          const phase = m ? phaseOf(r, m, name) : 'running';
          // How far over its limit the rollback's look of it went, where one run failed it and said by how much.
          const condemned = phase === 'failed' || phase === 'judged';
          // And the figures that look compared, not the step's, which passed before it.
          const atFailure = condemned ? failedFigures(r.end, name) : undefined;
          const [canary, baseline] = atFailure
            ? [atFailure.canary, atFailure.baseline]
            : m
              ? [figureOf(r, m, name, 'canary'), figureOf(r, m, name, 'baseline')]
              : ['—', '—'];
          const [f, ...more] = condemned ? failedOf(name) : [];
          const over =
            f && !more.length && JUDGED.has(name) && f.value !== null && f.limit !== null
              ? `${room(name, f.value, f.limit)} over`
              : undefined;
          return (
            <tr key={name} className={condemned || phase === 'inconclusive' ? 'failed' : ''}>
              <td>
                {label}
                <small className="measure-rule">{rule}</small>
              </td>
              <td className="mono">
                {canary}
                <span className="base-inline">baseline {baseline}</span>
              </td>
              <td className="mono base">{baseline}</td>
              {trend && <Trend r={r} name={name} />}
              <td>
                <Verdict phase={phase} looks={condemned ? failedLooks(r.end, name) : undefined} over={over} />
                {phase === 'error' && measure?.message && <small>{measure.message}</small>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * How far through its step the canary is, while the step's pause ends by itself: the step in words, the time left,
 * and a bar. The bar is one Web Animation for the step, which the browser runs on its own, set to where the clock is;
 * with the clock still, or motion off, it is drawn where the clock is, and moved on each second through a ref.
 */
function StepTime({ r, clock: { t, ticking, motion } }: { r: Release; clock: Clock }) {
  const bar = useRef<HTMLSpanElement>(null);
  const left = useRef<HTMLSpanElement>(null);
  const run = useRef<Animation | undefined>(undefined);
  const now = useRef(t);
  now.current = t;
  const { since, until } = r;
  const on = !r.end && !r.paused && !r.acting && since !== undefined && until !== undefined;
  // Past its pause, a judged step waits for its analysis to end, however long that takes: no time left to count.
  const over = on && waitsForAnalysis(r, t);
  const runs = on && ticking && motion;
  const done = (at: number) =>
    since === undefined || until === undefined
      ? 0
      : Math.min(1, Math.max(0, (at - since) / Math.max(1, until - since)));
  useLayoutEffect(() => {
    const el = bar.current;
    if (!runs || !el || since === undefined || until === undefined) return;
    const animation = el.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
      duration: Math.max(1, until - since),
      fill: 'both',
    });
    animation.currentTime = now.current - since;
    run.current = animation;
    return () => {
      animation.cancel();
      run.current = undefined;
    };
  }, [runs, since, until]);
  // The clock moves on every ten seconds: the animation is set to it again, never restarted.
  useLayoutEffect(() => {
    if (run.current && since !== undefined) run.current.currentTime = t - since;
  }, [t, since]);
  useEachSecond(t, on && ticking, (at) => {
    if (until !== undefined) rewrite(left.current, stepLeft(until - at));
    if (!run.current && bar.current) bar.current.style.transform = `scaleX(${done(at)})`;
  });
  if (!on) return null;
  const analysed = r.steps[r.step]?.analysis;
  return (
    <div className="steptime">
      <span className="label">
        {r.dryRun
          ? `The ${r.weight}% step, as the dry run records it`
          : `${analysed ? 'Measuring' : 'Holding at'} the ${r.weight}% step`}
      </span>
      <span className={`left${over ? '' : ' mono'}`} ref={left}>
        {stepLeft(until - t)}
      </span>
      <span className="bar" aria-hidden="true">
        <span ref={bar} style={runs ? undefined : { transform: `scaleX(${done(t)})` }} />
      </span>
    </div>
  );
}

/** A rollback: the measures where it failed, the analysis's words, and the ticket its signal opened. */
function Rollback({ r, onOpen }: { r: Release; onOpen: (item: string) => void }) {
  const { end } = r;
  if (end?.kind !== 'rolled-back') return null;
  const m = r.measured.at(-1);
  return (
    <>
      {showsMeasures(r) ? (
        <Measures r={r} m={m} />
      ) : (
        <>
          {!m && (
            <p className="canary-note first">
              No step was measured: it rolled back {duration(end.at - r.startedAt)} into the {end.weight}% step, so the
              failed measure is the whole story.
            </p>
          )}
          <table className="measures">
            <thead>
              <tr>
                <th className="label">Failed</th>
                <th className="label">What the analysis saw</th>
                <th className="label">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {end.failed.map((f, i) => {
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a measure can fail in more than one of the attempt's analyses, and an event's list never changes
                  <tr key={i} className="failed">
                    <td>
                      {measureLabel(f.name)}
                      {f.value !== null && ownWords(f.message, end.reason) && <small>{f.message}</small>}
                    </td>
                    <td>{sawOf(f, end.reason)}</td>
                    <td>
                      <Verdict phase={end.by === 'martin' ? 'judged' : 'failed'} looks={f.failures} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <p className="words">{end.reason}</p>
      {end.ticket && (
        <p className="canary-note">
          A rollback is a signal: triage {SIGNALLED[end.ticket.how]} <Item item={end.ticket} titled onOpen={onOpen} />.
        </p>
      )}
    </>
  );
}

/**
 * An analysis that could not judge the canary: the step it could not judge, or, when the background analysis erred
 * between steps, the measures it could not take; then the analysis's words.
 */
function ErrorEnd({ r }: { r: Release }) {
  const { end } = r;
  if (end?.kind !== 'errored') return null;
  const m = r.measured.at(-1);
  return (
    <>
      {showsMeasures(r) ? (
        <Measures r={r} m={m} />
      ) : !end.errored.length ? (
        <p className="canary-note first">
          The analysis ended in Error before any measure did: its words below are all it said.
        </p>
      ) : (
        <table className="measures">
          <thead>
            <tr>
              <th className="label">Not measured</th>
              <th className="label">The analysis’s words</th>
              <th className="label">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {end.errored.map((e) => (
              // The line names each measure once.
              <tr key={e.name}>
                <td>{measureLabel(e.name)}</td>
                <td>{ownWords(e.message, end.reason) ?? '—'}</td>
                <td>
                  <Verdict phase="error" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="words">{end.reason}</p>
    </>
  );
}

function Item({ item, titled, onOpen }: { item: Carried; titled: boolean; onOpen: (item: string) => void }) {
  return (
    <button type="button" className="linkish" onClick={() => onOpen(item.number)}>
      #{item.number}
      {titled && ` ${item.title}`}
    </button>
  );
}

/**
 * What a release with none of the line's work brings, under its title: each pull request by its number, with its
 * title when there are several, since the panel's title has the first alone. The last words say none is the line's,
 * unless one is, a fix whose work item closed after it merged, which no release carries, or one may be, among those
 * it only counts.
 */
function Brings({ r }: { r: Release }) {
  const { brings } = r;
  if (!brings) return <>Martin’s own change or a dependency update, not the line’s work.</>;
  if (!brings.changes.length) return <>Nothing merged since the version before: the same code, going out again.</>;
  const several = brings.changes.length > 1;
  return (
    <>
      Brings
      {brings.changes.slice(0, SHOWN_BROUGHT).map((b) => (
        <span key={b.commit}>
          <span className="mono">{broughtLabel(b)}</span>
          {several && ` ${b.title}`}
        </span>
      ))}
      {brings.changes.length + brings.more > SHOWN_BROUGHT && (
        <span>and {brings.changes.length + brings.more - SHOWN_BROUGHT} more</span>
      )}
      {/* A fix of the line's whose work item closed after its merge is carried by no release, and is still the line's. */}
      {!brings.more && !brings.changes.some((b) => b.workItem) && (
        <span>{several ? 'None of it is the line’s work.' : 'Not the line’s work.'}</span>
      )}
    </>
  );
}

/** The most pull requests the panel names of those a release brings: the rest are counted. */
const SHOWN_BROUGHT = 4;

/** What the step-up dialog says of each control that asks for the passkey. */
const ASKED: Partial<Record<ReleaseControl, (r: Release, c: Control) => Asked>> = {
  promote: (r, c) => ({
    title: 'Promote the canary',
    what: `${shortVersion(r.version)} moves to ${c.to}% of the traffic now.`,
    why: 'Promoting ships to more people',
  }),
  'promote-fully': (r) => ({
    title: 'Promote the canary',
    what: (
      <>
        <b>
          {shortVersion(r.version)} takes all the traffic now{r.judgedBad && ', past the analysis’s verdict'}.
        </b>{' '}
        Verify then asks each ticket’s sense whether it cleared.
      </>
    ),
    why: r.judgedBad ? 'Promoting past the analysis’s verdict ships to everyone' : 'Promoting ships to everyone',
  }),
  retry: (r) => ({
    title: 'Retry the release',
    what: `${shortVersion(r.version)}’s canary starts again from its first step.`,
    why: 'Retrying ships again',
  }),
};

/**
 * Martin's acts on a release: each control, its passkey asked for where the access table asks, and Abort behind a
 * dialog that says what it does; what the admin service refused, or warned of, kept to say. The Canary panel's controls
 * and the Needs-you card of a canary paused for him act through it, so the two are the same controls.
 */
function useActs(r: Release, admin: Admin, controls: readonly Control[]) {
  const writes = useWrite(admin.kind === 'martin' ? admin.session.token : undefined);
  const { busy, refusal, fresh } = writes;
  const [aborting, setAborting] = useState(false);
  const act = (c: Control) => {
    const route = c.action === 'promote-fully' ? 'promote' : c.action;
    const body = { release: r.id, ...(c.action === 'promote-fully' && { fully: true }) };
    return writes.send(`/admin/release/${route}`, body, {
      passkey: ASKED[c.action]?.(r, c),
      // Made, with something left undone that Martin must know of: his pause, still set after the control.
      done: (got) => (typeof got.body?.warning === 'string' ? got.body.warning : undefined),
    });
  };
  /** Presses a control: Abort asks first, in its dialog; the rest act at once, or after the passkey. */
  const press = (c: Control) => {
    if (busy) return;
    if (c.action === 'abort') setAborting(true);
    else void act(c);
  };
  const abort = controls.find((c) => c.action === 'abort');
  const dialog = aborting && abort && (
    <Dialog
      title="Abort the canary"
      onClose={() => setAborting(false)}
      actions={
        <button
          type="button"
          className="btn attn"
          onClick={() => {
            setAborting(false);
            void act(abort);
          }}
        >
          Abort
        </button>
      }
    >
      <p>{abortWords(r)}</p>
    </Dialog>
  );
  return { busy, refusal, press, dialog, fresh };
}

/**
 * Martin's controls, under the steps and the note: his buttons, each with the key while the passkey is not fresh
 * where it asks for it, and Abort behind a dialog; or for anyone else, the same controls as labels beside what each
 * does. Each names the release the panel shows, so the admin service acts on that one or none. What it did shows in
 * the panel as the events arrive: the kicker, the steps, the note.
 */
function CanaryControls({ r, admin, lineStopped }: { r: Release; admin: Admin; lineStopped: boolean }) {
  const controls = controlsOf(r, lineStopped);
  const acts = useActs(r, admin, controls);
  // None left to press, as when an act is under way: what the admin service said of the last stays said.
  if (!controls.length)
    return acts.refusal ? (
      <div className="canary-controls">
        <Refusal text={acts.refusal} />
      </div>
    ) : null;
  if (admin.kind !== 'martin') {
    return (
      <div className="canary-controls">
        <span className="label">Martin’s controls</span>
        <dl>
          {controls.map((c) => (
            <div key={c.action}>
              <dt>
                <span className="ro">{c.label}</span>
              </dt>
              <dd>{c.what}</dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }
  const off = controls.find((c) => c.off)?.off;
  return (
    <div className="canary-controls">
      <span className="label">Your controls</span>
      <div className="row">
        {controls.map((c) => (
          <button
            key={c.action}
            type="button"
            className="btn"
            title={c.what}
            disabled={c.off !== undefined}
            // Busy, it stays focusable, so focus comes back to it when a dialog it opened closes.
            aria-disabled={acts.busy || undefined}
            onClick={() => acts.press(c)}
          >
            {c.label}
            {c.stepUp && !acts.fresh && <Key />}
          </button>
        ))}
        {off && <span className="help">{off}</span>}
      </div>
      <Refusal text={acts.refusal} />
      {acts.dialog}
    </div>
  );
}

/**
 * The answers of a canary paused for Martin, as its Needs-you card lists them: the Canary panel's own controls, Promote
 * fully with the key and Abort in the alarm colour's outline, each beside what it does; for anyone else, labels.
 */
export function CanaryAnswers({ r, admin }: { r: Release; admin: Admin }) {
  const controls = controlsOf(r, false);
  const acts = useActs(r, admin, controls);
  const martin = admin.kind === 'martin';
  // Answered, and not yet recorded by the line: what is under way, in place of the answers it took away.
  if (r.acting)
    return (
      <p className="ev acting" role="status">
        {actingWords(r, r.acting, martin ? 'martin' : 'visitor', clockSeconds(r.acting.at))}
      </p>
    );
  return (
    <>
      <div className="answers">
        {controls.map((c) => (
          <div className="answer" key={c.action}>
            {martin ? (
              <button
                type="button"
                className={`btn small${c.action === 'abort' ? ' attn-line' : ''}`}
                aria-disabled={acts.busy || undefined}
                onClick={() => acts.press(c)}
              >
                {c.label}
                {c.stepUp && !acts.fresh && <Key />}
              </button>
            ) : (
              <span className="ro">{c.label}</span>
            )}
            <p>{c.what}</p>
          </div>
        ))}
      </div>
      <Refusal text={acts.refusal} />
      {acts.dialog}
    </>
  );
}

interface CanaryProps {
  view: CanaryView;
  t: number;
  onOpen: (item: string) => void;
  /** Who is looking: Martin's controls are his buttons, and everyone else's labels. */
  admin: Admin;
  /** Whether the line is stopped: a stopped line starts no canary, so Retry waits for it to start. */
  lineStopped: boolean;
  /** Whether the console's clock moves on by itself, for the step's time left and the next look. */
  ticking: boolean;
  motion: boolean;
  /** Whether auto-rollback is on, as Controls has it in force: off, a canary judged bad pauses for Martin. */
  autoRollback: boolean;
}

export function Canary({ view: now, t, onOpen, admin, lineStopped, ticking, motion, autoRollback }: CanaryProps) {
  const live = now.state === 'shown' ? now.release : undefined;
  // The bar goes to the new step at once; the rest of the panel says it as the bar lands.
  const view = useLanded(live?.id, live ? (barFrom(live) ?? live.weight) : 0, motion, now);
  if (view.state !== 'shown')
    return (
      <section className="panel canary idle" aria-labelledby="canary-title">
        <h2 id="canary-title">Canary</h2>
        <p>No release yet. Each deploy Martin merges goes out here as a canary, beside the version it would replace.</p>
      </section>
    );
  const r = view.release;
  const [word, tone, dot] = standing(r);
  const { items, image } = r;
  const title = items[0] ? items[0].title + (items.length > 1 ? ` and ${items.length - 1} more` : '') : ownTitle(r);
  const m = r.measured.at(-1);
  const first = firstMeasured(r);
  const clock = { t, ticking, motion };
  const right =
    r.end?.kind === 'rolled-back' ? (
      <Rollback r={r} onOpen={onOpen} />
    ) : r.end?.kind === 'errored' ? (
      <ErrorEnd r={r} />
    ) : r.judgedBad ? (
      <>
        <Measures r={r} m={m} clock={clock} />
        {judgedSaid(r.judgedBad).length > 0 && <p className="words">{judgedSaid(r.judgedBad).join('\n')}</p>}
      </>
    ) : (
      (measuring(r) || m || first !== undefined || r.after.length > 0 || keepsLastLook(r)) && (
        <Measures r={r} m={m} until={first} clock={clock} />
      )
    );
  const switched: Switched = { viewer: admin.kind === 'martin' ? 'martin' : 'visitor', autoRollback };
  // With auto-rollback off, or a canary paused for Martin, a failing measure needs him: the last line says so.
  const pauses = !autoRollback || r.judgedBad !== undefined;
  // The measures' table with its trend column, which takes the width it needs, after a rollback or an error too; not
  // the table of their own a rollback or an error has otherwise.
  const trended = (r.looks.length > 0 || r.after.length > 0) && showsMeasures(r);
  return (
    <section className="panel canary" aria-labelledby="canary-title">
      <div className="canary-head">
        <div>
          <p className="kick">
            <span className={`out tone-${tone}`}>
              <span className={`dot ${dot}`} aria-hidden="true" />
              {word}
            </span>
            {r.dryRun && <span className="pill pill-sample">Dry run</span>}
          </p>
          <h2 id="canary-title">{title}</h2>
          <p className="carries">
            {items.length ? (
              <>
                Carries
                {items.map((item) => (
                  <Item key={item.number} item={item} titled={items.length > 1} onOpen={onOpen} />
                ))}
              </>
            ) : (
              <Brings r={r} />
            )}
          </p>
        </div>
        <p className="rel-id mono">
          Release {r.id}
          <br />
          <b>
            {shortVersion(r.previous)} → {shortVersion(r.version)}
          </b>
          {r.commit && !isCommit(r.version) && ` · ${r.commit.slice(0, 7)}`}
          <br />
          {image
            ? `${image.digest.slice(0, 11)}…${image.digest.slice(-4)}${image.signed ? ' · signed' : ''}${image.admitted ? ' · admitted' : ''}`
            : 'no image: nothing shipped'}
        </p>
      </div>
      <div className={`canary-body ${trended ? 'trended' : ''}`}>
        <div className="canary-steps">
          <Steps r={live ?? r} tone={tone} motion={motion} />
          <StepTime r={r} clock={clock} />
          <p className="canary-note">{note(r, switched, t)}</p>
        </div>
        {right && <div className="canary-measures">{right}</div>}
        {/* A release of its own: what was pressed for another, and refused, is not said under this one. */}
        {/* What Martin can press is the release as it is now, not as the panel says it while the bar runs. */}
        <CanaryControls key={(live ?? r).id} r={live ?? r} admin={admin} lineStopped={lineStopped} />
      </div>
      <p className="help tooled">
        {rollouts(r) && <ToolMark name="argo" />}
        <span>
          {rollouts(r) ? 'Argo Rollouts’ canary' : 'The canary'} moves on by itself while every measure passes
          {pauses
            ? '. With auto-rollback off, the moment errors or latency fail it pauses for Martin, who promotes or aborts it; a failed journeys check still rolls it back.'
            : ', and rolls back by itself the moment one fails. Nobody needs to press anything.'}
        </span>
      </p>
    </section>
  );
}
