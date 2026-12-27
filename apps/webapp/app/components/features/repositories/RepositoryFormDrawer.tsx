import { useEffect, useRef } from 'react';
import { useFetcher } from 'react-router';
import { Drawer } from 'antd';
import { IconLoader2 } from '@tabler/icons-react';

import { useGitWeb } from '~/hooks/useGitWeb';
import FormModule from '~/routes/admin.$class.repos_.form/FormModule';
import type { loader as repoFormLoader } from '~/routes/admin.$class.repos_.form/route';

interface RepositoryFormDrawerProps {
  open: boolean;
  onClose: () => void;
  classSlug: string;
  /**
   * The repository being edited, named the way the form route looks it up.
   * Null while open means creating a new one; null while closed is the
   * caller's inert default (as `AssignmentFormModal` stays mounted with
   * `assignment: null` between opens, so the drawer's own close animation
   * can run).
   */
  repositoryTitle: string | null;
}

/**
 * "New repository" and "Edit repository", as a half-drawer over whatever page
 * opened it — the same shape as `AssignmentFormModal` for assignments. The
 * form itself (`FormModule`) needs more than any one page already has loaded
 * (the repository's own pages/slides/autograding tests, a Gitlab CI runner
 * check), so the drawer fetches its one route's loader data on open rather
 * than carrying it in from the caller — for a new repository too: the same
 * pages/slides/tags/runner check runs before the form can be shown either way.
 */
const RepositoryFormDrawer = ({
  open,
  onClose,
  classSlug,
  repositoryTitle,
}: RepositoryFormDrawerProps) => {
  const web = useGitWeb();
  const fetcher = useFetcher<typeof repoFormLoader>();
  const formPath = open
    ? repositoryTitle
      ? `/admin/${classSlug}/repos/form?title=${encodeURIComponent(repositoryTitle)}`
      : `/admin/${classSlug}/repos/form`
    : null;

  // Refetch every time the drawer opens (for this or a different repository),
  // never while it stays open: a parent re-render must not restart the load.
  const loadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !formPath) {
      loadedForRef.current = null;
      return;
    }
    if (loadedForRef.current === formPath) return;
    loadedForRef.current = formPath;
    fetcher.load(formPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, formPath]);

  // Not gated on `fetcher.state`: a background revalidation of this same
  // fetcher (React Router revalidates every mounted fetcher after any
  // mutation on the page, including FormModule's own save) must not drop
  // `fetcher.data` to undefined and unmount FormModule mid-submission — that
  // loses the local state its own close-after-save effect depends on. Only a
  // genuinely different target (a changed title, or new vs. edit) goes back
  // to the spinner — matched on the loaded data's own identity (its
  // repository's title, or `isNew` with no repository), never on
  // `fetcher.state`. In edit mode `isNew && !repository` also matches: the
  // loader answers that way when the title no longer resolves to anything
  // (deleted or renamed since the click). This relies on `repositoryTitle`
  // never flipping between null and a title on one mounted instance — every
  // caller derives `open` from the same value it passes here, so it doesn't.
  const loaded = fetcher.data;
  const isNew = repositoryTitle === null;
  const matchesTarget = Boolean(
    loaded &&
    (isNew
      ? loaded.isNew && !loaded.repository
      : loaded.repository?.title === repositoryTitle || (loaded.isNew && !loaded.repository))
  );
  const ready = matchesTarget ? loaded : null;

  let body: React.ReactNode;
  let title: string;
  if (!ready) {
    body = (
      <div className="flex items-center justify-center py-24">
        <IconLoader2 size={22} className="animate-spin text-ink-3" />
      </div>
    );
    title = isNew ? `New ${web.terms.repo}` : `Edit ${web.terms.repo}`;
  } else if (!isNew && !ready.repository) {
    // The repository was deleted (or renamed) between the click and the load.
    body = (
      <p className="text-sm text-ink-3">
        This {web.terms.repo} is gone — someone may have just deleted it.
      </p>
    );
    title = `Edit ${web.terms.repo}`;
  } else {
    body = (
      <FormModule
        repository={ready.repository as Parameters<typeof FormModule>[0]['repository']}
        isNew={isNew}
        close={onClose}
        tags={ready.tags}
        classroom={ready.classroom as Parameters<typeof FormModule>[0]['classroom']}
        pages={ready.pages}
        slides={ready.slides}
        hasReposWithProjects={ready.hasReposWithProjects}
        hasProvisionedRepos={ready.hasProvisionedRepos}
        isGitLab={ready.isGitLab}
        gitlabRunner={ready.gitlabRunner}
        actionBase={`/admin/${classSlug}/repos/form`}
      />
    );
    title = isNew ? `New ${web.terms.repo}` : `Edit ${web.terms.repo}: ${ready.repository?.title}`;
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      size="min(100vw, 720px)"
      destroyOnHidden
      title={title}
    >
      {body}
    </Drawer>
  );
};

export default RepositoryFormDrawer;
