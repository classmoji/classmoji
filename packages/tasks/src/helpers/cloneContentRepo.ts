/**
 * cloneContentRepo.ts — copy a classroom's WHOLE content repository into a
 * freshly created target content repo with one git clone and one force-push.
 *
 * Why not the Contents API: the per-file importer
 * (`contentImport.importClassroomContent`) reads every page/deck folder file by
 * file and writes them back through blob commits. On a real course that is
 * hundreds of sequential round-trips against a ~1/sec limiter — a production
 * import spent 40+ minutes in that phase. Git moves the same bytes in one
 * transfer, so the copy takes a minute or two, and files over the Contents
 * API's 1MB single-file read cap (previously skipped with a warning) come
 * across intact.
 *
 * The clone is SHALLOW and its `.git` is discarded: the target gets a single
 * fresh "Import content from <source>" commit, never the source repo's history.
 * That is deliberate — a term rollover must not ship the previous term's
 * deleted files, which a full-history copy would keep recoverable forever.
 *
 * Force-push is intended and safe here: the target content repo was created by
 * this same import moments earlier (`ensureContentRepo`, which seeds an
 * auto-init commit), so the only thing overwritten is that empty scaffold. This
 * helper must never be pointed at a content repo with real content in it.
 *
 * Mirrors packages/tasks/src/helpers/createRepository.ts: simple-git with
 * `x-access-token:<installation token>` clone URLs, and a `finally` that always
 * removes the working directory.
 */

import { simpleGit } from 'simple-git';
import { logger } from '@trigger.dev/sdk';
import path from 'path';
import fs from 'fs';

import { ClassmojiService, redactAccessTokens } from '@classmoji/services';

/** Top-level folders the content repo organizes managed content under. */
const PAGES_DIR = 'pages';
const SLIDES_DIR = 'slides';

/**
 * The manifest is rebuilt wholesale from the TARGET's DB rows after the import
 * (contentManifest.saveManifest), so copying the source's would publish the
 * source classroom's ids until that ran — and leave them if it failed.
 */
const MANIFEST_PATH = path.join('.classmoji', 'manifest.json');

/**
 * Cap on a single file's in-memory repo-URL rewrite. Content files are text,
 * not datasets. The MEDIA rewrite has no cap: a file over it still has its
 * media references copied and repointed (see `rewriteAssetUrls`).
 */
const MAX_REWRITE_BYTES = 5 * 1024 * 1024;

export interface ContentRepoCoordinates {
  /** The org login: what content URLs name, and what rewrites match on. */
  orgLogin: string;
  repo: string;
  /** Installation access token for that org (gitProvider.getAccessToken()). */
  token: string;
  /**
   * GitLab only: the instance host (`https://gitlab.school.edu`) and the
   * project's namespace (the class subgroup), which is where git reaches it.
   * Absent for Github.
   */
  gitlab?: { host: string; namespace: string };
}

export interface CloneContentRepoPayload {
  source: ContentRepoCoordinates;
  target: ContentRepoCoordinates;
  /** Drop the `pages/` tree when false (the user imported slides only). */
  keepPages: boolean;
  /** Drop the `slides/` tree when false. */
  keepSlides: boolean;
  commitMessage: string;
  /** Coarse step reporting for the progress banner. Never awaited by callers. */
  onStep?: (note: string) => void;
  /**
   * Something the user should see in the import's warnings — a file whose links
   * were left as they were. Unscoped; the caller adds its prefix.
   */
  warn?: (detail: string) => void;
  /**
   * The import run's media copy (`ClassmojiService.contentImport
   * .openImportMediaCopy`). The tree's media references are copied into the
   * target classroom's media and repointed BEFORE the push, through this one
   * session, so the page rows that follow share its old→new map. Absent means
   * media references are pushed verbatim.
   */
  media?: RolloverMediaCopy;
  /**
   * The import's id maps (source page / deck id → the target row's id, decided
   * before this push) and the two classroom slugs. Links between the course's
   * own pages and decks are repointed at the copies in the same pass as the
   * other rewrites (`ClassmojiService.contentImport.rewriteImportedLinks`).
   * Absent: such links are pushed as they were.
   */
  links?: ImportLinkContext;
}

