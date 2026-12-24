import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { tasks } from '@trigger.dev/sdk';
import { data } from 'react-router';
import { namedAction } from '~/utils/namedAction.server';
import { getAuthSession } from '@classmoji/auth/server';

import { ClassmojiService } from '@classmoji/services';
import { checkAuth, waitForRunCompletion, assertClassroomAccess } from '~/utils/helpers';
import { mutationRefusal } from '~/utils/mutationRefusal.server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import { auditActor } from '~/utils/auditActor.server';

export const loader = checkAuth(
  async ({ request, params }: { request: Request; params: Record<string, string | undefined> }) => {
    const { operation } = params;
    const { searchParams } = new URL(request.url);
    const authData = await getAuthSession(request);

    switch (operation) {
      case 'get-org-subscription': {
        const orgLogin = searchParams.get('orgLogin');
        if (!orgLogin) {
          return data({ error: 'orgLogin is required' }, { status: 400 });
        }

        const { classroom } = await assertClassroomAccess({
          request,
          classroomSlug: orgLogin,
          allowedRoles: ['OWNER'],
          resourceType: 'CLASSROOM_SUBSCRIPTION',
          attemptedAction: 'read_subscription',
        });

        // The tier the Pro gates use (getProStateForClassroomId): an active PRO
        // from any accepted owner, else FREE. Drives the owner sidebar's Pro-only
        // nav items; teachers and assistants get a boolean from their layouts.
        return ClassmojiService.subscription.getClassroomSubscription(classroom.id);
      }
      case 'get-tc-installation-token': {
        // TODO: This method needs implementation in GitHubProvider
        return data({ error: 'Method not implemented' }, { status: 501 });
      }
      case 'get-user-by-id': {
        const userId = searchParams.get('userId');
        const orgLogin = searchParams.get('orgLogin');

        if (!userId) {
          return data({ error: 'userId is required' }, { status: 400 });
        }

        if (!orgLogin) {
          return data({ error: 'orgLogin is required' }, { status: 400 });
        }

        try {
          // Verify the requesting user is an OWNER in the classroom
          const classroom = await ClassmojiService.classroom.findBySlug(orgLogin);

          if (!classroom) {
            return data({ error: 'Classroom not found' }, { status: 404 });
          }

          // The OWNER row itself: a person may hold several roles here.

          const membership = await ClassmojiService.classroomMembership.findByClassroomAndUser(
            classroom.id,
            authData!.userId,
            ['OWNER']
          );

          if (!membership || membership.role !== 'OWNER') {
            return data({ error: 'Unauthorized - OWNER role required' }, { status: 403 });
          }

          // Fetch the user data
          const targetUser = await ClassmojiService.user.findById(userId);

          if (!targetUser) {
            return data({ error: 'User not found' }, { status: 404 });
          }

          // Return only safe fields (no sensitive data)
          return {
            id: targetUser.id,
            name: targetUser.name,
            login: targetUser.login,
          };
        } catch (error: unknown) {
          console.error('Error fetching user by ID:', error);
          return data({ error: 'Failed to fetch user' }, { status: 500 });
        }
      }
      default:
        return data({ error: 'Invalid operation' }, { status: 400 });
    }
  }
);

