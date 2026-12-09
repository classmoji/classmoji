/**
 * The class-to-class import copies forms (#1127), against a REAL Postgres:
 *
 *   - each form's definition and its FORM assignment come across: a DRAFT
 *     with no published revision, its settings, its questions, its assignment
 *     (unpublished, dates stripped) in the target's counterpart of its module,
 *     and, through the modules phase, its place as a module item;
 *   - nothing a person gave it does: no response, magic link, revision, team
 *     set or run in the target, and no source user id anywhere in the copy
 *     (the materialized roster is gone);
 *   - a peer review's scope maps onto the target's tag or repository copy, or
 *     widens to the class with a warning;
 *   - only the source the server resolved is read: another classroom of the
 *     same owner keeps its forms, and someone who neither owns nor teaches
 *     the source is refused before anything is copied;
 *   - Free (owner A, classroom X) gets the Free-plan note, Pro (owner B,
 *     classroom Y) never does; X still is not Pro, so the forms gates (which
 *     all ask for Pro) are unchanged;
 *   - the modules phase run twice places each form item once;
 *   - an import that does not select forms copies none and skips form items
 *     as before;
 *   - a module holding a form assignment is not "held only by hidden quizzes":
 *     its owner sees the form assignment, so deleting it is refused plainly.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like the
 * other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import {
  FORM_SCOPE_WIDENED_NOTE,
  FREE_PLAN_COPY_NOTE,
  importFinishedAuditData,
} from '../importProgress.ts';
import type { ImportProgress } from '../importProgress.ts';

// The background hand-off: accepted, never run (the test runs the modules
// phase itself, as the task does).
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('an import copies form definitions, never responses', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  let classroomImport: typeof import('../classroomImport.service.ts');
  let configImport: typeof import('../classroomConfigImport.service.ts');
  let moduleService: typeof import('../module.service.ts');

  /** Owner A: Free. Owner B: Pro. C: a student of the source, no staff role. */
  let ownerA: string;
  let ownerB: string;
  let studentC: string;
  let sourceId: string;
  /** Another classroom of A's, whose form must never be copied. */
  let otherId: string;
  let repoCopied: string;
  let repoNotCopied: string;
  let sourceTagId: string;
  /** A tag of the OTHER classroom, named by a source form's peer review. */
  let foreignTagId: string;
  let peerForm: string;
  let surveyForm: string;
  let widenedForm: string;
  /** Classroom X: A's, Free. Classroom Y: B's, Pro. */
  let X: string;
  let Y: string;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `formimport-${label}-${++serial}-${suite}@example.test`,
        name: `Person ${label} ${suite}`,
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owners: string[]) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `formimport-${label}-${suite}`,
        git_org_id: orgId,
        name: `Form import ${label} ${suite}`,
        content_namespace: `formimport-${label}-${suite}`,
        content_repo: `content-formimport-${label}-${suite}`,
      },
      select: { id: true },
    });
    for (const owner of owners) {
      await prisma.classroomMembership.create({
        data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
      });
    }
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  const rosterField = (id: string, people: string[]) => ({
    id,
    type: 'roster_select',
    label: 'Who would you like to work with?',
    required: false,
    optionSource: 'roster',
    multiple: true,
    options: people.map(person => ({ id: person, label: `Person ${person}` })),
  });

  const peerReview = (scope: Record<string, string>, people: string[]) => ({
    id: randomUUID(),
    type: 'repeat_group',
    label: 'Rate each teammate',
    required: true,
    repeat: { over: 'teammates', scope, exclude_self: true, require_all_targets: true },
    fields: [
      {
        id: randomUUID(),
        type: 'opinion_scale',
        label: 'Contribution',
        required: true,
        scale: { min: 1, max: 5 },
      },
      { ...rosterField(randomUUID(), people), multiple: false },
    ],
  });

  const importInto = (
    classroomId: string,
    owner: string,
    content: Record<string, boolean> = { forms: true, modules: true }
  ) =>
    classroomImport
      .prepare(owner, {
        sourceClassroomId: sourceId,
        repositories: [{ id: repoCopied, includeQuizzes: false }],
        config: {},
        content,
      })
      .then(prepared => {
        if ('error' in prepared) throw new Error(prepared.error);
        return classroomImport.run({
          state: prepared.state,
          classroom: { id: classroomId, slug: `c-${classroomId.slice(0, 6)}` },
          gitOrgLogin: `fm-${suite}`,
          target: { provider: 'GITHUB', organizationId: null },
          actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
        });
      });

  /** The job the create request left, with its progress typed. */
  const jobOf = async (classroomId: string) => {
    const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: classroomId } });
    return { ...job, progress: job.progress as unknown as ImportProgress };
  };

  /** What the `import-modules` child does, from the job row. */
  const runModulesPhase = async (classroomId: string) => {
    const job = await jobOf(classroomId);
    const maps = job.progress.id_maps ?? {};
    return configImport.importModules(
      job.source_classroom_id,
      classroomId,
      {
        repositories: maps.repositories ?? {},
        quizzes: maps.quizzes ?? {},
        pages: maps.pages ?? {},
        slides: maps.slides ?? {},
        forms: maps.forms ?? {},
        modules: maps.modules ?? {},
      },
      { quizzesImported: false, declinedQuizRepositoryIds: [repoCopied] }
    );
  };

  /**
   * The forms of `classroomId`, as [peer review, lab survey, project review]
   * (by title: copies made in one millisecond tie on `created_at`).
   */
  const formsIn = async (classroomId: string) => {
    const forms = await prisma.form.findMany({
      where: { classroom_id: classroomId },
      include: { assignment: { include: { module: true } } },
    });
    const rank = (title: string) =>
      ['Peer review', 'Lab survey', 'Project review'].findIndex(t => title.startsWith(t));
    return forms.sort((a, b) => rank(a.title) - rank(b.title));
  };

  let resultX: Awaited<ReturnType<typeof importInto>>;
  let resultY: Awaited<ReturnType<typeof importInto>>;

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    classroomImport = await import('../classroomImport.service.ts');
    configImport = await import('../classroomConfigImport.service.ts');
    moduleService = await import('../module.service.ts');

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `formimport-${suite}`,
        login: `fm-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    studentC = await makeUser('c');
    await prisma.subscription.create({ data: { user_id: ownerB, tier: 'PRO' } });

    sourceId = await makeClassroom('source', [ownerA, ownerB]);
    otherId = await makeClassroom('other', [ownerA]);
    await prisma.classroomMembership.create({
      data: {
        classroom_id: sourceId,
        user_id: studentC,
        role: 'STUDENT',
        has_accepted_invite: true,
      },
    });
    const repo = (title: string) =>
      prisma.repository.create({
        data: { classroom_id: sourceId, title, slug: title, template: 'org/t', type: 'INDIVIDUAL' },
        select: { id: true },
      });
    repoCopied = (await repo(`lab-${suite}`)).id;
    repoNotCopied = (await repo(`project-${suite}`)).id;
    sourceTagId = (
      await prisma.tag.create({
        data: { classroom_id: sourceId, name: `Project teams ${suite}` },
        select: { id: true },
      })
    ).id;

    const week = await prisma.module.create({
      data: { classroom_id: sourceId, title: `Week 1 ${suite}`, slug: `week-1-${suite}` },
      select: { id: true },
    });
    const people = [ownerA, studentC];

    // 1. A published peer review, scoped to a team tag, with responses, a
    //    magic link, a team set and a run built from them, and an assignment.
    const peer = await prisma.form.create({
      data: {
        classroom_id: sourceId,
        title: `Peer review ${suite}`,
        slug: `peer-review-${suite}`,
        description: 'Tell us how the project went.',
        access: 'CLASSROOM',
        status: 'OPEN',
        response_cap: 40,
        closes_at: new Date('2026-12-20T23:59:00Z'),
        responses_per_person: 'REPLACE',
        save_partials: false,
        confirmation_email: true,
        created_by: ownerA,
        draft_fields: {
          definition_version: 1,
          fields: [
            rosterField(randomUUID(), people),
            peerReview({ by: 'tag', tag_id: sourceTagId }, people),
          ],
        },
      },
      select: { id: true, draft_fields: true },
    });
    peerForm = peer.id;
    const revision = await prisma.formRevision.create({
      data: { form_id: peer.id, version: 1, fields: peer.draft_fields as object },
      select: { id: true },
    });
    await prisma.form.update({
      where: { id: peer.id },
      data: { current_revision_id: revision.id },
    });
    const response = await prisma.formResponse.create({
      data: {
        form_id: peer.id,
        revision_id: revision.id,
        user_id: studentC,
        email: `c-${suite}@example.test`,
        email_normalized: `c-${suite}@example.test`,
        name: 'Student C',
        answers: { anything: 'my private answer' },
        submission_state: 'SUBMITTED',
        staff_note: 'staff note',
      },
      select: { id: true },
    });
    await prisma.formMagicToken.create({
      data: {
        response_id: response.id,
        token_hash: `hash-${suite}`,
        expires_at: new Date(Date.now() + 3_600_000),
      },
    });
    const teamSet = await prisma.teamSet.create({
      data: {
        classroom_id: sourceId,
        form_id: peer.id,
        name: `pairs-${suite}`,
        config: { version: 1 },
        created_by: ownerA,
      },
      select: { id: true },
    });
    await prisma.teamSetRun.create({
      data: {
        team_set_id: teamSet.id,
        number: 1,
        config: {},
        problem: {},
        context: {},
        inputs: { responses: [{ id: response.id, user_id: studentC }] },
        seed: 1,
        engine: 'cpsat@test',
        created_by: ownerA,
      },
    });
    await prisma.assignment.create({
      data: {
        module_id: week.id,
        type: 'FORM',
        form_id: peer.id,
        title: `Peer review ${suite}`,
        slug: `peer-review-${suite}`,
        weight: 7,
        is_extra_credit: true,
        tokens_per_hour: 2,
        is_published: true,
        student_deadline: new Date('2026-12-20T23:59:00Z'),
        release_at: new Date('2026-12-01T09:00:00Z'),
        grades_released: true,
      },
    });

    // 2. A draft survey, placed in the module as content, scoped to the
    //    repository that is copied.
    surveyForm = (
      await prisma.form.create({
        data: {
          classroom_id: sourceId,
          title: `Lab survey ${suite}`,
          slug: `lab-survey-${suite}`,
          access: 'CLASSROOM',
          created_by: ownerA,
          draft_fields: [peerReview({ by: 'repository', repository_id: repoCopied }, [])],
        },
        select: { id: true },
      })
    ).id;
    await prisma.moduleItem.create({
      data: { module_id: week.id, item_type: 'FORM', form_id: surveyForm, position: 3 },
    });

    // 3. A form with two peer reviews: one scoped to a repository the import
    //    does not copy, one naming a tag of another classroom (a definition
    //    an MCP call could have written). Neither may reach the target.
    foreignTagId = (
      await prisma.tag.create({
        data: { classroom_id: otherId, name: `Foreign tag ${suite}` },
        select: { id: true },
      })
    ).id;
    widenedForm = (
      await prisma.form.create({
        data: {
          classroom_id: sourceId,
          title: `Project review ${suite}`,
          slug: `project-review-${suite}`,
          access: 'CLASSROOM',
          created_by: ownerA,
          draft_fields: {
            definition_version: 1,
            fields: [
              peerReview({ by: 'repository', repository_id: repoNotCopied }, []),
              peerReview({ by: 'tag', tag_id: foreignTagId }, []),
            ],
          },
        },
        select: { id: true },
      })
    ).id;

    // Another classroom's form: never part of an import from the source.
    await prisma.form.create({
      data: {
        classroom_id: otherId,
        title: `Other class form ${suite}`,
        slug: `other-${suite}`,
        created_by: ownerA,
      },
    });

    X = await makeClassroom('x', [ownerA]);
    Y = await makeClassroom('y', [ownerB]);
    resultX = await importInto(X, ownerA);
    resultY = await importInto(Y, ownerB);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('copies the source’s three forms, as drafts with no published revision', async () => {
    for (const [classroomId, owner] of [
      [X, ownerA],
      [Y, ownerB],
    ] as const) {
      const forms = await formsIn(classroomId);
      expect(forms.map(f => f.title)).toEqual([
        `Peer review ${suite}`,
        `Lab survey ${suite}`,
        `Project review ${suite}`,
      ]);
      for (const form of forms) {
        expect(form).toMatchObject({
          classroom_id: classroomId,
          status: 'DRAFT',
          current_revision_id: null,
          closes_at: null,
          created_by: owner,
        });
      }
      expect(forms[0]).toMatchObject({
        slug: `peer-review-${suite}`,
        description: 'Tell us how the project went.',
        access: 'CLASSROOM',
        response_cap: 40,
        responses_per_person: 'REPLACE',
        save_partials: false,
        confirmation_email: true,
      });
    }
    expect(resultX.successMessage).toContain('3 forms');
  });

  it('copies no response, magic link, revision, team set or run', async () => {
    for (const classroomId of [X, Y]) {
      const ofTarget = { form: { classroom_id: classroomId } };
      expect(await prisma.formResponse.count({ where: ofTarget })).toBe(0);
      expect(
        await prisma.formMagicToken.count({
          where: { response: { form: { classroom_id: classroomId } } },
        })
      ).toBe(0);
      expect(await prisma.formRevision.count({ where: ofTarget })).toBe(0);
      expect(await prisma.teamSet.count({ where: { classroom_id: classroomId } })).toBe(0);
      expect(
        await prisma.teamSetRun.count({ where: { team_set: { classroom_id: classroomId } } })
      ).toBe(0);
    }
    // The source keeps all of its own.
    expect(await prisma.formResponse.count({ where: { form_id: peerForm } })).toBe(1);
  });

  it('carries no source person, tag or repository id in any copy', async () => {
    const sourceIds = [
      ownerA,
      ownerB,
      studentC,
      sourceTagId,
      foreignTagId,
      repoCopied,
      repoNotCopied,
      sourceId,
      otherId,
    ];
    for (const [classroomId, importer] of [
      [X, ownerA],
      [Y, ownerB],
    ] as const) {
      const forms = await formsIn(classroomId);
      // The definitions name nobody: the roster that was materialized in
      // them is gone, and their scopes name the target's own rows.
      const definitions = JSON.stringify(forms.map(f => f.draft_fields));
      for (const id of sourceIds) expect(definitions).not.toContain(id);
      // The rows name the importer (who made the copy) and no one else.
      const rows = JSON.stringify(forms);
      for (const id of sourceIds.filter(id => id !== importer)) expect(rows).not.toContain(id);
      expect(rows).not.toContain('my private answer');
      expect(rows).not.toContain('staff note');
    }
  });

  it('keeps the questions, with every roster option list empty', async () => {
    const [peer] = await formsIn(X);
    const fields = (peer.draft_fields as { fields: Array<Record<string, unknown>> }).fields;
    expect(fields.map(f => f.type)).toEqual(['roster_select', 'repeat_group']);
    expect(fields[0].options).toEqual([]);
    const inner = fields[1].fields as Array<Record<string, unknown>>;
    expect(inner.map(f => f.type)).toEqual(['opinion_scale', 'roster_select']);
    expect(inner[1].options).toEqual([]);
  });

  it('maps peer review scopes onto the target, and widens one it cannot map', async () => {
    const [peer, survey, widened] = await formsIn(X);
    const scopeOf = (form: { draft_fields: unknown }) => {
      const raw = form.draft_fields as unknown;
      const fields = (Array.isArray(raw) ? raw : (raw as { fields: unknown[] }).fields) as Array<{
        type: string;
        repeat?: { scope: Record<string, string> };
      }>;
      return fields.find(f => f.type === 'repeat_group')!.repeat!.scope;
    };

    const tag = await prisma.tag.findUniqueOrThrow({ where: { id: scopeOf(peer).tag_id } });
    expect(tag).toMatchObject({ classroom_id: X, name: `Project teams ${suite}` });

    const repoCopy = await prisma.repository.findUniqueOrThrow({
      where: { id: scopeOf(survey).repository_id },
    });
    expect(repoCopy).toMatchObject({ classroom_id: X, title: `lab-${suite}` });
    // A bare list stays a bare list.
    expect(Array.isArray(survey.draft_fields)).toBe(true);

    // Both of the third form's scopes cover the class: the repository was not
    // copied, and the tag is another classroom's.
    const widenedScopes = (
      widened.draft_fields as { fields: Array<Record<string, unknown>> }
    ).fields.map(f => (f.repeat as { scope: unknown }).scope);
    expect(widenedScopes).toEqual([{ by: 'classroom' }, { by: 'classroom' }]);
    // The other classroom's tag never reached a target, not even by name.
    expect(
      await prisma.tag.count({
        where: { classroom_id: { in: [X, Y] }, name: `Foreign tag ${suite}` },
      })
    ).toBe(0);
    // Said once, as a note: every form was copied, so nothing reads as skipped.
    for (const result of [resultX, resultY]) {
      expect(result.importWarnings.filter(w => w === FORM_SCOPE_WIDENED_NOTE)).toHaveLength(1);
      expect(result.successMessage).toContain(FORM_SCOPE_WIDENED_NOTE);
      expect(result.successMessage).not.toMatch(/skipped/);
    }
    expect(widenedForm).toBeTruthy();
  });

  it('gives the form its assignment: unpublished, dates stripped, in its module', async () => {
    const [peer, survey, widened] = await formsIn(X);
    expect(peer.assignment).toMatchObject({
      type: 'FORM',
      title: `Peer review ${suite}`,
      slug: `peer-review-${suite}`,
      weight: 7,
      is_extra_credit: true,
      tokens_per_hour: 2,
      is_published: false,
      student_deadline: null,
      release_at: null,
      closes_at: null,
      grades_released: false,
    });
    expect(peer.assignment?.module).toMatchObject({
      classroom_id: X,
      title: `Week 1 ${suite}`,
      is_published: false,
    });
    expect(survey.assignment).toBeNull();
    expect(widened.assignment).toBeNull();
  });

  it('records the forms on the job: a done chip, the count and the id map', async () => {
    const job = await jobOf(X);
    expect(job.progress.phases.forms).toEqual({ status: 'done', done: 3, total: 3 });
    expect(job.progress.counts?.forms).toBe(3);
    const forms = await formsIn(X);
    expect(Object.values(job.progress.id_maps?.forms ?? {}).sort()).toEqual(
      forms.map(f => f.id).sort()
    );
    expect(Object.keys(job.progress.id_maps?.forms ?? {}).sort()).toEqual(
      [peerForm, surveyForm, widenedForm].sort()
    );
    expect(job.selections).toMatchObject({ content: { forms: true } });
    // The finished row counts them, and nothing else about them.
    const data = importFinishedAuditData({ ...job, status: 'COMPLETED' });
    // Its two notes (the Free plan, the widened scope) leave it completed.
    expect(data).toMatchObject({ counts: { forms: 3 }, status: 'completed', notes: 2 });
    expect(JSON.stringify(data)).not.toContain('Peer review');
  });

  it('places the form item through the modules phase, once however often it runs', async () => {
    const first = await runModulesPhase(X);
    const second = await runModulesPhase(X);
    const items = await prisma.moduleItem.findMany({
      where: { module: { classroom_id: X }, item_type: 'FORM' },
      select: { form_id: true, position: true, module: { select: { title: true } } },
    });
    const [, survey] = await formsIn(X);
    expect(items).toEqual([
      { form_id: survey.id, position: 3, module: { title: `Week 1 ${suite}` } },
    ]);
    expect(first.skipped_items).toBe(0);
    expect(second).toMatchObject({ items: first.items, skipped_items: 0 });
    // One module: the one the form assignment already made, reused.
    expect(await prisma.module.count({ where: { classroom_id: X } })).toBe(1);
  });

  it('notes it once on Free, and never on Pro; the plan is not changed', async () => {
    expect(resultX.importWarnings.filter(w => w === FREE_PLAN_COPY_NOTE)).toHaveLength(1);
    expect(resultX.successMessage).toContain(FREE_PLAN_COPY_NOTE);
    expect(resultY.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
    const { getProStateForClassroomId } = await import('../subscription.service.ts');
    expect((await getProStateForClassroomId(X)).isPro).toBe(false);
    expect((await getProStateForClassroomId(Y)).isPro).toBe(true);
  });

  it('never copies another classroom’s forms, and refuses a source the user does not teach', async () => {
    for (const classroomId of [X, Y]) {
      expect(
        await prisma.form.count({
          where: { classroom_id: classroomId, title: { contains: 'Other class' } },
        })
      ).toBe(0);
    }
    // C is a student of the source: refused before anything is made.
    const before = await prisma.form.count();
    const refused = await classroomImport.prepare(studentC, {
      sourceClassroomId: sourceId,
      repositories: [],
      config: {},
      content: { forms: true },
    });
    expect(refused).toEqual({
      error: 'You must own or teach the source classroom to import from it',
    });
    expect(await prisma.form.count()).toBe(before);
  });

  it('copies no form, and skips form items as before, when forms are not selected', async () => {
    const Z = await makeClassroom('z', [ownerA]);
    const result = await importInto(Z, ownerA, { modules: true });
    expect(await prisma.form.count({ where: { classroom_id: Z } })).toBe(0);
    const job = await jobOf(Z);
    expect(job.progress.phases.forms?.status).toBe('skipped');
    expect(job.progress.id_maps?.forms).toEqual({});
    const summary = await runModulesPhase(Z);
    expect(summary.skipped_items).toBe(1);
    expect(
      await prisma.moduleItem.count({ where: { module: { classroom_id: Z }, item_type: 'FORM' } })
    ).toBe(0);
    expect(result.successMessage).not.toMatch(/form/);
    // Nothing needing Pro was copied into this Free class.
    expect(result.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
    expect(result.importWarnings).not.toContain(FORM_SCOPE_WIDENED_NOTE);
  });

  it('a module holding a form assignment is refused plainly, never as hidden quizzes', async () => {
    const [peer] = await formsIn(X);
    const moduleId = peer.assignment!.module_id;
    const refusal = await moduleService.deleteById(moduleId, X, { quizzesHidden: true }, null).then(
      () => null,
      (error: unknown) => error
    );
    expect(moduleService.isHiddenQuizzesRefusal(refusal)).toBe(false);
    expect((refusal as Error).message).toBe('Module still has assignments');
    expect(await prisma.module.findUnique({ where: { id: moduleId } })).not.toBeNull();
  });
});