/**
 * The services' `ImportLinkContext`, structurally (the same reasoning as
 * `RolloverMediaCopy` below): which links the copy repoints, and where to.
 */
export interface ImportLinkContext {
  sourceSlug: string;
  targetSlug: string;
  /** Source page id → the target page's id. */
  pages: ReadonlyMap<string, string>;
  /** Source slide id → the target slide's id. */
  slides: ReadonlyMap<string, string>;
  /** The product's own hosts: an absolute URL is rewritten only on one of them. */
  ownHosts: ReadonlySet<string>;
  /**
   * Source lexicon term id → the term the copy's marks name. Set, every page's
   * term marks are repointed or dropped; absent, they are pushed as they were.
   */
  terms?: ReadonlyMap<string, string>;
}

/**
 * The part of the services' `ImportMediaCopy` this helper uses, structurally —
 * the services barrel's types stay out of this module's contract, and a test
 * can hand in two functions.
 */
export interface RolloverMediaCopy {
  prepare(texts: readonly (string | null | undefined)[]): Promise<void>;
  rewrite(text: string): string;
  /**
   * Delete the copies this run made. Called when the clone fails before its
   * push lands: nothing references them, and the target should not pay for
   * them. Optional so a test can hand in two functions.
   */
  discard?(): Promise<void>;
  /**
   * The copies made so far are now referenced by pushed content: a later
   * `discard` (a later step of the same run that fails) leaves them alone.
   * Called once the push lands. Optional for the same reason as `discard`.
   */
  keep?(): void;
}

/** Why nothing reached the target. Set whenever `pushed` is false. */
export type CloneSkipReason =
  /** The source repo does not exist, or this installation cannot see it. */
  | 'missing'
  /** The source repo exists but has no commits. */
  | 'empty'
  /** Everything the source had was pruned away by the pages/slides selection. */
  | 'pruned';

/**
 * A discriminated union rather than an optional field: "nothing was copied"
 * always carries its reason, and tsc — not a comment — is what guarantees it.
 * The caller turns the reason into user-facing text, so a return path that
 * forgot to set one would silently describe the wrong situation.
 */
export type CloneContentRepoResult =
  | {
      pushed: true;
      /**
       * Files rewritten: source-repo URLs repointed at the target repo, media
       * refs at the copies, or links to the course's own pages and decks at
       * the target's rows.
       */
      rewritten: number;
      /** Files in the pushed tree (excluding .git). */
      files: number;
      /**
       * Every repo path the push put in the target, POSIX-separated.
       *
       * Handed back because the URL rewrite does not end with the tree: the
       * page ROWS carry a `header_image_url` that needs the same chained-import
       * treatment, and that rewrite runs after this returns. It is the same set
       * this helper gated its own rewrites on, so both halves of an import
       * answer "did that file come along?" identically.
       */
      copied: ReadonlySet<string>;
      /**
       * With `links.terms` set: each pushed page folder (`pages/<slug>`, a
       * page row's `content_path`) → the term ids its pushed `content.json`
       * marks, for the copied pages' term uses. Absent without `links.terms`.
       * A page over the size cap, or one the rewrite could not walk, is not
       * read: its marks name no term of the target, so it has no uses.
       */
      termUses?: ReadonlyMap<string, string[]>;
      skipped?: never;
    }
  | {
      /** Nothing reached the target. Not an error — see `skipped`. */
      pushed: false;
      rewritten: number;
      files: number;
      copied?: never;
      skipped: CloneSkipReason;
    };

const cloneUrl = ({ orgLogin, repo, token, gitlab }: ContentRepoCoordinates): string => {
  if (gitlab) {
    const host = new URL(gitlab.host);
    return `${host.protocol}//oauth2:${token}@${host.host}/${gitlab.namespace}/${repo}.git`;
  }
  return `https://x-access-token:${token}@github.com/${orgLogin}/${repo}.git`;
};

/**
 * Rethrow a git failure with the repo named and the installation token stripped.
 *
 * Both halves matter. Git echoes the remote URL verbatim on failure ("fatal:
 * repository 'https://x-access-token:<token>@github.com/...' not found"), and
 * that text is rethrown → recorded in `ImportJob.error` → rendered in the
 * progress banner, which would persist a live installation token in the
 * database. And a raw git error names no org, so an unreachable source org
 * reads as an unexplained clone failure.
 *
 * No token is minted in this file — the caller passes them in
 * (classroomImport's `contentRepoCoordinates`, which names the org on a mint
 * failure of its own).
 */
