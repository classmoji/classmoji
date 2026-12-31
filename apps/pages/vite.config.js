import { reactRouter } from '@react-router/dev/vite';
import { defaultClientConditions, defaultServerConditions, defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { mojishellPlugin } from '@classmoji/ui-components/mojishell/vite';
import path from 'node:path';
import { READER_ISLAND_ENTRY, readerIslandAssetsPlugin } from './readerIslandAssets.js';

// The Sentry plugins a build keeps: the config `buildEnd` reads, hidden source
// maps and Sentry's bundler plugin. The others add a tunnel route and a hook to
// the server build for the React Router SDK's server side, which is not used:
// the server reports through `@sentry/node`, started by server/sentry.ts.
const SENTRY_BUILD_PLUGINS = new Set([
  'sentry-react-router-config-injector',
  'sentry-react-router-update-source-map-setting',
  'sentry-vite-plugin',
]);

// CSS is built for Vite 8's default browsers (`build.cssTarget`), except that
// media-query range syntax (`width >= 40rem`) is lowered to min-width and
// max-width: Safari and iOS 15.4-16.3 render nearly all of this CSS but not range
// syntax, and would lose every breakpoint. Older browsers (below Chrome/Edge
// 111, Firefox 113, Safari 15.4) were already unsupported: the theme colours
// are oklch() and the utilities sit in `@layer`. Vite's CSS minifier passes
// `css.lightningcss` to Lightning CSS with those targets; without this it also
// rewrites min-width queries (Tailwind's and those in node_modules CSS) into
// range syntax. The value is Lightning CSS's
// `Features.MediaIntervalSyntax | Features.MediaRangeSyntax` (64 | 128 in both
// lightningcss copies installed, 1.31 and 1.33; no app depends on it directly).
const LOWER_MEDIA_RANGE_SYNTAX = 64 | 128;

export default async ({ command, mode }) => {
  // Source maps for Sentry (error stack traces), only when SENTRY_AUTH_TOKEN is
  // set (CI deploys). Without it nothing here runs and the build is unchanged.
  // With it, maps are generated hidden, uploaded by `buildEnd` in
  // react-router.config.js and then deleted, so they are never served.
  const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN?.trim();
  const uploadSourceMaps = command === 'build' && Boolean(sentryAuthToken);
  const sentryPlugins = uploadSourceMaps
    ? (
        await (
          await import('@sentry/react-router/vite')
        ).sentryReactRouter(
          {
            org: 'dali-lab',
            // One project for webapp, pages and slides; debug ids tell the bundles apart.
            project: 'classmoji',
            authToken: sentryAuthToken,
            telemetry: false,
            // A fixed release for the uploaded artifacts (debug ids do the
            // matching; `buildEnd` creates it whatever `create` says). Nothing
            // is injected into the bundles, so their content and file names
            // do not change from build to build because of it.
            release: {
              name: 'classmoji-sourcemaps',
              inject: false,
              create: false,
              finalize: false,
              setCommits: false,
            },
            // No build-time instrumentation of server modules (the server
            // reports through `@sentry/node`, not the React Router SDK), which
            // would also bundle them into the server build.
            buildTimeInstrumentation: false,
          },
          { command, mode }
        )
      ).filter(plugin => SENTRY_BUILD_PLUGINS.has(plugin.name))
    : [];

  return defineConfig({
    // Strips the Sentry SDK's debug logging from the client bundle.
    define: { __SENTRY_DEBUG__: false },
    css: { lightningcss: { include: LOWER_MEDIA_RANGE_SYNTAX } },
    ssr: {
      // BlockNote + Mantine have CSS imports that Vite must process during SSR
      noExternal: [/^@blocknote\//, /^@mantine\//],
    },
    // Vite's default resolve conditions, stated explicitly so the client keeps
    // `browser` (`@sentry/react-router` needs it). Vite merges these with the
    // React Router plugin's.
    environments: {
      client: {
        resolve: { conditions: [...defaultClientConditions] },
        // The reader island's entry (readerIslandAssets.js), in the SAME
        // client build as React Router's entries. Array form, so Vite's
        // config merge concatenates it with React Router's own inputs
        // instead of replacing them.
        build: {
          rollupOptions: { input: [path.resolve(import.meta.dirname, READER_ISLAND_ENTRY)] },
        },
      },
      ssr: { resolve: { conditions: [...defaultServerConditions] } },
    },
    resolve: {
      // yjs too: two copies in one bundle break live editing ("Yjs was
      // already imported") — the editor's fragment and the provider's document
      // would come from different copies.
      dedupe: ['react', 'react-dom', 'react-router', 'yjs'],
      // `~/*` from tsconfig.json's `paths`, resolved by Vite itself.
      tsconfigPaths: true,
    },
    optimizeDeps: {
      // Pre-bundle the heavy editor deps on startup. Without this they're
      // discovered lazily on first page-editor load, which triggers a
      // mid-session dep re-optimization + reload; an in-flight SSR request can
      // then transiently fail to resolve the server-only generated Prisma
      // client (@classmoji/database/client).
      include: [
        'react',
        'react-dom',
        'react-router',
        '@mantine/core',
        '@tabler/icons-react',
        'use-local-storage-state',
        // Live editing: pre-bundled together so the dev server hands every
        // importer the same yjs instance.
        'yjs',
        'y-protocols/awareness',
        '@hocuspocus/provider',
        // Not found by the scan from the entries below (seen from a cold
        // cache: each was optimized on its first browser load, which then
        // reloaded mid-session). nanoid comes in through `@classmoji/utils`;
        // zustand is the root's store (`~/store`), and root.tsx is not an entry.
        'nanoid',
        'zustand',
        'zustand/middleware',
      ],
      // The files the dependency scan starts from (React Router's own list is
      // empty: `future.unstable_optimizeDeps` is off). Client-only graphs on
      // purpose: the app's client entry, the components (the editor among
      // them), and the reader island, whose BlockNote/Mantine graph would
      // otherwise be found on its first load and re-optimized mid-session.
      // NOT root.tsx (the old `./app/root.jsx`
      // named no file, so nothing was scanned): the scanner follows its
      // `.server.ts` imports and pre-bundles better-auth and other server-only
      // packages for the browser.
      entries: [
        './app/entry.client.tsx',
        './app/components/**/*.{ts,tsx}',
        `./${READER_ISLAND_ENTRY}`,
      ],
      // @prisma/client: the generated client's browser entry imports its runtime from it.
      exclude: ['@classmoji/database', '@classmoji/services', '@prisma/client', 'octokit'],
    },
    plugins: [
      tailwindcss(),
      reactRouter(),
      readerIslandAssetsPlugin(),
      mojishellPlugin(),
      ...sentryPlugins,
    ],
    server: {
      port: process.env.PORT ? Number(process.env.PORT) : 7100,
      host: '0.0.0.0',
      // HMR websocket on app port + 1 — the vite default (24678) is shared by
      // every vite app in the monorepo, so concurrent dev servers race for it.
      hmr: { port: (process.env.PORT ? Number(process.env.PORT) : 7100) + 1 },
      // Vite's host check lives INSIDE viteDevServer.middlewares, which
      // server.ts mounts ahead of the class-site rewriter — so a Host it does
      // not recognize is 403'd before any of our routing sees it. Class sites
      // are served on {subdomain}.lvh.me in dev, and a PRO custom domain can be
      // ANY hostname the instructor owns, which is unlistable ahead of time.
      // `true` in dev is the honest answer: this server only ever runs locally,
      // and the alternative is that the one local check that exercises the
      // custom-domain path (`curl -H "Host: cs52.me"`) cannot reach it. The
      // production server never constructs vite at all, but the list is kept
      // for a prod-shaped run rather than shipping the check switched off.
      allowedHosts: process.env.NODE_ENV === 'production' ? ['.lvh.me', '.localhost'] : true,
      // Playwright writes its HTML report and per-test artifacts inside this
      // app while specs run against this server; a watched write there makes
      // Vite reload the page under test. Vite already ignores
      // `**/test-results/**`; the report directory it does not.
      watch: {
        ignored: ['**/playwright-report/**', '**/tests/test-results/**'],
      },
    },
    build: {
      // Vite 6's default target. Vite 8 raised its own default to Chrome/Edge
      // 111, Firefox 114 and Safari 16.4; this keeps the browsers we supported.
      target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
      // Vite 8's default browsers; see LOWER_MEDIA_RANGE_SYNTAX.
      cssTarget: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
      sourcemap: process.env.NODE_ENV === 'production' ? 'hidden' : true,
    },
  });
};
