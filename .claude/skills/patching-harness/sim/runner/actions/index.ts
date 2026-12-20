/**
 * The actions the workflows use, done natively, by name without the ref they are pinned at: what a step's `uses:`
 * runs. An action not here fails its job, naming it; the drift test holds the workflows to this list.
 */
import type { NativeAction } from '../action.ts';
import { appToken } from './app-token.ts';
import { download, upload } from './artifacts.ts';
import { restore, save } from './cache.ts';
import { checkout } from './checkout.ts';
import { mise } from './mise.ts';
import { uploadSarif } from './sarif.ts';

export const ACTIONS: Record<string, NativeAction> = {
  'actions/checkout': checkout,
  'jdx/mise-action': mise,
  'actions/cache/restore': restore,
  'actions/cache/save': save,
  'actions/upload-artifact': upload,
  'actions/download-artifact': download,
  'github/codeql-action/upload-sarif': uploadSarif,
  'actions/create-github-app-token': appToken,
};

/** An action's name without the ref it is pinned at: `actions/checkout@<sha>` is `actions/checkout`. */
export function actionName(uses: string): string {
  const at = uses.lastIndexOf('@');
  return at === -1 ? uses : uses.slice(0, at);
}