function gitFailure(
  action: string,
  { orgLogin, repo }: ContentRepoCoordinates,
  error: unknown
): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`${action} ${orgLogin}/${repo} failed: ${redactAccessTokens(detail)}`);
}

/**
 * Does this clone failure mean "there is no such repo"?
 *
 * Git says it two ways for the same condition — `remote: Repository not found.`
 * from the server, then `fatal: repository '<url>' not found` from the client —
 * and both land in one message, so either alternative matching is enough.
 *
 * Deliberately narrow: anything broader (a bare /not found/) would swallow
 * unrelated git failures and silently import a classroom with no content. Auth
 * and network failures must still throw.
 *
 * Note that GitHub answers 404 both for a repo that does not exist AND for one
 * the installation cannot see, and does not distinguish them on purpose. The
 * caller's warning has to name both possibilities, because we cannot tell.
 */
function isRepoNotFound(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /remote: Repository not found|repository '[^']*' not found/i.test(detail);
}

/** Every file under `dir`, recursively, as absolute paths. Skips `.git`. */
function listFilesRecursive(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listFilesRecursive(full));
      continue;
    }
    if (entry.isFile()) found.push(full);
  }
  return found;
}

/**
 * Repoint absolute source-repo asset URLs at the target repo, in place.
 *
 * Reuses the SAME pure helpers the per-file importer uses
 * (`isTextContentPath` to keep binaries untouched, `rewriteContentUrls` to do
 * the substitution), so both import paths rewrite identically.
 *
 * On a whole-repo copy the item folder path is IDENTICAL on both sides — this
 * is a fresh repo, so nothing is renamed or dedupe-suffixed — which means only
 * the org/repo segments of a URL actually change. The per-item path arguments
 * are therefore passed as the same value; the helper's item-specific pass
 * becomes a no-op and its repo-general pass does all the work.
 *
 * `targetHasPath` reads the pruned working tree, and on this path that IS the
 * answer: what is pushed is the whole tree, force-pushed over the target's
 * `main`, so a file is in the target exactly when it is on disk here. It gates
 * the chained-import rewrite — a source repo that was itself imported still
 * names the repo it came from, and those references are repointed only where
 * the bytes actually came along. Everything else is counted and left alone.
 *
 * ## Media, in two passes
 *
 * Media objects live in R2, not in the tree, so the push cannot carry them.
 * The first pass reads every text file that could hold a media
 * reference (`mayReferenceMedia` — a substring test) and hands those texts to
 * the run's media copy, which copies the objects into the target classroom
 * BEFORE anything is pushed. The second pass is the rewrite below, with the
 * copy's `rewrite` as the first step. A tree with no media reference reads
 * nothing extra and asks R2 nothing. Only files that pass the marker test are
 * held in memory between the passes; the rest are re-read, as before.
 *
 * The size cap applies to the repo-URL rewrite only. A text file over it is
 * still handed to the media copy and gets the media rewrite — nothing else —
 * because a signed media URL left in it would keep serving the SOURCE's bytes
 * from the copy, and its `media://` references would render as missing.
 *
 * What cannot be copied (Free target, no room, a failed copy, an object that
 * is not the source's) is left byte-for-byte as it was and named in the import
 * warnings — never repointed at a copy that does not exist.
 *
 * ## Links between the course's own pages and decks
 *
 * Last in the same per-file step (one read, one write, only when something
 * changed): a page's `content.json` and a deck's `deck.json` and `index.html`
 * get their links to the source's pages and decks repointed at the target's
 * rows (`rewriteImportedLinks`, which parses the document). Not on a file over
 * the size cap: the oversized warning already says its links were left as
 * they were. With `links.terms` set, a page's term marks are repointed at the
 * copied terms (or dropped) in the same parse, and the ids it marks after
 * that are handed back (`termUses`). A page over the cap keeps its marks as
 * written: they name the source's terms, which resolve to nothing here. A
 * document the rewrite cannot walk (nested past the stack, say) keeps its
 * links and its marks as they were, is named in one warning and has no term
 * uses; the import goes on. One that is not JSON at all is left as it is,
 * without a warning.
 */
