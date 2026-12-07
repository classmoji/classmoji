import { join } from 'node:path';
import { removeClientSourceMaps } from './clientSourceMaps.js';

export default {
  ssr: true,
  // One chunk per route module, as before React Router 8 made splitting the
  // default. No route here exports clientLoader, clientAction,
  // clientMiddleware or HydrateFallback, so today there is nothing to split.
  splitRouteModules: false,
  // The client's source maps are not published: see clientSourceMaps.js. A
  // development build keeps them (nothing serves it).
  buildEnd: ({ reactRouterConfig, viteConfig }) => {
    if (viteConfig.mode !== 'production') return;
    removeClientSourceMaps(join(reactRouterConfig.buildDirectory, 'client'));
  },
};
