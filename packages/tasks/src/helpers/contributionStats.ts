/**
 * The pure half of the `calculate_repo_contributions` task: parse what git
 * prints and add it up per author. No git, no database: tested on its own.
 */
import {
  MAX_STORED_COMMITS,
  REPO_CONTRIBUTIONS_VERSION,
  type RepoContributionAuthor,
  type RepoContributionCommit,
  type RepoContributions,
} from '@classmoji/utils/repo-contributions';

/** How many lines of the current code each commit last changed. */
export interface BlameCount {
  sha: string;
  name: string;
  email: string | null;
  lines: number;
}

/** One commit of the default branch's history. */
export interface LogCommit {
  sha: string;
  name: string;
  email: string | null;
  /** ISO author date. */
  date: string;
  parents: string[];
  /** The subject line. */
  message: string;
  additions: number;
  deletions: number;
}

/** Field and record separators for `git log --format`; neither appears in a name or an email. */
export const LOG_FIELD = '\x1f';
export const LOG_RECORD = '\x1e';
// The subject last: whatever it contains, the fields before it are fixed.
export const LOG_FORMAT = `${LOG_RECORD}%H${LOG_FIELD}%an${LOG_FIELD}%ae${LOG_FIELD}%aI${LOG_FIELD}%P${LOG_FIELD}%s`;

const SHA = /^[0-9a-f]{40}(?: |$)/;

/** `--shortstat`'s line: ` 3 files changed, 10 insertions(+), 2 deletions(-)`, either count may be absent. */
const SHORTSTAT = /^ \d+ files? changed/;
const SHORTSTAT_INSERTIONS = /(\d+) insertions?\(\+\)/;
const SHORTSTAT_DELETIONS = /(\d+) deletions?\(-\)/;

/** `<x@y>` → `x@y`; git prints `<>` for an author with no email. */
function unwrapMail(value: string): string | null {
  const email = value.replace(/^<|>$/g, '').trim();
  return email || null;
}

/**
 * A copy of `value` that does not keep the string it was cut from alive. V8
 * may hold a slice as a pointer into its parent, so one sha kept from a blame's
 * output would keep that whole output in memory.
 */
const ownCopy = (value: string): string => Buffer.from(value, 'utf8').toString('utf8');

/**
 * Add one file's `git blame --porcelain` to `counts`, one per commit. The
 * author fields come only with a commit's first block in an output
 * (`--line-porcelain` repeats them on every line, and reads the same), so they
 * are taken then; every later line of that commit only adds to its count.
 * Counting as it reads, rather than keeping an entry per line, is what keeps a
 * large repository within the task's memory.
 */
export function countBlamePorcelain(output: string, counts: Map<string, BlameCount>): void {
  let sha = '';
  let name = '';
  let email: string | null = null;
  for (const raw of output.split('\n')) {
    if (raw.startsWith('\t')) {
      if (!sha) continue;
      let entry = counts.get(sha);
      if (!entry) {
        entry = {
          sha: ownCopy(sha),
          name: ownCopy(name),
          email: email === null ? null : ownCopy(email),
          lines: 0,
        };
        counts.set(entry.sha, entry);
      }
      entry.lines += 1;
      continue;
    }
    if (SHA.test(raw)) {
      sha = raw.slice(0, 40);
      name = '';
      email = null;
    } else if (raw.startsWith('author-mail ')) {
      email = unwrapMail(raw.slice('author-mail '.length));
    } else if (raw.startsWith('author ')) {
      name = raw.slice('author '.length);
    }
  }
}

/**
 * Parse `git log --format=<LOG_FORMAT> --shortstat`: one totals line per
 * commit, where `--numstat` printed a line per file it touched (a commit over a
 * committed dependency folder could print thousands). A binary file adds no
 * lines to either. `--numstat` output is read too. The fields kept are copied
 * (`ownCopy`), so the log's output is not kept alive through them.
 */
export function parseLog(output: string): LogCommit[] {
  const commits: LogCommit[] = [];
  for (const record of output.split(LOG_RECORD)) {
    if (!record.trim()) continue;
    const [header, ...rest] = record.split('\n');
    const [sha, name, email, date, parents, ...subject] = header.split(LOG_FIELD);
    if (!sha || !SHA.test(sha)) continue;
    let additions = 0;
    let deletions = 0;
    for (const row of rest) {
      const short = row.match(SHORTSTAT);
      if (short) {
        additions += Number(row.match(SHORTSTAT_INSERTIONS)?.[1] ?? 0);
        deletions += Number(row.match(SHORTSTAT_DELETIONS)?.[1] ?? 0);
        continue;
      }
      const m = row.match(/^(\d+|-)\t(\d+|-)\t/);
      if (!m) continue;
      additions += m[1] === '-' ? 0 : Number(m[1]);
      deletions += m[2] === '-' ? 0 : Number(m[2]);
    }
    const mail = email?.trim();
    commits.push({
      sha: ownCopy(sha),
      name: ownCopy(name ?? ''),
      email: mail ? ownCopy(mail) : null,
      date: ownCopy(date ?? ''),
      parents: parents ? parents.split(' ').filter(Boolean).map(ownCopy) : [],
      message: ownCopy(subject.join(LOG_FIELD)),
      additions,
      deletions,
    });
  }
  return commits;
}

