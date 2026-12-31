import { useMemo } from 'react';
import { useLoaderData } from 'react-router';
import getPrisma from '@classmoji/database';
import { assertSlideAccess } from '@classmoji/auth/server';
import { isDeckSlide } from '@classmoji/services/slides';
import { SandpackRenderer } from '@classmoji/ui-components/sandpack';
import CodeExerciseMounts from '~/components/blocks/CodeExerciseMounts';
import RevealPresenter from '~/components/RevealPresenter';
import { deckCodeExercises } from '~/utils/codeExercises.server';
import {
  deckAccessFor,
  deckDeliveryContext,
  readDeckText,
  resolveDeckDelivery,
} from '~/utils/deckDelivery.server';
import { deckOnlyRefusal } from '~/utils/slideKind';
import { canonicalStoredPath } from '~/utils/slideDocumentAccess';
import { contentDeliveryOrigin } from '~/utils/csp.server';
import {
  PRESENT_LOAD_SAVE_TIMEOUT_MS,
  PRESENT_SAVE_TIMEOUT_MS,
  checkpointBeforePresenting,
  classroomCollabEnabled,
  deckHasUnpushedEdits,
  readEditorName,
  type PresentCheckpointOutcome,
} from '~/utils/collab/collab.server';
import { PRESENT_SAVING_NOTICE, presentNoticeFor } from '~/utils/collab/collab';

/** The slide with what the gate and the live check need. */
async function presentableSlide(slideId: string) {
  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: { classroom: { include: { git_organization: true } } },
  });
  if (!slide) throw new Response('Slide not found', { status: 404 });
  return slide;
}

/**
 * Save before presenting (live classrooms): checkpoint the live deck and wait
 * for it, bounded, so what is presented — and what the speaker view and
 * followers then read from git — is the latest. The editor's Present button
 * posts here first and shows its pending state meanwhile.
 */
export const action = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}): Promise<{ outcome: PresentCheckpointOutcome }> => {
  const { slideId } = params;
  if (!slideId) throw new Response('Missing slideId', { status: 400 });
  const slide = await presentableSlide(slideId);
  const { userId } = await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'present',
  });
  if (!isDeckSlide(slide)) throw deckOnlyRefusal(slide.kind, 'present');
  const actor = {
    userId: userId ?? 'unknown',
    name: userId ? await readEditorName(userId) : 'Teacher',
  };
  return {
    outcome: await checkpointBeforePresenting(slide, actor, { timeoutMs: PRESENT_SAVE_TIMEOUT_MS }),
  };
};

