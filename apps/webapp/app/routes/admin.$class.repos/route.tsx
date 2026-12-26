import { redirectWithoutRepos } from '~/utils/noRepos.server';
import { useLocation, useParams, Outlet } from 'react-router';
import { useState } from 'react';
import { IconFolder, IconFileText } from '@tabler/icons-react';

import RepositoriesTable from '~/components/features/repositories/RepositoriesTable';
import RepositoryFormDrawer from '~/components/features/repositories/RepositoryFormDrawer';
import { SearchInput, ButtonNew, RequireRole, PageTitle } from '~/components';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { useGitWeb } from '~/hooks/useGitWeb';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import type { Route } from './+types/route';

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'view_modules',
  });
  redirectWithoutRepos(classroom, url);

  // The assignment editor opens in place from a nested row, so the page loads
  // the same context the Assignments page gives it: every assignment (the full
  // row to edit, and which quizzes/forms are already bound), the modules it
  // may belong to, and the content it may link.
  const [repositories, assignments, modules, candidates, quizzesVisible] = await Promise.all([
    ClassmojiService.repository.findByClassroomSlug(classSlug!),
    ClassmojiService.assignment.listForClassroom(classroom.id),
    ClassmojiService.module.findByClassroomSlug(classSlug!),
    ClassmojiService.module.getCandidateContent(classroom.id),
    loadQuizzesVisible(classroom.id),
  ]);

  // Where the classroom's quizzes are hidden, its quiz assignments and the
  // quizzes the editor could bind never leave the loader.
  return {
    repositories,
    editor: {
      assignments: quizzesVisible ? assignments : assignments.filter(a => a.type !== 'QUIZ'),
      modules: modules.map(m => ({ id: m.id, title: m.title })),
      quizzes: quizzesVisible ? candidates.quizzes : [],
      forms: candidates.forms,
      pages: candidates.pages,
      slides: candidates.slides,
    },
  };
};

const AdminAssignments = ({ loaderData }: Route.ComponentProps) => {
  const { pathname } = useLocation();
  const { class: classSlug } = useParams();
  const { repositories, editor } = loaderData;
  const [query, setQuery] = useState('');
  const [creatingRepository, setCreatingRepository] = useState(false);
  const { terms } = useGitWeb();
  // The assistant section renders this same page read-only. The URL is the
  // authority: /admin is OWNER-gated in the loader, so being here is the
  // permission.
  const canEdit = pathname.split('/')[1] === 'admin';

  return (
    <div className="min-h-full relative">
      <Outlet />
      <div className="flex flex-col gap-3 mt-2 mb-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-baseline gap-4">
          <PageTitle>{terms.Repos}</PageTitle>
          {/* Key for the tree: a folder row is a repository, a file row under
              it is an assignment that submits through it (push or issue). */}
          <div className="flex items-center gap-4 text-sm text-ink-3" aria-label="Legend">
            <span className="inline-flex items-center gap-1">
              <IconFolder size={16} className="text-ink-3" />
              {terms.repo}
            </span>
            <span className="inline-flex items-center gap-1">
              <IconFileText size={16} className="text-ink-3" />
              assignment
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Search is reading, not writing: an assistant scanning a long list
              needs it as much as the owner does. */}
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search by title"
            className="flex-1 min-w-0 sm:grow-0 sm:basis-56"
          />

          <RequireRole roles={['OWNER']}>
            <ButtonNew action={() => setCreatingRepository(true)}>New {terms.repo}</ButtonNew>
          </RequireRole>
        </div>
      </div>

      <RepositoriesTable
        repositories={repositories.filter((repository: { title: string }) =>
          repository.title.toLowerCase().includes(query.toLowerCase())
        )}
        editor={editor}
        canEdit={canEdit}
      />

      <RepositoryFormDrawer
        open={creatingRepository}
        onClose={() => setCreatingRepository(false)}
        classSlug={classSlug!}
        repositoryTitle={null}
      />
    </div>
  );
};

export { action } from './action';

export default AdminAssignments;