async function rewriteAssetUrls({
  root,
  source,
  target,
  media,
  warn,
  links,
}: {
  root: string;
  source: ContentRepoCoordinates;
  target: ContentRepoCoordinates;
  media?: RolloverMediaCopy;
  warn?: (detail: string) => void;
  links?: ImportLinkContext;
}): Promise<{
  rewritten: number;
  files: number;
  copied: ReadonlySet<string>;
  termUses?: ReadonlyMap<string, string[]>;
}> {
  const {
    rewriteContentUrls,
    isTextContentPath,
    mayReferenceMedia,
    rewriteImportedLinks,
    importLinkFileKind,
    termIdsInPageContent,
  } = ClassmojiService.contentImport;
  /** Each pushed page folder → the term ids it marks (only with `links.terms`). */
  const termUses = links?.terms ? new Map<string, string[]>() : undefined;
  /** Page and deck documents whose links could not be rewritten: one warning. */
  const unlinked: string[] = [];
  /**
   * The file with the course's own links repointed (a no-op without `links`),
   * or null when the rewrite cannot walk it: the file is pushed as it is, and
   * named in the one warning.
   */
  const relink = (posixPath: string, text: string): string | null => {
    if (!links) return text;
    try {
      return rewriteImportedLinks(posixPath, text, links) ?? text;
    } catch (error: unknown) {
      logger.warn('content import: left a document’s links as they were', {
        file: posixPath,
        error: error instanceof Error ? error.message : String(error),
      });
      unlinked.push(posixPath);
      return null;
    }
  };
  const files = listFilesRecursive(root);
  // Repo-relative and POSIX-separated, which is how a reference spells a path.
  const copied = new Set(files.map(file => path.relative(root, file).split(path.sep).join('/')));
  const targetHasPath = (candidate: string): boolean => copied.has(candidate);
  let uncopiedRefs = 0;
  const onUncopiedRef = (): void => {
    uncopiedRefs++;
  };
  let rewritten = 0;
  /** Text files over the rewrite cap, their repo links left as they were — named in one warning. */
  const oversized: { file: string; size: number }[] = [];

  if (media) {
    const mediaTexts: string[] = [];
    for (const file of files) {
      if (!isTextContentPath(path.relative(root, file))) continue;
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (mayReferenceMedia(text)) mediaTexts.push(text);
    }
    await media.prepare(mediaTexts);
  }

  for (const file of files) {
    const relative = path.relative(root, file);
    if (!isTextContentPath(relative)) continue;
    const posixPath = relative.split(path.sep).join('/');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.size > MAX_REWRITE_BYTES) {
      logger.warn('content import: skipped URL rewrite for an oversized text file', {
        file: relative,
        size: stat.size,
      });
      oversized.push({ file: posixPath, size: stat.size });
      // The media rewrite still runs: it is a plain scan, and it is what keeps
      // the source's signed media URLs out of the copy.
      if (media) {
        const text = fs.readFileSync(file, 'utf8');
        const mediaOnly = media.rewrite(text);
        if (mediaOnly !== text) {
          fs.writeFileSync(file, mediaOnly, 'utf8');
          rewritten++;
        }
      }
      continue;
    }

    const original = fs.readFileSync(file, 'utf8');
    const urlsRewritten = rewriteContentUrls(original, {
      sourceLogin: source.orgLogin,
      sourceRepo: source.repo,
      sourcePath: '',
      targetLogin: target.orgLogin,
      targetRepo: target.repo,
      targetPath: '',
      targetHasPath,
      onUncopiedRef,
      ...(media ? { rewriteMedia: (text: string) => media.rewrite(text) } : {}),
    });
    const relinked = relink(posixPath, urlsRewritten);
    const updated = relinked ?? urlsRewritten;
    // The uses of a page whose marks were rewritten: one the rewrite could
    // not walk still names the source's terms, so it has none.
    if (termUses && relinked !== null && importLinkFileKind(posixPath) === 'page-content') {
      const ids = termIdsInPageContent(updated);
      if (ids.length > 0) termUses.set(path.posix.dirname(posixPath), ids);
    }
    if (updated === original) continue;
    fs.writeFileSync(file, updated, 'utf8');
    rewritten++;
  }

  // One line for the whole copy: these are already-broken links the import
  // declined to guess at, and a course can carry hundreds of them.
  if (uncopiedRefs > 0) {
    logger.warn('content import: left chained references to another repo in the org untouched', {
      refs: uncopiedRefs,
      org: source.orgLogin,
      sourceRepo: source.repo,
    });
  }

  if (oversized.length > 0) warn?.(oversizedWarning(oversized));
  if (unlinked.length > 0) warn?.(unlinkedWarning(unlinked));

  return { rewritten, files: files.length, copied, ...(termUses ? { termUses } : {}) };
}

