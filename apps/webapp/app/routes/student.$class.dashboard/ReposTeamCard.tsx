export interface SelfFormedNeedsTeam {
  moduleTitle: string;
  moduleSlug: string | null;
}

/** One of the student's own repositories, assignment or self-formed team. */
export interface DashboardRepoRow {
  id: string;
  title: string;
  url: string | null;
  lastPushAt: string | null;
  /** Set only for a self-formed repository the student hasn't joined a team for yet. */
  joinHref: string | null;
}

export const teamHref = (classSlug: string, moduleSlug: string | null) =>
  moduleSlug ? `/student/${classSlug}/repos/${moduleSlug}/team` : `/student/${classSlug}/modules`;