export const action = checkAuth(async ({ request }: { request: Request }) => {
  const body = await request.json();

  return namedAction(request, {
    async updateRegradeRequest() {
      // Authorization is derived from the RegradeRequest record itself, never
      // from ids in the request body. Load the request, resolve its classroom,
      // then require the teaching team — assistants resolve regrades from their
      // queue, so ASSISTANT is included alongside OWNER/TEACHER.
      const requestId = body?.request?.id;
      if (typeof requestId !== 'string' || !requestId) {
        return data({ error: 'request.id is required' }, { status: 400 });
      }

      const [regradeRequest] = await ClassmojiService.regradeRequest.findMany({
        id: requestId,
      });

      if (!regradeRequest) {
        return data({ error: 'Regrade request not found' }, { status: 404 });
      }

      // Authorize on the record's classroom_id. Loading the classroom and then
      // authorizing against its slug would re-resolve through a second lookup,
      // leaving nothing that ties the authorized classroom to the regrade
      // request being updated below.
      const { userId, classroom, membership } = await assertClassroomAccess({
        request,
        classroomId: regradeRequest.classroom_id,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'REGRADE_REQUEST',
        attemptedAction: 'update_regrade_request',
        metadata: {
          regrade_request_id: regradeRequest.id,
        },
      });

      const status = body?.status;
      if (status !== 'APPROVED' && status !== 'DENIED') {
        return data({ error: 'status must be APPROVED or DENIED' }, { status: 400 });
      }
      const reply = typeof body?.comment === 'string' ? body.comment.trim() : '';

      // The submission's resulting grade set, applied atomically with this
      // resolution (never through the ordinary add/remove endpoint, which
      // refuses outright while this request is open). Omitted leaves the
      // grade untouched — a Deny with nothing staged.
      let finalGrades: string[] | undefined;
      if (body?.finalGrades !== undefined) {
        if (
          !Array.isArray(body.finalGrades) ||
          body.finalGrades.some((g: unknown) => typeof g !== 'string' || g.length === 0)
        ) {
          return data({ error: 'finalGrades must be a list of grade emojis' }, { status: 400 });
        }
        finalGrades = body.finalGrades;
      }

      // A quiz request resolves only on the Regrade/Resubmit Requests page
      // (its `resolve-quiz` action) or through the MCP `regrade_resolve`
      // tool, both of which write the adjustment with the status. This
      // endpoint resolves repo requests only.
      if (regradeRequest.quiz_attempt_id) {
        return data(
          {
            action: 'UPDATE_REGRADE_REQUEST',
            error: 'Resolve quiz regrade requests from the Regrade/Resubmit Requests page',
            code: 'not_repo_request',
          },
          { status: 400 }
        );
      }

      // Read-only classroom (LOCKED / UNPUBLISHED, non-owner): the refusal
      // comes back as data for the queue to show in place.
      await recordMutationRefusal(
        request,
        { userId, classroom, role: membership?.role },
        'web:api.$operation'
      );
      const blocked = mutationRefusal(classroom, membership?.role, {
        action: 'UPDATE_REGRADE_REQUEST',
      });
      if (blocked) return blocked;

      try {
        // Re-derive the task payload from the DB record so the status update and
        // the resolution email use trusted values, not client-supplied ones.
        const run = await tasks.trigger('update_regrade_request', {
          request: {
            id: regradeRequest.id,
            student: {
              email: regradeRequest.student?.email,
            },
            git_repo_assignment: {
              assignment: {
                title: regradeRequest.git_repo_assignment?.assignment?.title,
              },
            },
          },
          data: {
            status,
            // The reply the student reads, when one is given.
            ...(reply ? { grader_comment: reply } : {}),
            ...(finalGrades ? { final_grades: finalGrades } : {}),
          },
          // Who resolved it: the session user the gate above admitted, and
          // the surface, for the audit row.
          resolved_by_id: userId,
          tool: 'web:api.updateRegradeRequest',
          impersonated_by: await requestImpersonator(request),
        });

        await waitForRunCompletion(run.id);

        return {
          action: 'UPDATE_REGRADE_REQUEST',
          success: 'Regrade/resubmit request updated',
        };
      } catch (error: unknown) {
        console.error('updateRegradeRequest failed:', error);
        return {
          action: 'UPDATE_REGRADE_REQUEST',
          error: 'Failed to update regrade/resubmit request. Please try again.',
        };
      }
    },
    async cancelTokenTransaction() {
      // Re-derive every authorization-relevant and financial field from the DB.
      // Body fields other than transaction.id are NOT trusted (prior bug: a
      // caller could inflate refund amount by setting body.transaction.amount).
      const transactionId = body?.transaction?.id;
      if (typeof transactionId !== 'string' || !transactionId) {
        return data({ error: 'transaction.id is required' }, { status: 400 });
      }

      const [storedTransaction] = await ClassmojiService.token.findTransactions({
        id: transactionId,
      });

      if (!storedTransaction) {
        return data({ error: 'Transaction not found' }, { status: 404 });
      }

      // Check authorization: OWNER can cancel any, STUDENT can cancel their own.
      // Bound to the transaction's own classroom_id — a slug read back off the
      // classroom record would be re-resolved by the auth layer, so the refund
      // below could be issued against a row in a classroom the caller was never
      // authorized for.
      const gate = await assertClassroomAccess({
        request,
        classroomId: storedTransaction.classroom_id,
        allowedRoles: ['OWNER'], // OWNER can cancel any transaction
        resourceType: 'TOKEN_TRANSACTION',
        attemptedAction: 'cancel_transaction',
        metadata: {
          transaction_id: storedTransaction.id,
        },
        resourceOwnerId: storedTransaction.student_id,
        selfAccessRoles: ['STUDENT'], // Students can cancel their own
      });
      const { isResourceOwner } = gate;

      // Only a purchase that is still standing can be cancelled, and only
      // once: the service flips it and writes the refund in one transaction,
      // so a repeated request refunds nothing.
      if (storedTransaction.type !== 'PURCHASE' || storedTransaction.is_cancelled) {
        return data({ error: 'This transaction cannot be cancelled.' }, { status: 400 });
      }
      // The service records the cancel (TOKEN_TRANSACTION, UPDATE) for the
      // person the gate admitted, once the refund has committed. Built before
      // any token moves.
      const actor = await auditActor(request, gate, 'web:tokens.cancel');
      try {
        await ClassmojiService.token.cancelPurchase(storedTransaction.id, { actor });
      } catch (error: unknown) {
        console.error('cancelTokenTransaction failed:', error);
        return data({ error: 'This transaction cannot be cancelled.' }, { status: 400 });
      }

      return {
        action: 'CANCEL_TOKEN_TRANSACTION',
        success: isResourceOwner ? 'Your transaction has been cancelled' : 'Transaction cancelled',
      };
    },
  });
});
