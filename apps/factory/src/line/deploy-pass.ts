/**
 * The line's pass over the app's deploy pull request
 * (docs/COMPONENTS/RELEASE-AND-VERIFY.md#the-deploy-pull-requests-state): it tells it what it carries, and records where
 * it stands on each work item held for it. `deploy.ts` decides what is recorded, and when the line adds it to the merge
 * queue.
 */
import type { Controls } from '../../../../policy/line.ts';
import type { DeployProposal } from '../github/deploy-proposals.ts';
import { DEPLOYS } from '../github/deploy-targets.ts';
import { type Carry, MAX_CARRIES } from '../github/deploy-words.ts';
import { APP_REPOSITORY } from '../repositories.ts';
import type { LineContext } from './context.ts';
import {
  buildsToRecord,
  type HeldForDeploy,
  latestBuild,
  latestDeploy,
  recordBuilds,
  recordDeploys,
} from './deploy.ts';
import { type Carried, carried } from './release.ts';
import { fold, type LineEvent } from './state.ts';

export interface DeployPassOptions extends LineContext {
  /** Martin's autonomy level in force now. */
  merging: () => Pick<Controls, 'autonomy'>;
  /** The work items the line acts on under Just one now, or null for every one. */
  only: () => readonly string[] | null;
  /** Whether the line leaves a work item alone now: a step is in hand, or what a dry run left on it is not ended. */
  leftAlone: (workItem: string) => boolean;
}

export class DeployPass {
  readonly #o: DeployPassOptions;
  /** What the deploy pull request was last told it carries, with its number and commit; unknown after a start. */
  #described: string | undefined;

  constructor(options: DeployPassOptions) {
    this.#o = options;
  }

  /**
   * The app's deploy pull request, once a minute: tells it what it carries, unless the line acts on one work item only,
   * and records where it stands for each held work item it carries (`deploy.ts`), that one's included, adding it to the
   * merge queue once its checks have passed when the gate passed it as an exact pin and Martin's controls allow. What it
   * carries is read once for both; a failure of one leaves the other to go on. Then whether the newest build, which no
   * pull request may carry yet, is signed, for each held work item it carries and the pull request does not.
   */
  async pass(): Promise<void> {
    const { github, repo, log } = this.#o;
    const target = DEPLOYS.find((t) => t.repo === repo);
    if (!target) return;
    const proposal = await github.read('deployProposal', repo, { branch: target.branch });
    // Without a commit to start from, or with one GitHub never had, there is no range to look in.
    // A failure to work out what it carries leaves the records of pull requests already known to be read.
    const carries = proposal
      ? await carried(this.#o, proposal.commit, proposal.pinned ?? undefined).catch((error: unknown) => {
          log.warn({ err: error }, 'could not work out what the deploy pull request carries');
          return undefined;
        })
      : undefined;
    if (this.#o.only() === null && proposal && carries) {
      await this.#describeDeploy(proposal, carries).catch((error: unknown) =>
        log.warn({ err: error }, 'could not say what the deploy pull request carries'),
      );
    }
    const held: HeldForDeploy[] = [];
    for (const item of await this.#o.queue.free()) {
      if (item.stage !== 'held' || this.#o.leftAlone(item.workItem)) continue;
      const { raw } = await this.#o.workItems.raw(item.workItem);
      const { hold } = fold(raw as LineEvent[]);
      if (hold?.cause === 'deploy') {
        held.push({ workItem: item.workItem, recorded: latestDeploy(raw, hold), build: latestBuild(raw, hold) });
      }
    }
    if (!held.length) return;
    await recordDeploys(
      {
        github,
        repo,
        log,
        append: (workItem, drafts) => this.#o.workItems.append(workItem, drafts),
        now: this.#o.now,
        // The app's deploy pull request alone may go to the merge queue by the line, never the factory's own. Acting
        // on those Martin chose, the line adds it only when it carries no other, as the release watch leaves a release
        // that carries another to the whole line.
        ...(repo === APP_REPOSITORY ? { merging: this.#o.merging() } : {}),
        mayEnqueue: this.#o.only() === null || (carries ?? []).every((c) => this.#o.only()?.includes(c.workItem)),
      },
      proposal,
      new Set((carries ?? []).map((c) => c.workItem)),
      held,
    );
    await this.#builds(target.branch, proposal, carries, held);
  }

  /**
   * Records whether the deploy watch's newest build is signed on each held work item it carries and the open proposal
   * does not (`recordBuilds`). Not while what the proposal carries is unknown: a work item it carries waits for its
   * pull request, not its build.
   */
  async #builds(
    branch: string,
    proposal: DeployProposal | null,
    carries: Carried[] | undefined,
    held: HeldForDeploy[],
  ): Promise<void> {
    const { github, repo, log } = this.#o;
    if (proposal && !carries) return;
    try {
      const build = await github.read('deployBuild', repo, { branch });
      const byProposal = new Set((carries ?? []).map((c) => c.workItem));
      if (!buildsToRecord(build, held, byProposal) || !build) return;
      const byBuild = await carried(this.#o, build.commit, build.pinned ?? undefined);
      if (!byBuild) return;
      await recordBuilds(
        { append: (workItem, drafts) => this.#o.workItems.append(workItem, drafts), log },
        build,
        new Set(byBuild.map((c) => c.workItem)),
        byProposal,
        held,
      );
    } catch (error) {
      log.warn({ err: error }, 'could not read whether the build that carries the held work items is signed');
    }
  }

  /**
   * Tells the app's open deploy pull request which work items it carries (`carried`): each whose latest fix merged
   * after the commit the app runs (the last promoted release's, else the one pinned now), up to the one the pull
   * request runs. A dry run's merge commit, which GitHub never had, is in no range. The worker leaves a body that says
   * the same as it is; the line does not ask again until the list or the pull request changes.
   */
  async #describeDeploy(proposal: DeployProposal, carries: Carried[]): Promise<void> {
    const { github, repo, log } = this.#o;
    // The latest merges by name, and the rest counted.
    const named: Carry[] = carries
      .slice(-MAX_CARRIES)
      .map((c) => ({ ...c, title: c.title ?? `Work item ${c.workItem}` }));
    const more = carries.length - named.length;
    const deploy = { number: proposal.number, commit: proposal.commit, carries: named, ...(more ? { more } : {}) };
    const said = JSON.stringify(deploy);
    if (said === this.#described) return;
    let changed: boolean;
    try {
      // It names no work item: a deploy carries many.
      changed = await github.act('describeDeploy', repo, deploy);
    } catch (error) {
      // Merged or moved on since the watch last looked: its next pass says which pull request is open.
      if ((error as { status?: number }).status === 409) {
        log.debug({ number: proposal.number, commit: proposal.commit }, 'the deploy pull request moved on: later');
        return;
      }
      throw error;
    }
    this.#described = said;
    if (changed) {
      log.info(
        { number: proposal.number, commit: proposal.commit, carries: named.map((c) => c.workItem) },
        'said what the deploy pull request carries',
      );
    }
  }
}
