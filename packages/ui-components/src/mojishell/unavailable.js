// The stand-in for index.js, with the same exports, and what the package path
// `@classmoji/ui-components/mojishell` resolves to. Server code always gets it;
// browser code does when `vendor/mojishell` is empty or the app has no
// `mojishellPlugin()` (vite.js).

export const mojishellAvailable = false;

export const loadMojishell = () =>
  Promise.reject(
    new Error('Mojishell is not in this build. Check `mojishellAvailable` before loading it.')
  );

export const mojishellRelease = null;
