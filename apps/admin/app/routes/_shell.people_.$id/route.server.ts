import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import {
  SupportChangeError,
  issueSupportChange,
  supportChangeRefusal,
  type SupportChangeRefusal,
} from '@classmoji/services/address-code';
import { userHoldsStaffPowers } from '@classmoji/services/staff-powers';
import {
  LtiPairingRefusal,
  pairingsForAdmin,
  undoPairingEverywhere,
} from '@classmoji/services/lti-pairing';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { prisma, requirePlatformAdmin } from '~/utils/db.server';
import { auditView, platformAudit } from '~/utils/audit.server';
import { CHANGE_ADDRESS_REFUSALS } from '~/utils/changeAddress';
import { auditTool, personHistoryText } from '~/utils/auditRows';
import { adminReason, describeAdminAction } from '~/utils/metrics.server';
import { distinctClassrooms, emailDomain, highestRole } from '~/utils/people';
import { safeReturn } from '~/utils/url';

/** A person's page: one screen instead of impersonating to find things out. */
const HISTORY = 25;

export async function loadPerson({ request, params }: LoaderFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const id = params.id as string;
  const now = new Date();

  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      emailVerified: true,
      image: true,
      created_at: true,
      first_sign_in_at: true,
      last_seen_at: true,
      banned: true,
      lti_created_at: true,
      accounts: {
        select: {
          provider_id: true,
          username: true,
          email: true,
          gitlab_instance_id: true,
          created_at: true,
          access_token: true,
        },
      },
      classroom_memberships: {
        orderBy: { created_at: 'desc' },
        select: {
          role: true,
          has_accepted_invite: true,
          created_at: true,
          classroom_id: true,
          classroom: {
            select: {
              id: true,
              slug: true,
              name: true,
              status: true,
              is_archived: true,
              is_example: true,
            },
          },
        },
      },
      subscriptions: {
        orderBy: { created_at: 'desc' },
        take: 1,
        select: { tier: true, ends_at: true },
      },
    },
  });
  if (!user) throw new Response('Person not found', { status: 404 });

  // A staff read of someone's data is audited (deduplicated per 10 minutes).
  await auditView({
    actorId: admin.id,
    action: 'user.view',
    targetType: 'user',
    targetId: user.id,
    data: { targetName: user.name ?? user.email ?? user.id },
  });

  const [sessions, invites, posts, votes, askMoji, activityDays, auditRows, adminRows] =
    await Promise.all([
      prisma.session.findMany({
        where: { user_id: user.id, expires_at: { gt: now } },
        select: { impersonatedBy: true },
      }),
      user.email
        ? prisma.classroomInvite.findMany({
            where: { school_email: equalsIgnoringCase(user.email) },
            select: { created_at: true, classroom: { select: { slug: true, name: true } } },
          })
        : Promise.resolve([]),
      prisma.feedbackPost.count({ where: { author_id: user.id } }),
      prisma.feedbackVote.count({ where: { user_id: user.id } }),
      prisma.aIConversation.count({ where: { user_id: user.id, type: 'SYLLABUS_BOT' } }),
      prisma.userActivityDay.count({
        where: { user_id: user.id, day: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
      }),
      prisma.auditLog.findMany({
        where: { user_id: user.id, action: { in: ['CREATE', 'UPDATE', 'DELETE'] } },
        orderBy: { timestamp: 'desc' },
        take: HISTORY,
        select: {
          action: true,
          resource_type: true,
          timestamp: true,
          data: true,
          classroom: { select: { name: true, slug: true } },
        },
      }),
      prisma.platformAuditLog.findMany({
        where: { target_id: user.id, action: { not: 'user.view' } },
        orderBy: { created_at: 'desc' },
        take: HISTORY,
        select: {
          action: true,
          data: true,
          created_at: true,
          actor: { select: { id: true, name: true } },
        },
      }),
    ]);

  const real = user.classroom_memberships.filter(m => !m.classroom.is_example);
  // One row per classroom, its roles together.
  const byClass = new Map<
    string,
    {
      slug: string;
      name: string;
      status: string;
      archived: boolean;
      roles: string[];
      accepted: boolean;
      since: string;
    }
  >();
  for (const m of real) {
    const row = byClass.get(m.classroom_id) ?? {
      slug: m.classroom.slug,
      name: m.classroom.name,
      status: m.classroom.status,
      archived: m.classroom.is_archived,
      roles: [],
      accepted: true,
      since: m.created_at.toISOString(),
    };
    row.roles.push(m.role);
    row.accepted = row.accepted && m.has_accepted_invite;
    if (m.created_at.toISOString() < row.since) row.since = m.created_at.toISOString();
    byClass.set(m.classroom_id, row);
  }

  const history = [
    ...auditRows.map(r => ({
      at: r.timestamp.toISOString(),
      kind: 'classroom' as const,
      text: personHistoryText(r),
      classroom: r.classroom ? { name: r.classroom.name, slug: r.classroom.slug } : null,
      tool: auditTool(r.data),
    })),
    ...adminRows.map(r => {
      const reason = adminReason(r.action, r.data);
      return {
        at: r.created_at.toISOString(),
        kind: 'admin' as const,
        text: `${r.actor?.name ?? 'An admin'} ${describeAdminAction(r.action, r.data)}${reason ? ` (reason: “${reason}”)` : ''}`,
        classroom: null,
        tool: null,
      };
    }),
    ...(user.first_sign_in_at
      ? [
          {
            at: user.first_sign_in_at.toISOString(),
            kind: 'signin' as const,
            text: 'First sign-in',
            classroom: null,
            tool: null,
          },
        ]
      : []),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, HISTORY);

  // Change address (a lost inbox) is refused for a launch-only account and for
  // anyone with staff powers anywhere: the screen says so instead of offering it.
  const changeAddressBlock: SupportChangeRefusal | null = user.lti_created_at
    ? 'launch_only'
    : (await userHoldsStaffPowers(user.id))
      ? 'staff_powers'
      : null;

  // Their Classmoji-accounts LMS links: the classroom and the platform's
  // name, never the LMS user key or anything the LMS sent. A launch-only
  // account's are never undone (it has no other way in).
  const lmsLinks = user.lti_created_at
    ? { pairings: [], linkedAccounts: 0 }
    : await pairingsForAdmin(user.id);

  const sub = user.subscriptions[0];
  const isPro = sub?.tier === 'PRO' && (!sub.ends_at || sub.ends_at > now);
  const url = new URL(request.url);

  return {
    back: safeReturn(url.searchParams.get('from'), '/people'),
    person: {
      id: user.id,
      name: user.name ?? user.accounts.find(a => a.username)?.username ?? user.email ?? user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      domain: emailDomain(user.email),
      image: user.image,
      banned: user.banned,
      createdAt: user.created_at.toISOString(),
      firstSignInAt: user.first_sign_in_at?.toISOString() ?? null,
      lastSeenAt: user.last_seen_at?.toISOString() ?? null,
      role: highestRole(real),
      classes: distinctClassrooms(real),
      plan: isPro ? 'Pro' : 'Free',
    },
    accounts: user.accounts.map(a => ({
      provider: a.provider_id,
      username: a.username,
      email: a.email,
      host: a.gitlab_instance_id || null,
      // Whether it can sign in (a token or a password), never the secret itself.
      connected: Boolean(a.access_token) || a.provider_id === 'credential',
      since: a.created_at.toISOString(),
    })),
    classrooms: [...byClass.values()],
    sessions: {
      own: sessions.filter(s => !s.impersonatedBy).length,
      impersonated: sessions.filter(s => s.impersonatedBy).length,
    },
    invites: invites.map(i => ({
      classroom: i.classroom,
      createdAt: i.created_at.toISOString(),
    })),
    feedback: { posts, votes },
    askMojiConversations: askMoji,
    activeDays30: activityDays,
    history,
    changeAddressBlock,
    lmsLinks: {
      pairings: lmsLinks.pairings.map(p => ({
        classroomSlug: p.classroomSlug,
        classroomName: p.classroomName,
        platformName: p.platformName,
        since: p.since.toISOString(),
      })),
      linkedAccounts: lmsLinks.linkedAccounts,
    },
  };
}

