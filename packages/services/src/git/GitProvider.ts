/* eslint-disable @typescript-eslint/no-unused-vars */
import type { Octokit } from 'octokit';
import type { CommitStats } from '../classmoji/repoAnalytics.types.ts';
/**
 * Abstract base class for git providers.
 * Each method throws an error if not implemented by subclass.
 */
export interface GitRepository {
  id: string;
  name: string;
  url: string;
  node_id?: string;
  /** Github only: the repository is marked as a template. Gitlab has no such mark. */
  is_template?: boolean;
}

/** `getRepositoryById`'s answer. */
export interface RepositoryById {
  /** The name (Gitlab: the project path) it has now. */
  name: string;
  /** Where it is now: the org login on Github, the group's full path on Gitlab. */
  namespace: string;
  /** The id of that org (Github) or group (Gitlab), which a rename does not change. */
  namespaceId?: string;
  /** Gitlab: scheduled for deletion (restorable until it is deleted). Github: never. */
  pendingDeletion: boolean;
}

export interface GitIssue {
  id: string;
  number: number;
  url: string;
}

export interface GitOrganizationDetails {
  login?: string | null;
  node_id?: string;
  plan?: {
    name?: string | null;
  } | null;
}

export interface GitProject {
  id: string;
  number: number;
  url: string;
}

/** A repository's live Pages configuration; `null` from a reader means none. */
export interface RepoPagesInfo {
  htmlUrl: string | null;
  status: string | null;
  /** 'legacy' (branch source) or 'workflow' (Actions source). */
  buildType: string | null;
  sourceBranch: string | null;
  sourcePath: string | null;
}

export class GitProvider {
  credentials: unknown;

  constructor(credentials: unknown) {
    if (new.target === GitProvider) {
      throw new Error('GitProvider is abstract and cannot be instantiated directly');
    }
    this.credentials = credentials;
  }

  // ─── Auth & User ───────────────────────────────────────────────────────────
  async getAccessToken(orgId?: string): Promise<string> {
    throw new Error('getAccessToken() must be implemented by subclass');
  }

  async getCurrentUser(token: string): Promise<unknown> {
    throw new Error('getCurrentUser() must be implemented by subclass');
  }

  /**
   * Mint a short-lived token for this installation, with its expiry.
   *
   * Distinct from `getAccessToken` only in that the caller is handing the token
   * to somebody else and needs to know how long it stays good for.
   */
  async getInstallationToken(scope?: {
    repositories?: string[];
    permissions?: Record<string, string>;
  }): Promise<{ token: string; expiresAt: string }> {
    throw new Error('getInstallationToken() must be implemented by subclass');
  }

  // ─── Repository ────────────────────────────────────────────────────────────
  async createRepository(org: string, name: string, isPrivate = true): Promise<GitRepository> {
    throw new Error('createRepository() must be implemented by subclass');
  }

  async getRepository(org: string, name: string): Promise<GitRepository> {
    throw new Error('getRepository() must be implemented by subclass');
  }

  async repositoryExists(org: string, name: string): Promise<boolean> {
    throw new Error('repositoryExists() must be implemented by subclass');
  }

  /**
   * A repository by the id the provider gave it, wherever it is now and
   * whatever it is called: null only when the provider answers that no
   * repository it lets the app see has that id (404). Any other failure
   * throws.
   */
  async getRepositoryById(id: string): Promise<RepositoryById | null> {
    throw new Error('getRepositoryById() must be implemented by subclass');
  }

  async deleteRepository(org: string, name: string): Promise<void> {
    throw new Error('deleteRepository() must be implemented by subclass');
  }

  /** Gitlab only: delete a project by the id Gitlab gave it. Github has no delete by id. */
  async deleteRepositoryById(id: string): Promise<void> {
    throw new Error('deleteRepositoryById() must be implemented by subclass');
  }

  async updateRepo(
    org: string,
    currentName: string,
    patch: { name: string }
  ): Promise<{ name: string }> {
    throw new Error('updateRepo() must be implemented by subclass');
  }

  // ─── Branches & PRs ────────────────────────────────────────────────────────
  /**
   * The branch a repository serves as its head — `main` for most, `master` for
   * anything created before GitHub changed the default, and whatever the owner
   * renamed it to otherwise.
   *
   * Anything that reads a repo's CURRENT content has to ask rather than assume.
   * A hardcoded `main` against a `master` repo does not read stale content, it
   * reads nothing at all: the tree call 404s and the classroom ends up with no
   * asset map, which is exactly the failure the map exists to prevent.
   */
  async getDefaultBranch(org: string, repo: string): Promise<string> {
    throw new Error('getDefaultBranch() must be implemented by subclass');
  }

