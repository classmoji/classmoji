import { useMemo } from 'react';
import { useLoaderData } from 'react-router';
import getPrisma from '@classmoji/database';
import { assertSlideAccess } from '@classmoji/auth/server';
import { deckHtmlForViewer, isDeckSlide } from '@classmoji/services/slides';
import { SandpackRenderer } from '@classmoji/ui-components/sandpack';
import CodeExerciseMounts from '~/components/blocks/CodeExerciseMounts';
import RevealPresenter from '~/components/RevealPresenter';
import { deckCodeExercises } from '~/utils/codeExercises.server';
import {
  deckDeliveryContext,
  deckAccessFor,
  isThumbnailRequest,
  readDeckText,
  resolveDeckDelivery,
} from '~/utils/deckDelivery.server';
import { deckOnlyRefusal } from '~/utils/slideKind';
import { canonicalStoredPath } from '~/utils/slideDocumentAccess';
import { contentDeliveryOrigin } from '~/utils/csp.server';

/**
 * Follow route - Audience sync view
 *
 * Supports multiple authentication modes:
 * 1. Public slides (is_public=true) - anyone can follow
 * 2. Authenticated classroom members - can follow without shareCode
 * 3. Public links via shareCode - anyone with valid shareCode can follow
 */
export const loader = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const { slideId } = params;
  if (!slideId) throw new Response('Missing slideId', { status: 400 });
  const url = new URL(request.url);
  const shareCode = url.searchParams.get('shareCode');
  const preview = isThumbnailRequest(url);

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

  // Authorization: check view access (supports public slides, membership, and shareCode)
  const { accessGrantedVia, canEdit, canViewSpeakerNotes } = await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'view',
    shareCode,
  });

  // Deck-only surface. A file or a link has no slides to follow, and every line
  // below reads an `index.html` those kinds never committed. Refused AFTER the
  // access gate above, so this answers no question about a slide the caller
  // could not already see.
  if (!isDeckSlide(slide)) {
    throw deckOnlyRefusal(slide.kind, 'follow');
  }

  // Determine if this is public access (shareCode or public slide)
  const isPublicAccess = accessGrantedVia === 'public' || accessGrantedVia === 'shareCode';

  // Get git org login for content URLs
  const gitOrgLogin = slide.classroom?.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Response('Git organization not configured', { status: 400 });
  }

  // Content repo is STORED and user-editable — never re-derived from the namespace.
  const repo = slide.classroom.content_repo;
  // The stored folder in canonical form (a stray `/` in the row is dropped).
  const filePath = `${canonicalStoredPath(slide.content_path)}/index.html`;

  // Read the deck by SHA through the delivery layer. This is the highest-fanout
  // deck read in the app — a lecture hall opens it at once — and it is now the
  // cheapest: one signed URL per sha, served from the edge, and zero GitHub
  // calls per viewer.
  let slideContent: string | null = null;
  let contentError: string | null = null;

  const contentResult = await readDeckText(slide, gitOrgLogin, repo, filePath, 'follow');

  if (contentResult) {
    // Same read-side delivery pass the deck viewer runs, but `/follow` is a
    // READ surface for everyone who opens it — staff included — so
    // `deckAccessFor` pins `canEdit: false` and the lifetime comes from the
    // DECK's visibility: `month` for a public deck, `week` for the rest.
    // `canEdit` is still passed, and still ignored for the tier, because it is
    // what `assertSlideAccess` answered and this route has no business
    // rewriting it. The 4h `edit` bucket is unreachable here on purpose: a
    // lecture that outruns four hours must not 403 a lazily-loaded background
    // mid-talk, and the speaker view's `/follow?preview=true` panes are the
    // highest-fanout case of exactly that.
    const { html } = await resolveDeckDelivery(
      contentResult.content,
      deckDeliveryContext(slide, gitOrgLogin, repo, deckAccessFor('follow', { canEdit }, slide)),
      { classroomId: slide.classroom_id }
    );
    slideContent = html;

    // Followers are typically students/public: speaker notes only when
    // show_speaker_notes allows them, hidden slides only for the deck's editors
    // (#436). The presenter skips hidden slides too, so the indices it
    // broadcasts still line up.
    if (slideContent) {
      slideContent = deckHtmlForViewer(slideContent, { canEdit, canViewSpeakerNotes });
    }
  } else {
    contentError = 'Failed to load slide content';
  }

  return {
    // Only the two fields the follower's screen draws.
    //
    // This object is rendered into the HTML of whoever holds the share code,
    // and the row it used to carry holds `multiplex_secret` — the credential
    // that DRIVES a presentation — next to every other column of `Slide`. The
    // component has always been careful not to hand the secret to
    // `RevealPresenter`; the loader is where it must not arrive in the first
    // place.
    slide: { id: slide.id, multiplex_id: slide.multiplex_id },
    slideContent,
    contentError,
    shareCode,
    isPublicAccess,
    preview,
    // Where html blocks that still carry inline code are shown from.
    contentOrigin: contentDeliveryOrigin(),
    // The speaker view's panes show code exercises as their code: the one that
    // runs is on the presenter's screen.
    codeExercises: preview ? null : await deckCodeExercises(request, slide, shareCode),
  };
};

export default function SlideFollow() {
  const { slide, slideContent, contentError, shareCode, preview, contentOrigin, codeExercises } =
    useLoaderData<typeof loader>();

  // Extract theme from slideContent for Sandpack auto-theme detection
  const currentSlideTheme = useMemo(() => {
    if (slideContent) {
      const themeMatch = slideContent.match(/data-theme="([^"]+)"/);
      if (themeMatch) {
        return themeMatch[1];
      }
    }
    return 'white';
  }, [slideContent]);

  // Authorization is handled by assertSlideAccess in the loader
  // If we reach here, user has view access (via public slide, membership, or shareCode)

  return (
    <>
      <RevealPresenter
        contentOrigin={contentOrigin}
        initialContent={slideContent}
        initialError={contentError}
        slideId={slide.id}
        isPresenter={false}
        shareCode={shareCode}
        previewMode={preview}
        multiplexId={slide.multiplex_id ?? undefined}
        // Note: multiplexSecret intentionally NOT passed to followers
        // Only presenters (in $slideId_.present) should have the secret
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