/** Lock files, build output and dependencies: generated, so they credit nobody. */
const SKIPPED_PATHS = [
  /(^|\/)(node_modules|dist|build|out|vendor|\.venv|venv|__pycache__|\.next|target|coverage)\//,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/,
  /\.(min\.js|min\.css|map)$/,
];

export function isCountedPath(path: string): boolean {
  return !SKIPPED_PATHS.some(re => re.test(path));
}

/** Who an author is: the classroom member it matched, else its email, else its name. */
function authorKey(userId: string | null, name: string, email: string | null): string {
  if (userId) return `u:${userId}`;
  if (email) return `e:${email.toLowerCase()}`;
  return `n:${name.trim().toLowerCase()}`;
}

export interface AggregateInput {
  headSha: string | null;
  /** Lines of the current code per commit (`countBlamePorcelain`). */
  blame: BlameCount[];
  commits: LogCommit[];
  filesCounted: number;
  filesSkipped: number;
  /** The classroom member a commit's author is (by sha, then name and email), or null. */
  resolveUser: (commit: { sha: string; name: string; email: string | null }) => string | null;
  /**
   * Starter code besides the root commit: the template's history pushed with
   * it, and Classmoji's own commits (see `isStudentCommit`).
   */
  isStarterCommit?: (commit: LogCommit) => boolean;
  /** The author's Github login for a commit, when Github knew it. */
  loginFor?: (sha: string) => string | null;
}

/**
 * Add lines and commits up per author. Starter code (the root commit, and
 * whatever `isStarterCommit` says) is no one's: its lines are
 * `starter_lines` and its commits are not counted. Merge commits are no one's
 * commit either; the work in them is counted on the commits they merge.
 */
export function aggregateContributions(input: AggregateInput): RepoContributions {
  const starter = new Set(
    input.commits.filter(c => c.parents.length === 0 || input.isStarterCommit?.(c)).map(c => c.sha)
  );
  const userBySha = new Map<string, string | null>();
  const userFor = (c: { sha: string; name: string; email: string | null }) => {
    if (!userBySha.has(c.sha)) userBySha.set(c.sha, input.resolveUser(c));
    return userBySha.get(c.sha) ?? null;
  };

  const authors = new Map<string, RepoContributionAuthor>();
  const authorFor = (c: { sha: string; name: string; email: string | null }) => {
    const userId = userFor(c);
    const key = authorKey(userId, c.name, c.email);
    let row = authors.get(key);
    if (!row) {
      row = {
        user_id: userId,
        git_name: c.name || 'unknown',
        git_email: c.email,
        lines: 0,
        commits: 0,
        additions: 0,
        deletions: 0,
        first_commit_at: null,
        last_commit_at: null,
      };
      authors.set(key, row);
    }
    return row;
  };

  let starterLines = 0;
  let totalLines = 0;
  for (const entry of input.blame) {
    if (starter.has(entry.sha)) {
      starterLines += entry.lines;
      continue;
    }
    authorFor(entry).lines += entry.lines;
    totalLines += entry.lines;
  }

  let totalCommits = 0;
  const commits: RepoContributionCommit[] = [];
  for (const c of input.commits) {
    if (starter.has(c.sha) || c.parents.length !== 1) continue; // starter code, or a merge
    const row = authorFor(c);
    // git log lists newest first, so the cap keeps the most recent work.
    if (commits.length < MAX_STORED_COMMITS) {
      commits.push({
        sha: c.sha,
        date: c.date,
        user_id: row.user_id,
        login: input.loginFor?.(c.sha) ?? null,
        git_name: c.name || 'unknown',
        git_email: c.email,
        message: c.message.slice(0, 300),
        additions: c.additions,
        deletions: c.deletions,
      });
    }
    row.commits += 1;
    row.additions += c.additions;
    row.deletions += c.deletions;
    totalCommits += 1;
    const at = new Date(c.date);
    if (Number.isNaN(at.getTime())) continue;
    const iso = at.toISOString();
    if (!row.first_commit_at || iso < row.first_commit_at) row.first_commit_at = iso;
    if (!row.last_commit_at || iso > row.last_commit_at) row.last_commit_at = iso;
  }

  return {
    version: REPO_CONTRIBUTIONS_VERSION,
    head_sha: input.headSha,
    total_lines: totalLines,
    starter_lines: starterLines,
    total_commits: totalCommits,
    files_counted: input.filesCounted,
    files_skipped: input.filesSkipped,
    authors: [...authors.values()]
      .filter(a => a.lines > 0 || a.commits > 0)
      .sort((a, b) => b.lines - a.lines || b.commits - a.commits),
    commits,
    commits_truncated: totalCommits > commits.length,
  };
}
