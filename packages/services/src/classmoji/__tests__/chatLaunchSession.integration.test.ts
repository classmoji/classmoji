/**
 * A chat turn and the launch session behind its grant, on a real database: a
 * quiz attempt's and an Ask Moji conversation's turns go through while the LMS
 * learner's launch session stands, and are refused as an ended session, with
 * nothing admitted, once it was ended, its course link was switched off, or it
 * is another person's. A grant under no launch session is not asked.
 * Runs only against a local database that is not the shared dev one.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION } from '@classmoji/utils/quiz-agent';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const RUN =
  Boolean(DATABASE_URL) &&
  /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL) &&
  !/\/classmoji(\?|$)/.test(DATABASE_URL);

describe.skipIf(!RUN)('chat turns under a launch session (real database)', async () => {
  const db = (await import('@classmoji/database')).default();
  const quizChat = await import('../quizChat.service.ts');
  const askMoji = await import('../askMojiChat.service.ts');
  const tag = `chatls-${randomUUID().slice(0, 8)}`;
  const made = { org: '', platform: '', users: [] as string[] };
  let classroomId = '';
  let learnerId = '';
  let otherId = '';
  let quizId = '';
  let linkId = '';

  beforeAll(async () => {
    const user = async (name: string, launchOnly: boolean) => {
      const row = await db.user.create({
        data: {
          name,
          email: launchOnly ? null : `${tag}-${name}@example.test`,
          ...(launchOnly ? { lti_created_at: new Date() } : {}),
        },
      });
      made.users.push(row.id);
      return row.id;
    };
    const ownerId = await user('owner', false);
    learnerId = await user('learner', true);
    otherId = await user('other', true);
    await db.subscription.create({ data: { user_id: ownerId, tier: 'PRO' } });
    made.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: tag, login: tag },
      })
    ).id;
    classroomId = (
      await db.classroom.create({
        data: {
          slug: tag,
          git_org_id: made.org,
          name: tag,
          content_namespace: tag,
          content_repo: tag,
          lti_learner_accounts: 'lms_only',
        },
      })
    ).id;
    await db.classroomSettings.create({
      data: { classroom_id: classroomId, syllabus_bot_enabled: true },
    });
    await db.classroomMembership.createMany({
      data: (
        [
          [ownerId, 'OWNER'],
          [learnerId, 'STUDENT'],
          [otherId, 'STUDENT'],
        ] as const
      ).map(([user_id, role]) => ({
        classroom_id: classroomId,
        user_id,
        role,
        has_accepted_invite: true,
      })),
    });
    quizId = (
      await db.quiz.create({
        data: {
          classroom_id: classroomId,
          name: tag,
          rubric_prompt: 'grade it',
          question_count: 3,
          status: 'PUBLISHED',
          max_attempts: 0,
        },
      })
    ).id;
    const issuer = `https://${tag}.example`;
    made.platform = (
      await db.ltiPlatform.create({
        data: {
          name: tag,
          issuer,
          auth_url: `${issuer}/auth`,
          keys_url: `${issuer}/jwks`,
          api_origin: issuer,
          token_url: `${issuer}/token`,
          kind: 'canvas',
          replay_checked_at: new Date(),
        },
      })
    ).id;
    const install = await db.ltiInstall.create({
      data: {
        platform_id: made.platform,
        client_id: 'c',
        deployment_id: 'd',
        registered_by: ownerId,
        proven_at: new Date(),
        approved_at: new Date(),
      },
    });
    linkId = (
      await db.ltiCourseLink.create({
        data: {
          install_id: install.id,
          platform_id: made.platform,
          tenant: '',
          course_key: tag,
          classroom_id: classroomId,
          bound_by: ownerId,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
        },
      })
    ).id;
  });

  afterAll(async () => {
    await db.ltiCourseLink.deleteMany({ where: { platform_id: made.platform } });
    await db.ltiInstall.deleteMany({ where: { platform_id: made.platform } });
    await db.ltiPlatform.deleteMany({ where: { id: made.platform } });
    await db.gitOrganization.deleteMany({ where: { id: made.org } });
    await db.user.deleteMany({ where: { id: { in: made.users } } });
  });

  beforeEach(async () => {
    await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: null } });
    await db.aIConversation.deleteMany({ where: { classroom_id: classroomId } });
  });

  const launchSession = async (userId: string) =>
    (
      await db.session.create({
        data: {
          id: randomUUID(),
          user_id: userId,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: classroomId,
          lti_course_link_id: linkId,
          lti_user_key: `${tag}|${userId}`,
        },
      })
    ).id;
  const grantUnder = (sessionId: string | null) => ({
    actor_user_id: learnerId,
    effective_user_id: learnerId,
    classroom_id: classroomId,
    role: 'STUDENT',
    web_session_id: sessionId,
    impersonation: null,
    confined_session_id: sessionId,
    issued_at: new Date().toISOString(),
  });
  const messageId = () => `m${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  /** Each agent's turn under `sessionId`: 'ok', or its refusal's code. */
  const agents = {
    async quiz(sessionId: string | null) {
      const attempt = await db.quizAttempt.create({
        data: {
          quiz_id: quizId,
          user_id: learnerId,
          agent_runtime: 'trigger_chat',
          contract_version: CONTRACT_VERSION,
          session_expires_at: new Date(Date.now() + 86_400_000),
          chat_grant: grantUnder(sessionId),
        },
      });
      return async () => {
        await db.quizAttemptEvent.updateMany({
          where: { attempt_id: attempt.id },
          data: { created_at: new Date(Date.now() - 10_000) },
        });
        const before = await db.quizAttemptEvent.count({ where: { attempt_id: attempt.id } });
        try {
          await quizChat.admitStudentMessage({
            attemptId: attempt.id,
            message: { id: messageId(), text: 'hi' },
            runId: 'run',
          });
          return 'ok';
        } catch (error) {
          expect(await db.quizAttemptEvent.count({ where: { attempt_id: attempt.id } })).toBe(
            before
          );
          return (error as { code?: string }).code;
        }
      };
    },
    async askMoji(sessionId: string | null) {
      const created = await askMoji.create({
        grant: {
          ...grantUnder(sessionId),
          view_as: 'STUDENT',
          role_ceiling: 'STUDENT',
          browser_timezone: null,
        } as Parameters<typeof askMoji.create>[0]['grant'],
      });
      if (!created.ok) throw new Error(created.code);
      return async () => {
        await db.$executeRaw`
          UPDATE ai_conversation_messages SET created_at = created_at - interval '10 seconds'
          WHERE conversation_id = ${created.conversationId}`;
        const answer = await askMoji.admitUserMessage({
          conversationId: created.conversationId,
          message: { id: messageId(), role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        });
        return answer.ok ? 'ok' : answer.code.toLowerCase();
      };
    },
  };

  describe.each(['quiz', 'askMoji'] as const)('%s', name => {
    it('goes on while the launch session stands, and stops once it was ended', async () => {
      const sessionId = await launchSession(learnerId);
      const turn = await agents[name](sessionId);
      expect(await turn()).toBe('ok');
      expect(await turn()).toBe('ok');
      await db.session.delete({ where: { id: sessionId } });
      expect(await turn()).toBe('session_ended');
    });

    it('stops while its course link is switched off', async () => {
      const turn = await agents[name](await launchSession(learnerId));
      await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: new Date() } });
      expect(await turn()).toBe('session_ended');
      await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: null } });
      expect(await turn()).toBe('ok');
    });

    it('refuses another person’s launch session, and asks nothing of a grant under none', async () => {
      expect(await (await agents[name](await launchSession(otherId)))()).toBe('session_ended');
      expect(await (await agents[name](null))()).toBe('ok');
    });
  });
});