/** How many oversized files one warning names before it summarizes the rest. */
const OVERSIZED_NAMED_MAX = 5;

/**
 * One warning for every page or deck document whose links to the course's own
 * pages and decks could not be repointed: they still name the source class.
 * File paths only, never content. Exported for tests.
 */
export function unlinkedWarning(files: readonly string[]): string {
  const named = files.slice(0, OVERSIZED_NAMED_MAX);
  const more = files.length - named.length;
  const list = named.join(', ') + (more > 0 ? `, and ${more} more` : '');
  const noun = files.length === 1 ? 'file' : `${files.length} files`;
  return (
    `Copied ${noun} without updating ${files.length === 1 ? 'its' : 'their'} links to this ` +
    `class's own pages and decks: ${list}`
  );
}

/**
 * One warning for every text file the repo-URL rewrite skipped for size. Its
 * links into the source's repository still point there, which an instructor
 * has to know to fix by hand; its media references were handled (the media
 * rewrite has no cap). Exported for tests.
 */
export function oversizedWarning(files: readonly { file: string; size: number }[]): string {
  const mb = (bytes: number) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  const named = files
    .slice(0, OVERSIZED_NAMED_MAX)
    .map(({ file, size }) => `${file} (${mb(size)})`);
  const more = files.length - named.length;
  const list = named.join(', ') + (more > 0 ? `, and ${more} more` : '');
  const noun = files.length === 1 ? 'text file' : `${files.length} text files`;
  return (
    `Copied ${noun} over ${mb(MAX_REWRITE_BYTES)} without updating ${files.length === 1 ? 'its' : 'their'} ` +
    `links to the source class's repository: ${list}`
  );
}

/**
 * Clone the source content repo, prune it to the selected content types, drop
 * the stale manifest, repoint asset URLs, and force-push the result as a single
 * commit onto the target repo's `main`.
 *
 * Idempotent by construction: re-running pushes the same tree to the same
 * branch, so a retried import converges instead of duplicating anything.
 */
