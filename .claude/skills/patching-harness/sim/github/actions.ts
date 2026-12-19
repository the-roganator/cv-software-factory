/** Actions (being written by another hand). */
import type { ArtifactFile, RunnerGitHub, RunRecord } from '../ports.ts';
import type { FakeGitHub } from './github.ts';
import type { Route } from './http.ts';
import type { Repository } from './state.ts';

export class Actions {
  readonly #gh: FakeGitHub;
  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }
  routes(): Route[] {
    return [];
  }
  registerWorkflows(_repo: Repository): void {}
  createRun(_repo: string, _run: Parameters<RunnerGitHub['createRun']>[1]): RunRecord {
    void this.#gh;
    throw new Error('not yet');
  }
  startRun(_runId: number): void {}
  createJob(_runId: number, _name: string): { id: number } {
    throw new Error('not yet');
  }
  completeJob(
    _jobId: number,
    _conclusion: string,
    _steps: { name: string; conclusion: string }[],
    _log: string,
  ): void {}
  completeRun(_runId: number, _conclusion: string): void {}
  annotate(_runId: number, _annotations: unknown[]): void {}
  uploadArtifact(_runId: number, _name: string, _files: ArtifactFile[]): void {}
  artifact(_repo: string, _runId: number, _name: string): ArtifactFile[] | undefined {
    return undefined;
  }
  serveBlob(_url: URL): Response {
    return new Response('Not Found', { status: 404 });
  }
}
