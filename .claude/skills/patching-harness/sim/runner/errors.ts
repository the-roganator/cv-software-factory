/**
 * What the runner says when a workflow asks for something it does not do: the file, the line and the construct, never
 * a step silently skipped. A workflow the runner cannot run as GitHub would is a failure of the simulation, not of the
 * change it is running, so this is thrown, not turned into a job's conclusion.
 */

/** Where in a workflow a construct is: the file as the repository names it, and its line, counted from 1. */
export interface Where {
  file: string;
  line: number;
}

export class WorkflowError extends Error {
  readonly where: Where;
  constructor(where: Where, message: string) {
    super(`${where.file}:${where.line}: ${message}`);
    this.name = 'WorkflowError';
    this.where = where;
  }
}
