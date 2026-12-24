import { IconFileText, IconPresentation } from '@tabler/icons-react';
import { PageLink } from '~/components/features/pages';

/**
 * A published page or slide deck linked to a coursework row's assignment, with
 * where it opens (built on the server: `courseworkMaterials.server`). Shown
 * on the assignment's own instructions page (student.$class.assignments_.$id's
 * "other pages" dropdown and slide-deck link) and on a hand-in's page, not
 * repeated on the Assignments table.
 */
export interface CourseworkMaterial {
  kind: 'PAGE' | 'SLIDE';
  id: string;
  title: string;
  /** The pages app for a page, the slides app for a deck. */
  href: string;
}

const materialLink =
  'inline-flex items-center gap-1 min-w-0 max-w-[14rem] text-xs text-accent-ink! hover:underline underline-offset-2';

/**
 * The pages and decks linked to an assignment, one wrapping line of small
 * links: the student hand-in page shows them under the instructions. A page
 * opens in the peek drawer where the shell has one (a new tab elsewhere, as
 * PageLink does everywhere); a deck opens the slides app in a new tab. Nothing
 * is drawn when there are none.
 */
const CourseworkMaterials = ({ materials }: { materials: CourseworkMaterial[] }) => {
  if (materials.length === 0) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
      {materials.map(m => {
        const content = (
          <>
            {m.kind === 'PAGE' ? (
              <IconFileText size={12} className="shrink-0" aria-hidden />
            ) : (
              <IconPresentation size={12} className="shrink-0" aria-hidden />
            )}
            <span className="truncate">{m.title}</span>
          </>
        );
        return m.kind === 'PAGE' ? (
          <PageLink
            key={`page-${m.id}`}
            pageId={m.id}
            title={m.title}
            href={m.href}
            className={materialLink}
          >
            {content}
          </PageLink>
        ) : (
          <a
            key={`slide-${m.id}`}
            href={m.href}
            target="_blank"
            rel="noreferrer"
            title={m.title}
            className={materialLink}
          >
            {content}
          </a>
        );
      })}
    </div>
  );
};

export default CourseworkMaterials;