export const cloneContentRepo = async (
  payload: CloneContentRepoPayload
): Promise<CloneContentRepoResult> => {
  const { source, target, keepPages, keepSlides, commitMessage, onStep, media, warn, links } =
    payload;

  // Unique per run: two imports in the same org must never share a directory.
  const localPath = path.join(
    process.cwd(),
    'repos',
    `content-import-${target.repo}-${Date.now()}`
  );

  // Set once the push has returned. Until then, media copies made for this
  // tree are referenced by nothing that exists, and a failure removes them.
  let pushed = false;

  try {
    if (fs.existsSync(localPath)) {
      fs.rmSync(localPath, { recursive: true, force: true });
    }

    onStep?.(`cloning ${source.orgLogin}/${source.repo}`);
    // --depth 1: only the current tree is wanted, and the history is dropped
    // below anyway. On a content repo with years of commits this is the
    // difference between seconds and minutes.
    try {
      await simpleGit().clone(cloneUrl(source), localPath, ['--depth', '1']);
    } catch (error: unknown) {
      // A source classroom that never had a page or deck still carries a
      // content repo NAME: `Classroom.content_repo` is NOT NULL and every
      // creation path fills it with a derived default, while the repo itself is
      // only created on the first content write. "Named but absent" is
      // therefore the ordinary shape of a source with no content — the same
      // situation as the no-commits case below, and it has to behave the same
      // way. Throwing here failed the whole content phase and left the user
      // with an unretryable import (Trigger run 06g1u10i, 2026-08-20).
      if (isRepoNotFound(error)) {
        logger.warn('content import: source content repo not found — nothing to copy', {
          repo: `${source.orgLogin}/${source.repo}`,
        });
        return { pushed: false, rewritten: 0, files: 0, skipped: 'missing' };
      }
      throw gitFailure('cloning', source, error);
    }

    const repoGit = simpleGit(localPath);
    let sourceHasCommits = true;
    try {
      await repoGit.raw(['rev-parse', '--verify', 'HEAD']);
    } catch {
      sourceHasCommits = false;
    }
    if (!sourceHasCommits) {
      logger.warn('content import: source content repo has no commits — nothing to copy', {
        repo: `${source.orgLogin}/${source.repo}`,
      });
      return { pushed: false, rewritten: 0, files: 0, skipped: 'empty' };
    }

    // Discard the source's history: the target gets one fresh commit.
    fs.rmSync(path.join(localPath, '.git'), { recursive: true, force: true });

    onStep?.('preparing content');
    if (!keepPages) {
      fs.rmSync(path.join(localPath, PAGES_DIR), { recursive: true, force: true });
    }
    if (!keepSlides) {
      fs.rmSync(path.join(localPath, SLIDES_DIR), { recursive: true, force: true });
    }
    fs.rmSync(path.join(localPath, MANIFEST_PATH), { force: true });

    const { rewritten, files, copied, termUses } = await rewriteAssetUrls({
      root: localPath,
      source,
      target,
      media,
      warn,
      links,
    });
    if (files === 0) {
      logger.warn('content import: nothing left to push after pruning', {
        repo: `${source.orgLogin}/${source.repo}`,
        keepPages,
        keepSlides,
      });
      return { pushed: false, rewritten: 0, files: 0, skipped: 'pruned' };
    }

    onStep?.(
      `pushing to ${target.orgLogin}/${target.repo} — one commit (${files} files), a single git push`
    );
    const freshGit = simpleGit(localPath);
    await freshGit.init();
    await freshGit.addConfig('user.name', 'Classmoji Bot');
    await freshGit.addConfig('user.email', 'hello@classmoji.com');
    // `git init` picks up the machine's init.defaultBranch, which is not
    // guaranteed to be `main` — every consumer (Pages, the content readers)
    // assumes `main`, so name it explicitly.
    await freshGit.checkoutLocalBranch('main');
    // Only the remote operations carry the credentialed URL — the local
    // operations cannot leak a token, so they are left to throw as they are.
    try {
      await freshGit.addRemote('origin', cloneUrl(target));
      if (target.gitlab) {
        // GitLab protects `main` against force-pushes. Commit on top of the
        // scaffold instead: the commit's tree is exactly this working tree
        // (the index starts empty), so the scaffold's files are replaced all
        // the same, and a plain push is enough.
        await freshGit.fetch('origin', 'main', ['--depth', '1']);
        await freshGit.raw(['reset', '--soft', 'FETCH_HEAD']);
      }
    } catch (error: unknown) {
      throw gitFailure('reading', target, error);
    }
    await freshGit.add('.');
    await freshGit.commit(commitMessage);
    try {
      // Overwrites ONLY the auto-init scaffold ensureContentRepo just created.
      await freshGit.push('origin', 'main', target.gitlab ? [] : ['--force']);
      pushed = true;
    } catch (error: unknown) {
      throw gitFailure('pushing to', target, error);
    }
    // The pushed tree references these copies now, so a later step of the run
    // that fails and discards must not remove them.
    media?.keep?.();

    logger.info('content import: pushed content repo copy', {
      from: `${source.orgLogin}/${source.repo}`,
      to: `${target.orgLogin}/${target.repo}`,
      files,
      rewritten,
    });

    return { pushed: true, rewritten, files, copied, ...(termUses ? { termUses } : {}) };
  } catch (error: unknown) {
    // Nothing reached the target, so the media copies made for this tree are
    // referenced by nothing. A push that failed AFTER the remote took it is
    // indistinguishable from here; the retry this failure invites pushes the
    // tree again and copies what it needs again, so that case converges too.
    if (!pushed && media?.discard) {
      await media.discard().catch((discardError: unknown) => {
        logger.warn('content import: could not remove unused media copies', {
          error: discardError instanceof Error ? discardError.message : String(discardError),
        });
      });
    }
    throw error;
  } finally {
    if (fs.existsSync(localPath)) {
      fs.rmSync(localPath, { recursive: true, force: true });
    }
  }
};
