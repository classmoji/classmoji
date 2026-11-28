/**
 * The webapp's route actions, read from their source text for the web-action
 * audit manifest (routes/__tests__/webActionAudit.manifest.test.ts). The
 * reader is shared with the pages and slides apps' manifests
 * (`@classmoji/utils/testing/route-actions`, which says how intents are
 * found); this module binds it to the webapp's `app/routes`.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as reader from '@classmoji/utils/testing/route-actions';

export {
  type ActionIntent,
  type ActionSource,
  type IntentSplit,
  type RouteModule,
  type WebActionIntent,
  actionIntents,
  declarationText,
  matchingClose,
  reachableText,
  splitIntents,
  stripComments,
  withLocalCallees,
} from '@classmoji/utils/testing/route-actions';

export const ROUTES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../routes');

export const routeModules = (routesDir = ROUTES_DIR) => reader.routeModules(routesDir);

export const actionSource = (file: string, name = 'action', routesDir = ROUTES_DIR) =>
  reader.actionSource(file, name, routesDir);

export const exportsAction = (file: string, routesDir = ROUTES_DIR) =>
  reader.exportsAction(file, routesDir);

export const webActionIntents = (routesDir = ROUTES_DIR) => reader.webActionIntents(routesDir);

export const loaderSource = (file: string, routesDir = ROUTES_DIR) =>
  reader.loaderSource(file, routesDir);

export const exportsLoader = (file: string, routesDir = ROUTES_DIR) =>
  reader.exportsLoader(file, routesDir);
