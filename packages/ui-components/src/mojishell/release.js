// The Mojishell release record: which runner release the pinned
// `vendor/mojishell` commit builds, and the sites that serve it. A runner site
// serves only its own releases, so the pointer and the record move in one
// commit. Mojishell's script writes release-record.json; it is never edited here
// (__tests__/release.test.ts runs Mojishell's own check on it).
import { preview, release, runner } from './release-record.json';

/**
 * The runner release this build was made with, and the sites that serve it.
 * It turns nothing on: a deployment's own settings (`MOJISHELL_*`) name its
 * runner, and this release is asked for only at the sites named here.
 */
export const mojishellRelease = { id: release, site: runner, preview };
