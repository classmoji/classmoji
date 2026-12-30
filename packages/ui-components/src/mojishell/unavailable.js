// The stand-in for index.js: what a build without Mojishell gets (an empty
// `vendor/mojishell`), and what every server build gets. Same exports.

export const mojishellAvailable = false;

export const loadMojishell = () =>
  Promise.reject(
    new Error('Mojishell is not in this build. Check `mojishellAvailable` before loading it.')
  );

export const mojishellRelease = null;