export const loader = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const { slideId } = params;
  if (!slideId) throw new Response('Missing slideId', { status: 400 });

  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: {
      classroom: {
        include: {
          git_organization: true,
        },
      },
    },
  });

  if (!slide) {
    throw new Response('Slide not found', { status: 404 });
  }

  // Authorization: require present permission (owner/teacher/assistant)
  const { canPresent, canEdit, userId } = await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'present',
  });

  // Deck-only surface. A file or a link has no slides to present, and every line
  // below reads an `index.html` those kinds never committed. Refused AFTER the
  // access gate above, so this answers no question about a slide the caller
  // could not already see.
  if (!isDeckSlide(slide)) {
    throw deckOnlyRefusal(slide.kind, 'present');
  }

  // Get git org login for content URLs
  const gitOrgLogin = slide.classroom?.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Response('Git organization not configured', { status: 400 });
  }

  // Content repo is STORED and user-editable — never re-derived from the namespace.
  const repo = slide.classroom.content_repo;
  // The stored folder in canonical form (a stray `/` in the row is dropped).
  const filePath = `${canonicalStoredPath(slide.content_path)}/index.html`;

  // Read the deck by SHA through the delivery layer. This route is the reason
  // that matters: the presenter is opened seconds after a save, and the CDN
  // path this replaces lagged a push by minutes — so a deck saved at the
  // lectern showed the version from before the fix.
  let slideContent: string | null = null;
  let contentError: string | null = null;

  // Live classroom: save first (the editor's Present button already did, so
  // this is quick then; a direct link — the webapp's slides list — waits here).
  // `?saved=1`: the editor's Present button has just done it (its action
  // above) — only freshness is at stake, so a hand-made one costs nothing.
  // `?saving=1`: the button waited its full budget and the save was not
  // confirmed — present what git has now (no second wait), and say so while
  // the deck still holds edits git lacks; a refresh once they land shows none.
  const search = new URL(request.url).searchParams;
  const savedFirst = search.get('saved') === '1';
  const savingFirst = !savedFirst && search.get('saving') === '1';
  let live = savedFirst || savingFirst;
  let notice: string | null = null;
  if (savingFirst) {
    if (classroomCollabEnabled(slide.classroom) && (await deckHasUnpushedEdits(slide.id))) {
      notice = PRESENT_SAVING_NOTICE;
    }
  } else if (!savedFirst) {
    const outcome = await checkpointBeforePresenting(
      slide,
      { userId: userId ?? 'unknown', name: userId ? await readEditorName(userId) : 'Teacher' },
      { timeoutMs: PRESENT_LOAD_SAVE_TIMEOUT_MS }
    );
    live = outcome !== 'not-live';
    notice = presentNoticeFor(outcome);
  }

  const contentResult = await readDeckText(slide, gitOrgLogin, repo, filePath, 'present', {
    skipCache: live,
  });

  if (contentResult) {
    // Same read-side delivery pass the deck viewer runs: the stored document
    // holds `/content/...` refs, and a presenter must see the signed ones or a
    // private content repo shows them nothing. `deckAccessFor` deliberately
    // does NOT hand this surface the `edit` tier — see its comment.
    //
    // `canEdit` is passed because `assertSlideAccess` answered it and this
    // route has no business rewriting it; `deckAccessFor` then IGNORES it for
    // this surface and takes the deck's visibility instead. A presentation
    // stays open for hours, and the 4h `edit` bucket would 403 a lazily loaded
    // background mid-lecture.
    const { html } = await resolveDeckDelivery(
      contentResult.content,
      deckDeliveryContext(slide, gitOrgLogin, repo, deckAccessFor('present', { canEdit }, slide)),
      { classroomId: slide.classroom_id }
    );
    slideContent = html;
  } else {
    contentError = 'Failed to load slide content';
  }

  return {
    // What the presenter's screen drives the deck with, and nothing else. The
    // secret belongs HERE and only here — `/follow` gets the id alone.
    slide: {
      id: slide.id,
      multiplex_id: slide.multiplex_id,
      multiplex_secret: slide.multiplex_secret,
    },
    slideContent,
    contentError,
    canPresent,
    notice,
    // Where html blocks that still carry inline code are shown from.
    contentOrigin: contentDeliveryOrigin(),
    codeExercises: await deckCodeExercises(request, slide),
  };
};

export default function SlidePresenter() {
  const { slide, slideContent, contentError, canPresent, notice, contentOrigin, codeExercises } =
    useLoaderData<typeof loader>();

  // Extract theme from slideContent for Sandpack auto-theme detection
  // This is computed once since the content doesn't change during presentation
  const currentSlideTheme = useMemo(() => {
    if (slideContent) {
      const themeMatch = slideContent.match(/data-theme="([^"]+)"/);
      if (themeMatch) {
        return themeMatch[1];
      }
    }
    return 'white';
  }, [slideContent]);

  // canPresent is computed by assertSlideAccess in the loader (owner/teacher/assistant)
  const isPresenter = canPresent;

  return (
    <>
      <RevealPresenter
        contentOrigin={contentOrigin}
        initialContent={slideContent}
        initialError={contentError}
        slideId={slide.id}
        isPresenter={isPresenter}
        multiplexId={slide.multiplex_id ?? undefined}
        multiplexSecret={slide.multiplex_secret ?? undefined}
        notice={notice}
      />
      {/* Mount Sandpack components into .sandpack-embed elements */}
      <SandpackRenderer
        containerSelector=".reveal .slides"
        slideTheme={currentSlideTheme}
        isEditing={false}
      />
      <CodeExerciseMounts deckId={slide.id} runner={codeExercises} slideTheme={currentSlideTheme} />
    </>
  );
}
