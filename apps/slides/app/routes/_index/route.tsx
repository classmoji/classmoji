import { Pill } from '@classmoji/ui-components';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLoaderData, Link, useFetcher, data } from 'react-router';
import { Popconfirm, Modal, Input, Tooltip, Spin } from 'antd';

import { useToast } from '~/hooks';
import getPrisma from '@classmoji/database';
import { getAuthSession, assertSlideAccess } from '@classmoji/auth/server';
import { UploadTooLargeError, readLimitedFormData } from '@classmoji/utils/upload-limit';
import { reportError } from '@classmoji/utils/error-report';
import { ClassmojiService } from '@classmoji/services';
import { ContentService } from '@classmoji/content';
import { isDeckSlide, slideService } from '@classmoji/services/slides';
import { resolveDeckThumbnailUrls } from '~/utils/deckDelivery.server';
import { enqueueDeckThumbnail } from '~/utils/deckThumbnailEnqueue.server';
import { deckOnlyMessage, isDeckKind } from '~/utils/slideKind';
import { classroomWriteRefusal } from '~/utils/classroomWrites';
import { liveEditingEnv, notifyDeckMeta } from '~/utils/collab/collab.server';
import { auditActor } from '@classmoji/auth/audit-actor';
import { recordAudit } from '~/utils/audit.server';

/**
 * What ONE card is built from — the whole of what this page sends the browser.
 *
 * The loader used to spread the Prisma row (`...slide`) into its payload, so
 * every column of `Slide` was serialized into the HTML: the multiplex id and
 * secret that let a client drive a presentation, and now a file slide's repo
 * path and a link slide's destination as well. The cards draw a title, a kind,
 * a draft badge, a classroom and a linked repository's name, so that is the
 * list — anything a card starts showing gets added here deliberately.
 */
interface SlideCard {
  id: string;
  title: string;
  kind: string;
  is_draft: boolean;
  classroom: { slug: string; name: string; content_namespace: string | null } | null;
  repositoryTitle: string | null;
  thumbnailUrl: string | null;
}

/** The one place a slide row becomes a card. Used by the loader and by duplicate. */
function toSlideCard(
  slide: {
    id: string;
    title: string;
    kind?: string | null;
    is_draft: boolean;
    classroom?: { slug: string; name: string; content_namespace?: string | null } | null;
    links?: Array<{ repository?: { title?: string | null } | null }> | null;
  },
  thumbnailUrl: string | null = null
): SlideCard {
  return {
    id: slide.id,
    title: slide.title,
    kind: slide.kind ?? 'DECK',
    is_draft: slide.is_draft,
    classroom: slide.classroom
      ? {
          slug: slide.classroom.slug,
          name: slide.classroom.name,
          content_namespace: slide.classroom.content_namespace ?? null,
        }
      : null,
    repositoryTitle: slide.links?.[0]?.repository?.title ?? null,
    thumbnailUrl,
  };
}

export const loader = async ({ request }: { request: Request }) => {
  // 1. Require authentication
  const authData = await getAuthSession(request);
  if (!authData) {
    throw new Response('Unauthorized', { status: 401 });
  }

  // 2. Get user's classroom memberships with roles
  const memberships = await getPrisma().classroomMembership.findMany({
    where: { user_id: authData.userId },
    select: { classroom_id: true, role: true },
  });

  // 3. Separate classrooms by role - staff can see drafts, students cannot
  const staffRoles = ['OWNER', 'TEACHER', 'ASSISTANT'];
  const staffClassroomIds = memberships
    .filter(m => staffRoles.includes(m.role))
    .map(m => m.classroom_id);
  const studentClassroomIds = memberships
    .filter(m => !staffRoles.includes(m.role))
    .map(m => m.classroom_id);

  // 4. Build query: staff sees all slides, students see only published
  const whereConditions = [];
  if (staffClassroomIds.length > 0) {
    // Staff can see all slides (including drafts)
    whereConditions.push({ classroom_id: { in: staffClassroomIds } });
  }
  if (studentClassroomIds.length > 0) {
    // Students can only see published slides
    whereConditions.push({
      classroom_id: { in: studentClassroomIds },
      is_draft: false,
    });
  }

  // If user has no classroom memberships, return empty
  if (whereConditions.length === 0) {
    return {
      slides: [] as SlideCard[],
      webappUrl: process.env.WEBAPP_URL || 'http://localhost:3000',
    };
  }

  // 5. Fetch slides with role-based filtering
  //
  // The classroom now carries what a THUMBNAIL URL is resolved from as well as
  // what the card prints: the repo the image lives in, the key version its
  // signature is derived under, and whether the delivery layer is on for this
  // classroom at all. None of that reaches the client — it is stripped below,
  // so the shape the component sees is exactly what it was.
  const recentSlides = await getPrisma().slide.findMany({
    where: { OR: whereConditions },
    take: 20,
    orderBy: { updated_at: 'desc' },
    include: {
      classroom: {
        select: {
          id: true,
          slug: true,
          name: true,
          content_namespace: true,
          content_repo: true,
          content_key_version: true,
          content_delivery_enabled: true,
          git_organization: { select: { login: true } },
        },
      },
      // The card names the deck's repository. A deck can also be linked to a
      // quiz (source material), so take a repository link, not just any.
      links: {
        where: { repository_id: { not: null } },
        include: {
          repository: true,
        },
        take: 1,
      },
    },
  });

  // ONE delivery call per classroom and tier — not one per deck, and none at
  // all for a deck that has never been rendered. This is the whole of the
  // per-deck work the index does now: it used to do none here and all of it
  // twenty times over, once inside each iframe's own `$slideId` loader.
  const thumbnails = await resolveDeckThumbnailUrls(recentSlides);

  return {
    slides: recentSlides.map(slide => toSlideCard(slide, thumbnails.get(slide.id) ?? null)),
    webappUrl: process.env.WEBAPP_URL || 'http://localhost:3000',
  };
};