  async getLatestCommitSHA(org: string, repo: string, branch?: string): Promise<string> {
    throw new Error('getLatestCommitSHA() must be implemented by subclass');
  }

  /**
   * List every path in a repository and the git object behind it.
   * `truncated` is the provider saying the listing was cut short — the entries
   * that did arrive are still valid.
   *
   * `opts.path` lists the folder at that path instead of the root (GitLab,
   * whose listing has no read-by-tree-sha; entries keep their full paths).
   * GitHub reads a subtree by passing its tree sha as `ref` instead.
   */
  async getTree(
    org: string,
    repo: string,
    ref: string,
    recursive?: boolean,
    opts?: { path?: string }
  ): Promise<{
    sha: string;
    truncated: boolean;
    entries: { path: string; sha: string; type: string; size?: number }[];
  }> {
    throw new Error('getTree() must be implemented by subclass');
  }

  /**
   * `knownStats` holds line counts already read, by sha. A commit's counts
   * never change, so a provider that fetches them per commit can skip these.
   */
  async listCommits(
    _org: string,
    _repo: string,
    _opts?: {
      since?: string;
      branch?: string;
      maxCommits?: number;
      knownStats?: Map<string, CommitStats>;
      /** Leave line counts at 0 instead of reading each commit (Github): for callers that count lines themselves. */
      skipStats?: boolean;
    }
  ): Promise<import('../classmoji/repoAnalytics.types.ts').CommitRecord[]> {
    throw new Error('listCommits() must be implemented by subclass');
  }

  /**
   * Per-author totals, for a provider with a cheap endpoint for them. `null`
   * (the default) means the snapshot builds them from the commits it already
   * read.
   */
  async getContributorStats(
    _org: string,
    _repo: string
  ): Promise<import('../classmoji/repoAnalytics.types.ts').ContributorRecord[] | null> {
    return null;
  }

  async getLanguages(
    _org: string,
    _repo: string
  ): Promise<import('../classmoji/repoAnalytics.types.ts').LanguagesMap> {
    throw new Error('getLanguages() must be implemented by subclass');
  }

  async listPulls(
    _org: string,
    _repo: string
  ): Promise<import('../classmoji/repoAnalytics.types.ts').PRSummary> {
    throw new Error('listPulls() must be implemented by subclass');
  }

  async createBranch(org: string, repo: string, branch: string, sha: string): Promise<void> {
    throw new Error('createBranch() must be implemented by subclass');
  }

  async protectBranch(org: string, repo: string, branch: string): Promise<void> {
    throw new Error('protectBranch() must be implemented by subclass');
  }

  async createPullRequest(
    org: string,
    repo: string,
    base: string,
    head: string,
    title: string,
    body: string
  ): Promise<unknown> {
    throw new Error('createPullRequest() must be implemented by subclass');
  }

  // ─── Issues ────────────────────────────────────────────────────────────────
  async createIssue(
    org: string,
    repo: string,
    issue: { title: string; body?: string; description?: string }
  ): Promise<GitIssue> {
    throw new Error('createIssue() must be implemented by subclass');
  }

  /** Close an issue by its number (Gitlab: its iid), as not planned where the provider says so. */
  async closeIssue(org: string, repo: string, issueNumber: number): Promise<void> {
    throw new Error('closeIssue() must be implemented by subclass');
  }

  async findIssueByTitle(org: string, repo: string, title: string): Promise<GitIssue | null> {
    throw new Error('findIssueByTitle() must be implemented by subclass');
  }

  async addIssueAssignees(
    org: string,
    repo: string,
    issueNum: number,
    assignees: string[]
  ): Promise<void> {
    throw new Error('addIssueAssignees() must be implemented by subclass');
  }

  async removeIssueAssignees(
    org: string,
    repo: string,
    issueNum: number,
    assignees: string[]
  ): Promise<void> {
    throw new Error('removeIssueAssignees() must be implemented by subclass');
  }

  // ─── Organization/Group ────────────────────────────────────────────────────
  async getOrganization(org: string): Promise<GitOrganizationDetails> {
    throw new Error('getOrganization() must be implemented by subclass');
  }

  async getOrganizationMembers(org: string): Promise<unknown[]> {
    throw new Error('getOrganizationMembers() must be implemented by subclass');
  }

  async inviteToOrganization(
    org: string,
    userIdOrEmail: string,
    teamIds?: number[]
  ): Promise<void> {
    throw new Error('inviteToOrganization() must be implemented by subclass');
  }

