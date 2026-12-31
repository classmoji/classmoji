// SEAM: the Mojishell release record goes here.
//
// The browser code asks the runner site for one release id and is refused by
// any other, so the pinned `vendor/mojishell` commit and the deployed runner
// have to match. Mojishell's deploy script writes the record that ties them
// together, in a format Mojishell defines. When the first record is committed,
// import it here in place of null, and turn the todo in
// __tests__/release.test.ts into the test that its commit is the pinned one.

/** The runner release this build talks to; null while there is no record. */
export const mojishellRelease = null;