/**
 * The most this action reads of a body. Every intent posts a few short text
 * fields (an intent, a slide id, a title), never a file.
 */
const INDEX_ACTION_BODY_MAX_BYTES = 64 * 1024;

/**
 * Delete, rename and duplicate write: in a LOCKED or UNPUBLISHED classroom only
 * its owner may. Decided on the deck's classroom as `assertSlideAccess` loaded
 * it, at the caller's role there.
 */
const writeRefusal = (access: Awaited<ReturnType<typeof assertSlideAccess>>, intent: string) =>
  classroomWriteRefusal(
    (access.slide.classroom as { status?: string } | undefined)?.status,
    access.membership?.role,
    { intent }
  );

/**
 * The audit row of a change this list made to a deck (SLIDES), for the caller
 * the deck's gate admitted, written after the change; a failed write is
 * reported (`audit_miss`), never thrown. `edit` access always resolves a role.
 */
const auditSlideChange = async (
  request: Request,
  access: Awaited<ReturnType<typeof assertSlideAccess>>,
  row: {
    action: 'CREATE' | 'UPDATE';
    tool: `slides:${string}`;
    slideId: string;
    data: Record<string, unknown>;
  }
) => {
  const role = access.membership?.role;
  if (!access.userId || !role) return;
  await recordAudit(request, {
    user_id: access.userId,
    classroom_id: access.slide.classroom_id,
    role,
    resource_type: 'SLIDES',
    resource_id: row.slideId,
    action: row.action,
    data: { tool: row.tool, ...row.data },
  });
};