  async removeFromOrganization(org: string, username: string): Promise<void> {
    throw new Error('removeFromOrganization() must be implemented by subclass');
  }

  /** Cancel a user's open invitation to the organization. */
  async withdrawOrganizationInvitation(org: string, username: string): Promise<void> {
    throw new Error('withdrawOrganizationInvitation() must be implemented by subclass');
  }

  /** Github only: `active`, `pending` (an open invitation) or `none`. */
  async orgMembership(
    org: string,
    username: string
  ): Promise<{ state: 'active' | 'pending'; role: string } | null> {
    throw new Error('orgMembership() must be implemented by subclass');
  }

  async orgMembershipState(org: string, username: string): Promise<'active' | 'pending' | 'none'> {
    throw new Error('orgMembershipState() must be implemented by subclass');
  }

  // ─── Teams ─────────────────────────────────────────────────────────────────
  async createTeam(org: string, name: string): Promise<{ id: number; slug: string; name: string }> {
    throw new Error('createTeam() must be implemented by subclass');
  }

  async getTeam(
    org: string,
    teamSlug: string
  ): Promise<{ id: number; slug: string; name: string }> {
    throw new Error('getTeam() must be implemented by subclass');
  }

  /** Github only: a team of the organization by its id, null when there is none. */
  async getTeamById(
    orgId: string,
    teamId: string
  ): Promise<{ id: number; slug: string; name: string } | null> {
    throw new Error('getTeamById() must be implemented by subclass');
  }

  async updateTeam(
    org: string,
    currentSlug: string,
    patch: { name: string }
  ): Promise<{ id: number; slug: string; name: string }> {
    throw new Error('updateTeam() must be implemented by subclass');
  }

  async addTeamMember(org: string, teamSlug: string, username: string): Promise<void> {
    throw new Error('addTeamMember() must be implemented by subclass');
  }

  async removeTeamMember(org: string, teamSlug: string, username: string): Promise<void> {
    throw new Error('removeTeamMember() must be implemented by subclass');
  }

  async addTeamToRepo(
    org: string,
    repo: string,
    teamSlug: string,
    permission: string
  ): Promise<void> {
    throw new Error('addTeamToRepo() must be implemented by subclass');
  }

  // ─── Collaborators ─────────────────────────────────────────────────────────
  /** Github returns the invitation it sent (null when none was needed); GitLab returns nothing. */
  async addCollaborator(
    org: string,
    repo: string,
    username: string,
    permission = 'maintain'
  ): Promise<{ id: number; inviteeId: number | null } | null | void> {
    throw new Error('addCollaborator() must be implemented by subclass');
  }

  // ─── Webhooks ──────────────────────────────────────────────────────────────
  verifyWebhook(payload: string, signature: string): boolean {
    throw new Error('verifyWebhook() must be implemented by subclass');
  }

  // ─── Projects ──────────────────────────────────────────────────────────────
  async listOrganizationProjects(org: string): Promise<GitProject[]> {
    throw new Error('listOrganizationProjects() must be implemented by subclass');
  }

  async copyProjectFromTemplate(
    templateProjectId: string,
    ownerId: string,
    title: string
  ): Promise<GitProject> {
    throw new Error('copyProjectFromTemplate() must be implemented by subclass');
  }

  async getOrganizationNodeId(org: string): Promise<string> {
    throw new Error('getOrganizationNodeId() must be implemented by subclass');
  }

  async addIssueToProject(projectId: string, contentId: string): Promise<{ itemId: string }> {
    throw new Error('addIssueToProject() must be implemented by subclass');
  }

  async addTeamToProject(
    projectId: string,
    orgLogin: string,
    teamSlug: string,
    role = 'WRITER'
  ): Promise<void> {
    throw new Error('addTeamToProject() must be implemented by subclass');
  }

  async linkRepoToProject(projectId: string, repoNodeId: string): Promise<void> {
    throw new Error('linkRepoToProject() must be implemented by subclass');
  }

  async getIssueNodeId(org: string, repo: string, issueNumber: number): Promise<string> {
    throw new Error('getIssueNodeId() must be implemented by subclass');
  }

  async getOctokit(): Promise<Octokit> {
    throw new Error('getOctokit() must be implemented by subclass');
  }

  // ─── Files ─────────────────────────────────────────────────────────────────
  async putFile(
    org: string,
    repo: string,
    path: string,
    content: string,
    message: string
  ): Promise<{ commit: string; unchanged?: boolean }> {
    throw new Error('putFile() must be implemented by subclass');
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────
  getCloneUrl(org: string, repo: string, token: string): string {
    throw new Error('getCloneUrl() must be implemented by subclass');
  }
}