const UNDO_LTI_REFUSALS: Record<string, string> = {
  launch_only: 'An account an LMS launch made keeps its LMS link: it has no other way in.',
  not_paired: 'This person has no LMS links to undo.',
};

/**
 * "Undo all LMS links": a platform admin ends the person's Classmoji-accounts
 * pairings in every classroom and deletes their linked LMS identities. The
 * platform row (`lti.pairing.undo`, ids and counts) is saved in the same
 * transaction as the change: no row, no undo.
 */
async function undoLtiLinks(adminId: string, userId: string) {
  try {
    const result = await undoPairingEverywhere({ userId, adminId });
    return { ok: true as const, undone: result.classrooms };
  } catch (error) {
    if (error instanceof LtiPairingRefusal) {
      return { error: UNDO_LTI_REFUSALS[error.code] ?? error.message };
    }
    console.error('[admin] undoing LMS links failed:', error);
    return { error: 'Could not undo the LMS links. Try again.' };
  }
}

/**
 * Change address (a lost inbox): a platform admin sends the support
 * confirmation link to a new address the person asked support for. Refused
 * for a launch-only account, a platform admin or anyone with staff powers
 * anywhere, and an address another account holds. The platform row comes
 * first (the admin and the person's id, nothing typed); when it cannot be
 * written, no link is sent. A new link replaces the person's pending one.
 * The address changes only when the person confirms from the new inbox.
 */
export async function personAction({ request, params }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const userId = params.id as string;
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  if (intent === 'undo-lti-links') return undoLtiLinks(admin.id, userId);
  if (intent !== 'change-address') return { error: 'Unknown action.' };
  const newAddress = String(form.get('newAddress') ?? '').trim();

  const refusal = await supportChangeRefusal({ userId, newAddress });
  if (refusal) return { error: CHANGE_ADDRESS_REFUSALS[refusal] };

  await platformAudit({
    actorId: admin.id,
    action: 'address.support_change.issue',
    targetType: 'user',
    targetId: userId,
    data: {},
  });
  try {
    const sent = await issueSupportChange({ userId, newAddress });
    return {
      ok: true as const,
      sentTo: sent.newAddress,
      expiresAt: sent.expiresAt.toISOString(),
    };
  } catch (error) {
    if (error instanceof SupportChangeError) return { error: CHANGE_ADDRESS_REFUSALS[error.code] };
    console.error('[admin] change address failed:', error);
    return { error: 'Could not send the link. Try again.' };
  }
}