export const action = async ({ request }: { request: Request }) => {
  // A session before the body is touched. Every intent needs one — each is
  // gated by `assertSlideAccess` below, which refuses an anonymous caller — and
  // this refusal is the same for every slide id, so it tells a caller nothing
  // about which decks exist.
  const authData = await getAuthSession(request);
  if (!authData) {
    return data({ error: 'Sign in to continue.' }, { status: 401 });
  }

  // Then the body, through the byte-counting reader.
  let formData: FormData;
  try {
    formData = await readLimitedFormData(request, INDEX_ACTION_BODY_MAX_BYTES);
  } catch (error: unknown) {
    if (error instanceof UploadTooLargeError) {
      return data({ error: 'Request body is too large.' }, { status: 413 });
    }
    throw error;
  }
  const intent = formData.get('intent');

  if (intent === 'delete') {
    const slideId = formData.get('slideId') as string | null;

    if (!slideId) {
      return { error: 'Slide ID is required' };
    }

    // Authorization: require edit permission to delete slides
    let access: Awaited<ReturnType<typeof assertSlideAccess>>;
    try {
      access = await assertSlideAccess({
        request,
        slideId,
        accessType: 'edit',
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'You do not have permission to delete this slide';
      return { error: message };
    }
    await recordMutationRefusal(
      request,
      {
        userId: access.userId,
        classroom: {
          id: access.slide.classroom_id,
          status: (access.slide.classroom as { status?: string } | undefined)?.status,
        },
        role: access.membership?.role,
      },
      'slides:list.delete'
    );
    const locked = writeRefusal(access, 'delete');
    if (locked) return locked;

    // Delete the slide (no theme cleanup for simple deletion). The service
    // records the deleted deck for the caller.
    try {
      await slideService.deleteSlide({
        slideId,
        deleteTheme: false,
        actor: await auditActor(
          request,
          { userId: access.userId as string, membership: access.membership },
          'slides:slide.delete'
        ),
      });
      return { success: true, intent: 'delete', deletedSlideId: slideId };
    } catch (error: unknown) {
      console.error('Failed to delete slide:', error);
      reportError(error, { surface: 'slides.list_action', tags: { intent: 'delete' } });
      const message = error instanceof Error ? error.message : 'Failed to delete slide';
      return { error: message };
    }
  }

  // A card scrolled into view with no stored thumbnail. Nobody is waiting on
  // the answer and nothing is shown either way — the placeholder stays until a
  // render lands and the next load picks it up.
  if (intent === 'thumbnail') {
    const slideId = formData.get('slideId') as string | null;
    if (!slideId) return { intent: 'thumbnail', outcome: 'invalid' };

    // A SESSION first — checked at the top of the action, before the body was
    // read. This endpoint spends a render — a booted browser, a commit into a
    // content repo — and the loader that produces the placeholder cards it
    // answers for is behind a session already.

    // Then the same gate the card's own link is behind: a viewer may ask for a
    // picture of a deck they may open, and nothing else. A refusal answers the
    // same shape as a rate-limited request — this endpoint tells a caller
    // nothing about decks it cannot see.
    try {
      await assertSlideAccess({ request, slideId, accessType: 'view' });
    } catch {
      return { intent: 'thumbnail', outcome: 'rate-limited' };
    }

    const slide = await getPrisma().slide.findUnique({
      where: { id: slideId },
      select: {
        id: true,
        kind: true,
        classroom_id: true,
        thumbnail_path: true,
        thumbnail_rendered_at: true,
      },
    });
    // Already has one: the client's copy of the loader data is simply behind.
    if (!slide || slide.thumbnail_path) return { intent: 'thumbnail', outcome: 'rate-limited' };
    // A file or a link has no deck to screenshot. The render task refuses these
    // too, but that refusal costs a queued run and a Browser Run slot; this one
    // costs a comparison. Same shape as every other refusal here.
    if (slide.kind !== 'DECK') return { intent: 'thumbnail', outcome: 'rate-limited' };

    return { intent: 'thumbnail', outcome: await enqueueDeckThumbnail(slide) };
  }

  if (intent === 'rename') {
    const slideId = formData.get('slideId') as string | null;
    const newTitle = formData.get('title') as string | null;

    if (!slideId || !newTitle) {
      return { error: 'Slide ID and title are required' };
    }

    // Authorization: require edit permission to rename slides
    let access: Awaited<ReturnType<typeof assertSlideAccess>>;
    try {
      access = await assertSlideAccess({
        request,
        slideId,
        accessType: 'edit',
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'You do not have permission to rename this slide';
      return { error: message };
    }
    await recordMutationRefusal(
      request,
      {
        userId: access.userId,
        classroom: {
          id: access.slide.classroom_id,
          status: (access.slide.classroom as { status?: string } | undefined)?.status,
        },
        role: access.membership?.role,
      },
      'slides:list.rename'
    );
    const locked = writeRefusal(access, 'rename');
    if (locked) return locked;

    try {
      const updated = await getPrisma().slide.update({
        where: { id: slideId },
        data: { title: newTitle.trim() },
        select: {
          id: true,
          title: true,
          classroom_id: true,
          kind: true,
          classroom: { select: { collab_enabled: true } },
        },
      });
      const { classroom, kind, ...slide } = updated;

      // As MCP `slide_update` records it: the field, never the title.
      if (slide.title !== access.slide.title) {
        await auditSlideChange(request, access, {
          action: 'UPDATE',
          tool: 'slides:slide.rename',
          slideId: slide.id,
          data: { fields: ['title'] },
        });
      }

      // Update the content manifest
      await ClassmojiService.contentManifest.saveManifest(slide.classroom_id);

      // A deck open live shows its new title without a reload (best effort).
      const liveEnv = isDeckKind(kind) ? liveEditingEnv(classroom) : null;
      if (liveEnv) await notifyDeckMeta(liveEnv, slide.id, { title: slide.title });

      return { success: true, intent: 'rename', slide };
    } catch (error: unknown) {
      console.error('Failed to rename slide:', error);
      reportError(error, { surface: 'slides.list_action', tags: { intent: 'rename' } });
      const message = error instanceof Error ? error.message : 'Failed to rename slide';
      return { error: message };
    }
  }

  if (intent === 'duplicate') {
    const slideId = formData.get('slideId') as string | null;

    if (!slideId) {
      return { error: 'Slide ID is required' };
    }

    // Authorization: require edit permission to duplicate slides
    let access: Awaited<ReturnType<typeof assertSlideAccess>>;
    try {
      access = await assertSlideAccess({
        request,
        slideId,
        accessType: 'edit',
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : 'You do not have permission to duplicate this slide';
      return { error: message };
    }
    await recordMutationRefusal(
      request,
      {
        userId: access.userId,
        classroom: {
          id: access.slide.classroom_id,
          status: (access.slide.classroom as { status?: string } | undefined)?.status,
        },
        role: access.membership?.role,
      },
      'slides:list.duplicate'
    );
    const locked = writeRefusal(access, 'duplicate');
    if (locked) return locked;

    try {
      // Fetch the slide with classroom and git organization info
      const slide = await getPrisma().slide.findUnique({
        where: { id: slideId },
        include: {
          classroom: {
            include: { git_organization: true },
          },
        },
      });

      if (!slide) {
        return { error: 'Slide not found' };
      }

      // Deck-only. Everything below is written for a deck: it copies the folder,
      // rewrites the paths inside `index.html`/`deck.json`, and creates a row
      // with NO `kind` or `source_*` — which for a file slide would mean a DECK
      // row pointing at a folder that holds a PDF and no document to render.
      // Duplicating a file or a link is a real feature; it is just not this one,
      // and shipping it half-done would leave broken slides behind.
      if (!isDeckSlide(slide)) {
        return { error: deckOnlyMessage(slide.kind, 'duplicate') };
      }

      const gitOrganization = slide.classroom?.git_organization;
      if (!gitOrganization?.login) {
        return { error: 'Git organization not configured for this classroom' };
      }

      // A copy is a new deck (the row below is always one): same plan limit as
      // creating one, checked before the folder copy so a refusal leaves nothing
      // in the content repo. One value for the kind checked and the kind written.
      const copyKind = 'DECK' as const;
      await ClassmojiService.planLimits.assertCanCreateSlide(slide.classroom_id, copyKind);

      // Content repo is STORED and user-editable — never re-derived from the namespace.
      const repo = slide.classroom.content_repo;
      const newSlug = `${slide.slug}-copy-${Date.now()}`;
      const newContentPath = `slides/${newSlug}`;

      // Copy content folder in GitHub
      const copy = await ContentService.copyFolder({
        gitOrganization,
        repo,
        sourcePath: slide.content_path,
        destPath: newContentPath,
        message: `Duplicate slides: ${slide.title}`,
      });

      // The two texts that carry references: the generated index.html and, for
      // deck-first slides, deck.json. 404-tolerant — a legacy deck has no
      // deck.json, and getContent returns null.
      const indexPath = `${newContentPath}/index.html`;
      const deckPath = `${newContentPath}/deck.json`;
      const [indexFile, deckFile] = await Promise.all([
        ContentService.getContent({ gitOrganization, repo, path: indexPath, skipCache: true }),
        ContentService.getContent({ gitOrganization, repo, path: deckPath, skipCache: true }),
      ]);

      // Repoint the copy's references at the copy, through the SAME rewriter
      // the classroom import uses. Not a blind `replaceAll` of the old folder
      // name: that reaches inside a URL belonging to another repo — or another
      // org — and rewrites the matching segment there, turning a reference that
      // at least resolved into one that names a folder existing nowhere.
      //
      // The repo is the same on both sides, so ordinarily only the item folder
      // moves. The exception is a CHAINED reference: a deck that arrived here
      // by import still names the repo it came from, and `copyFolder` has just
      // put those files in the new folder — so those are repointed at this
      // repo, and only where the file is actually in the copy.
      //
      // `shaPaths` comes along for the ride so the rewriter can turn any signed
      // URL in the source deck back into the repo path it names — the stored
      // form, which the deck loader signs again at render — instead of leaving
      // it to expire in the copy and warning about every one.
      const copiedPaths = new Set(copy.paths);
      // The copy is ADDITIVE — the rest of the repo is still there — so the
      // classroom's asset index answers for everything `copyFolder` did not
      // just write. Without it a chained reference to another deck that IS in
      // this repo would be read as broken and counted as a residual.
      let existingPaths: ReadonlySet<string>;
      try {
        existingPaths = await ClassmojiService.contentAssets.listContentAssetPaths(
          slide.classroom_id
        );
      } catch (error: unknown) {
        // The copy goes ahead treating every asset as new.
        reportError(error, {
          surface: 'slides.list_action',
          level: 'warning',
          tags: { intent: 'duplicate' },
        });
        existingPaths = new Set<string>();
      }

      let uncopiedRefs = 0;
      let unresolvedSignedRefs = 0;
      const shaPaths = await ClassmojiService.contentImport.resolveShaPaths(slide.classroom_id, [
        indexFile?.content ?? '',
        deckFile?.content ?? '',
      ]);
      const rewriteCtx = {
        sourceLogin: gitOrganization.login,
        sourceRepo: repo,
        sourcePath: slide.content_path,
        targetLogin: gitOrganization.login,
        targetRepo: repo,
        targetPath: newContentPath,
        shaPaths,
        targetHasPath: (candidate: string) =>
          copiedPaths.has(candidate) || existingPaths.has(candidate),
        onUncopiedRef: () => {
          uncopiedRefs++;
        },
        // Counted, not logged one by one — and deliberately not through the
        // rewriter's own wording, which is written for an IMPORT. A duplicate
        // stays in the same classroom, so a signed URL it could not turn back
        // into a repo path still resolves; it is simply frozen at today's key
        // version instead of following the file.
        onWarn: () => {
          unresolvedSignedRefs++;
        },
      };

      // Everything the copy wrote goes into the asset map now, rather than when
      // the push webhook lands: index.html and deck.json are READ through the
      // map (fetchContentText), and every path in the copy is new. The files
      // `copyFolder` committed come with their blob shas; the two rewrites below
      // then replace index.html's and deck.json's with the rewritten ones.
      //
      // `entries` is read defensively: an older `copyFolder` reported paths only,
      // and a copy without shas simply records nothing until the webhook does.
      const copiedEntries = (copy as { entries?: Array<{ path: string; sha: string }> }).entries;
      const written: Array<{ path: string; sha: string }> = [];

      for (const [path, file] of [
        [indexPath, indexFile],
        [deckPath, deckFile],
      ] as const) {
        if (!file?.content || slide.content_path === newContentPath) continue;
        const updated = ClassmojiService.contentImport.rewriteContentUrls(file.content, rewriteCtx);
        if (updated === file.content) continue;

        const result = await ContentService.put({
          gitOrganization,
          repo,
          path,
          content: updated,
          message: `Rewrite content paths for duplicated slides: ${slide.title}`,
        });
        written.push({ path, sha: result.sha });
      }

      // One line for the duplicate, not one per reference. These are links that
      // were already pointing at another repo and whose files did not come
      // along; repointing them would have invented a path.
      if (uncopiedRefs > 0) {
        console.warn(
          `[slides.duplicate] left ${uncopiedRefs} reference(s) into another ${gitOrganization.login} ` +
            `repository untouched in "${slide.title}" — those files are not in this copy`
        );
      }
      if (unresolvedSignedRefs > 0) {
        console.warn(
          `[slides.duplicate] kept ${unresolvedSignedRefs} signed URL(s) verbatim in ` +
            `"${slide.title}" — the classroom's asset map has no path for them, so the copy ` +
            `holds a frozen URL rather than a reference that follows the file`
        );
      }

      // Never throws: the copy is already committed, and the next sync writes
      // the same rows. A rewritten file's sha supersedes the copied one.
      if (slide.classroom_id) {
        const rows = new Map<string, { path: string; sha: string }>();
        for (const entry of [...(copiedEntries ?? []), ...written]) rows.set(entry.path, entry);
        await ClassmojiService.contentAssets.recordContentAssets(slide.classroom_id, [
          ...rows.values(),
        ]);
      }

      // Create new database record
      const newSlide = await getPrisma().slide.create({
        data: {
          title: `${slide.title} (Copy)`,
          slug: newSlug,
          content_path: newContentPath,
          classroom_id: slide.classroom_id,
          kind: copyKind,
          created_by: authData.userId || slide.created_by,
          is_draft: slide.is_draft,
          is_public: slide.is_public,
          allow_team_edit: slide.allow_team_edit,
          show_speaker_notes: slide.show_speaker_notes,
        },
        include: {
          classroom: {
            select: { slug: true, name: true, content_namespace: true },
          },
          links: {
            include: { repository: true },
            take: 1,
          },
        },
      });

      // A copy is a new deck with new content at a new path, and no thumbnail —
      // `copyFolder` above copies the SOURCE's `thumbnail.webp` into the new
      // folder, but nothing points the new row at it and its picture is of the
      // deck before the path rewrites. Enqueue a real one.
      //
      // Same contract as every other enqueue: after the row lands, never
      // awaited, and unable to fail a duplication that has already committed.
      void ClassmojiService.deckThumbnail.enqueueDeckThumbnail(newSlide.id, slide.classroom_id);

      // The copy is a new deck: recorded on it, naming the deck it copies.
      await auditSlideChange(request, access, {
        action: 'CREATE',
        tool: 'slides:slide.duplicate',
        slideId: newSlide.id,
        data: { source_slide_id: slideId, kind: copyKind },
      });

      // Update the content manifest
      await ClassmojiService.contentManifest.saveManifest(slide.classroom_id);

      // Through the same mapper the loader uses: the client prepends this to
      // the list it already holds, so it has to be a card and nothing more.
      return { success: true, intent: 'duplicate', newSlide: toSlideCard(newSlide) };
    } catch (error: unknown) {
      console.error('Failed to duplicate slide:', error);
      reportError(error, { surface: 'slides.list_action', tags: { intent: 'duplicate' } });
      const message = error instanceof Error ? error.message : 'Failed to duplicate slide';
      return { error: message };
    }
  }

  return { error: 'Unknown action' };
};

/**
 * How many missing thumbnails ONE page load may ask to have rendered.
 *
 * The per-deck window in `deckThumbnailEnqueue.server` is the real cap; this is
 * the blast radius of a single load, so a staff index full of decks nobody has
 * saved since this shipped trickles rather than firing twenty at once. The
 * backfill script is the tool for "render all of them".
 */
const MAX_THUMBNAIL_ENQUEUES = 5;

/**
 * The placeholder's colour, from the classroom rather than the deck.
 *
 * A card with no image still has to be TELLABLE from its neighbours at a glance,
 * and the useful grouping on this page is by course — the badge already prints
 * the classroom slug. Deterministic, so the same class is the same colour on
 * every load and between users; there is no stored accent colour to read.
 */
const PLACEHOLDER_ACCENTS = [
  'bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200',
  'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200',
  'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
  'bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200',
  'bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-200',
  'bg-cyan-100 text-cyan-900 dark:bg-cyan-950 dark:text-cyan-200',
];

function placeholderAccent(seed: string | null | undefined): string {
  if (!seed) return PLACEHOLDER_ACCENTS[0];
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return PLACEHOLDER_ACCENTS[hash % PLACEHOLDER_ACCENTS.length];
}

/**
 * One card's picture: the stored image, or a placeholder that asks for one.
 *
 * This used to be a live `<iframe src="/{id}?preview=true">` — a full
 * authenticated document request per deck, booting Reveal.js inside a
 * 0.2-scaled frame, twenty of them on a staff index. The real cost was never
 * the deck text: it was the unguarded shared-theme preload behind each one
 * (a Prisma read, an installation-token mint and three authenticated GitHub
 * calls per frame) plus a subscription-tier query per card. A stored image
 * deletes both without either code path being touched.
 *
 * The observer exists only for decks with NO image. It fires once, disconnects,
 * and asks the server; the answer changes nothing on screen, because a render
 * takes seconds and commits to git. The next load has the picture.
 */
function DeckThumbnail({
  slide,
  accentSeed,
  onNeedsRender,
}: {
  slide: { id: string; title: string; thumbnailUrl?: string | null };
  accentSeed: string | null | undefined;
  onNeedsRender: (slideId: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const accent = placeholderAccent(accentSeed);

  useEffect(() => {
    if (slide.thumbnailUrl) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.disconnect();
          onNeedsRender(slide.id);
        }
      },
      // A little ahead of the fold: the picture is for the NEXT load either
      // way, so asking slightly early costs nothing and asking late wastes the
      // scroll that would have justified it.
      { rootMargin: '200px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [slide.id, slide.thumbnailUrl, onNeedsRender]);

  if (slide.thumbnailUrl) {
    return (
      <img
        src={slide.thumbnailUrl}
        // Decorative: the deck's title is the card's own <h3>, right below this,
        // and a screen reader announcing it twice is worse than not at all.
        alt=""
        loading="lazy"
        decoding="async"
        className="w-full h-full object-cover"
      />
    );
  }

  return (
    <div
      ref={ref}
      className={`w-full h-full flex items-center justify-center px-6 text-center ${accent}`}
    >
      <span className="text-sm font-medium line-clamp-3">{slide.title}</span>
    </div>
  );
}

export default function SlidesIndex() {
  const toast = useToast();
  const { slides: initialSlides, webappUrl } = useLoaderData<typeof loader>();
  const [slides, setSlides] = useState(initialSlides);
  const [renameModal, setRenameModal] = useState<{
    open: boolean;
    slide: { id: string; title: string } | null;
  }>({ open: false, slide: null });
  const [renameValue, setRenameValue] = useState('');
  const [progressModal, setProgressModal] = useState<{
    open: boolean;
    action: string | null;
    slideTitle: string;
  }>({ open: false, action: null, slideTitle: '' });
  const fetcher = useFetcher();

  /**
   * Thumbnail requests go out as a bare `fetch`, NOT through a fetcher.
   *
   * Two reasons, both about not disturbing the page. A fetcher submission
   * revalidates the loader when it settles, and five of those would re-run the
   * whole index query for a result that cannot have changed yet. And a single
   * fetcher aborts its own in-flight request when it is submitted again, so
   * five enqueues down one fetcher would be one enqueue and four cancellations.
   *
   * `?index` because this posts to the INDEX route's action, not the root
   * layout's.
   */
  const requestedThumbnails = useRef<Set<string>>(new Set());
  const thumbnailBudget = useRef(MAX_THUMBNAIL_ENQUEUES);
  const requestThumbnail = useCallback((slideId: string) => {
    if (requestedThumbnails.current.has(slideId)) return;
    if (thumbnailBudget.current <= 0) return;
    requestedThumbnails.current.add(slideId);
    thumbnailBudget.current -= 1;

    const body = new FormData();
    body.append('intent', 'thumbnail');
    body.append('slideId', slideId);
    // Nothing is awaited and nothing is shown: the render lands in git seconds
    // from now, and the next load of this page is what picks it up.
    void fetch('/?index', { method: 'POST', body }).catch(() => {});
  }, []);

  // Handle action responses
  useEffect(() => {
    if (fetcher.data?.success) {
      if (fetcher.data.intent === 'delete' && fetcher.data.deletedSlideId) {
        toast.success('Slide deleted successfully');
        setSlides(prev => prev.filter(s => s.id !== fetcher.data.deletedSlideId));
        setProgressModal({ open: false, action: null, slideTitle: '' });
      } else if (fetcher.data.intent === 'rename' && fetcher.data.slide) {
        toast.success('Slide renamed successfully');
        setSlides(prev =>
          prev.map(s =>
            s.id === fetcher.data.slide.id ? { ...s, title: fetcher.data.slide.title } : s
          )
        );
        setRenameModal({ open: false, slide: null });
        setRenameValue('');
      } else if (fetcher.data.intent === 'duplicate' && fetcher.data.newSlide) {
        toast.success('Slide duplicated successfully');
        setSlides(prev => [fetcher.data.newSlide, ...prev]);
        setProgressModal({ open: false, action: null, slideTitle: '' });
      }
    } else if (fetcher.data?.error) {
      toast.error(fetcher.data.error);
      setProgressModal({ open: false, action: null, slideTitle: '' });
    }
  }, [fetcher.data]);

  const handleDelete = (slide: { id: string; title: string }) => {
    setProgressModal({ open: true, action: 'delete', slideTitle: slide.title });
    fetcher.submit({ intent: 'delete', slideId: slide.id }, { method: 'post' });
  };

  const handleRename = () => {
    if (!renameModal.slide || !renameValue.trim()) return;
    fetcher.submit(
      { intent: 'rename', slideId: renameModal.slide.id, title: renameValue },
      { method: 'post' }
    );
  };

  const handleDuplicate = (slide: { id: string; title: string }) => {
    setProgressModal({ open: true, action: 'duplicate', slideTitle: slide.title });
    fetcher.submit({ intent: 'duplicate', slideId: slide.id }, { method: 'post' });
  };

  const openRenameModal = (slide: { id: string; title: string }) => {
    setRenameModal({ open: true, slide });
    setRenameValue(slide.title);
  };

  const isSubmitting = fetcher.state === 'submitting';

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      {/* Header */}
      <header className="border-b border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
        <div className="max-w-7xl mx-auto px-4 py-6">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Slides</h1>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                View and present your course slides
              </p>
            </div>
            <a
              href={webappUrl}
              className="text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
            >
              ← Back to Classmoji
            </a>
          </div>
        </div>
      </header>

      {/* Content */}
      <main className="max-w-7xl mx-auto px-4 py-8">
        {slides.length === 0 ? (
          <div className="text-center py-12">
            <div className="text-4xl mb-4">📊</div>
            <h2 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
              No slides yet
            </h2>
            <p className="text-gray-500 dark:text-gray-400">
              Slides will appear here once they&apos;re created in your courses.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {slides.map(slide => (
              <div
                key={slide.id}
                className="relative group bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600 transition-colors overflow-hidden"
              >
                {/* Slide Preview */}
                {/* `reloadDocument` for everything that is not a deck. For
                    those kinds `/{slideId}` is a 302 — to a signed download or
                    to somebody else's site — and a classroom with no delivery
                    layer is sent to `/{slideId}/download`, a RESOURCE route
                    with nothing for the client router to render. A full
                    document navigation is what makes the browser follow it. */}
                <Link
                  to={`/${slide.id}?returnUrl=${encodeURIComponent('/')}`}
                  reloadDocument={!isDeckKind(slide.kind)}
                  className="block"
                >
                  <div className="aspect-video bg-gray-100 dark:bg-gray-700 overflow-hidden relative">
                    <DeckThumbnail
                      slide={slide}
                      accentSeed={slide.classroom?.slug || slide.classroom?.name}
                      onNeedsRender={requestThumbnail}
                    />
                    {/* Badges overlay, on a solid ground: dark-mode pills are see-through. */}
                    <div className="absolute top-2 right-2 flex flex-col items-end gap-1">
                      <span className="inline-flex rounded-full bg-white shadow-sm dark:bg-gray-800">
                        <Pill hue="neutral">{slide.classroom?.slug || slide.classroom?.name}</Pill>
                      </span>
                      {slide.is_draft && (
                        <span className="inline-flex rounded-full bg-white shadow-sm dark:bg-gray-800">
                          <Pill hue="honey">Draft</Pill>
                        </span>
                      )}
                    </div>
                  </div>
                </Link>

                {/* Card Content */}
                <div className="p-4">
                  {/* Same reason as the picture above it. */}
                  <Link
                    to={`/${slide.id}?returnUrl=${encodeURIComponent('/')}`}
                    reloadDocument={!isDeckKind(slide.kind)}
                    className="block"
                  >
                    <h3 className="font-medium text-gray-900 dark:text-white truncate">
                      {slide.title}
                    </h3>
                    <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 truncate">
                      {slide.repositoryTitle || '—'}
                    </p>
                    <div className="mt-2 text-xs text-gray-400 dark:text-gray-500">
                      {slide.classroom?.content_namespace}
                    </div>
                  </Link>
                </div>

                {/* Action buttons - shown on hover */}
                <div className="absolute top-2 left-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                  {/* Deck-only: `?mode=edit` on a file or a link never opens the
                      editor — that URL is a download or an offsite redirect. */}
                  {isDeckKind(slide.kind) && (
                    <Tooltip title="Edit">
                      <Link
                        to={`/${slide.id}?mode=edit&returnUrl=${encodeURIComponent('/')}`}
                        className="p-1.5 bg-white/90 dark:bg-gray-800/90 text-gray-600 hover:text-blue-600 dark:text-gray-300 dark:hover:text-blue-400 rounded-md transition-colors shadow-sm"
                        onClick={e => e.stopPropagation()}
                      >
                        <svg
                          className="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                          />
                        </svg>
                      </Link>
                    </Tooltip>
                  )}
                  <Tooltip title="Rename">
                    <button
                      className="p-1.5 bg-white/90 dark:bg-gray-800/90 text-gray-600 hover:text-blue-600 dark:text-gray-300 dark:hover:text-blue-400 rounded-md transition-colors shadow-sm"
                      onClick={e => {
                        e.stopPropagation();
                        e.preventDefault();
                        openRenameModal(slide);
                      }}
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A2 2 0 013 12V7a4 4 0 014-4z"
                        />
                      </svg>
                    </button>
                  </Tooltip>
                  {/* Deck-only: the duplicate path copies a deck's folder and
                      rewrites the paths inside it. The action refuses the rest. */}
                  {isDeckKind(slide.kind) && (
                    <Tooltip title="Duplicate">
                      <button
                        className="p-1.5 bg-white/90 dark:bg-gray-800/90 text-gray-600 hover:text-green-600 dark:text-gray-300 dark:hover:text-green-400 rounded-md transition-colors shadow-sm disabled:opacity-50"
                        onClick={e => {
                          e.stopPropagation();
                          e.preventDefault();
                          handleDuplicate(slide);
                        }}
                        disabled={progressModal.open}
                      >
                        <svg
                          className="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                          />
                        </svg>
                      </button>
                    </Tooltip>
                  )}
                  <Popconfirm
                    title="Delete slide"
                    description={`Are you sure you want to delete "${slide.title}"?`}
                    onConfirm={() => handleDelete(slide)}
                    okText="Yes, delete"
                    cancelText="No"
                    okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
                    cancelButtonProps={{ className: 'btn btn-sm' }}
                    styles={{ root: { maxWidth: 300 } }}
                    disabled={progressModal.open}
                  >
                    <Tooltip title="Delete">
                      <button
                        className="p-1.5 bg-white/90 dark:bg-gray-800/90 text-gray-600 hover:text-red-600 dark:text-gray-300 dark:hover:text-red-400 rounded-md transition-colors shadow-sm"
                        onClick={e => e.stopPropagation()}
                      >
                        <svg
                          className="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                          />
                        </svg>
                      </button>
                    </Tooltip>
                  </Popconfirm>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* Rename Modal */}
      <Modal
        title="Rename Slide"
        open={renameModal.open}
        onOk={handleRename}
        onCancel={() => {
          setRenameModal({ open: false, slide: null });
          setRenameValue('');
        }}
        okText="Rename"
        confirmLoading={isSubmitting}
        // Remount on each open so the field's autoFocus runs every time (antd 6
        // would otherwise start focus on the Close button).
        destroyOnHidden
      >
        <div className="py-4">
          <Input
            value={renameValue}
            onChange={e => setRenameValue((e.target as HTMLInputElement).value)}
            placeholder="Enter new title"
            onPressEnter={handleRename}
            autoFocus
          />
        </div>
      </Modal>

      {/* Progress Modal */}
      <Modal open={progressModal.open} footer={null} closable={false} centered width={320}>
        <div className="flex flex-col items-center py-6">
          <Spin size="large" />
          <p className="mt-4 text-gray-700 dark:text-gray-300 text-center">
            {progressModal.action === 'duplicate' ? 'Duplicating' : 'Deleting'}
            <br />
            <span className="font-medium">{progressModal.slideTitle}</span>
          </p>
          {progressModal.action === 'duplicate' && (
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400 text-center">
              Copying content to the content repository...
            </p>
          )}
        </div>
      </Modal>
    </div>
  );
}
