import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { matchRoutes, type RouteObject } from 'react-router';

import { routerArgs } from './dataRequest.helpers.ts';

/** The app directory; route files are relative to it. */
export const APP_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../app'
);

// `flatRoutes()` reads the app directory from the global the dev server sets
// (see `site-routes.spec.ts`).
(globalThis as unknown as { __reactRouterAppDirectory?: string }).__reactRouterAppDirectory =
  APP_DIRECTORY;

type ConfigEntry = {
  id?: string;
  path?: string;
  index?: boolean;
  file: string;
  children?: ConfigEntry[];
};

const toRouteObjects = (entries: ConfigEntry[]): RouteObject[] =>
  entries.map(entry => ({
    path: entry.path,
    index: entry.index,
    id: entry.id ?? entry.file,
    children: entry.children ? toRouteObjects(entry.children) : undefined,
  })) as RouteObject[];

/** The real route config (`app/routes.ts`), each `file` relative to `APP_DIRECTORY`. */
export const routeConfig = (await import('../../app/routes.ts'))
  .default as unknown as ConfigEntry[];

/** That config under the root route, as React Router's build puts it (`path: ''`). */
export const appRoutes: RouteObject[] = [
  { id: 'root', path: '', children: toRouteObjects(routeConfig) },
];

/**
 * The `pattern` and `params` React Router hands every loader of the match for
 * `pathname`: the matched routes' paths joined (`getRoutePattern`), `/` when
 * that is empty or nothing matched (the root alone), and the match's params,
 * decoded. `confined-session.spec.ts` checks this against a static handler.
 */
export const routerMatch = (
  pathname: string
): { pattern: string; params: Record<string, string | undefined> } => {
  const matches = matchRoutes(appRoutes, pathname);
  if (!matches) return { pattern: '/', params: {} };
  const pattern =
    matches
      .map(match => match.route.path)
      .filter(Boolean)
      .join('/')
      .replace(/\/\/+/g, '/') || '/';
  return { pattern, params: { ...matches[matches.length - 1].params } };
};

/** The root loader's args for a raw request URL, as React Router builds them. */
export const rootLoaderArgs = (raw: string, init?: RequestInit) => {
  const args = routerArgs(raw, init);
  return { ...args, ...routerMatch(args.url.pathname) };
};
