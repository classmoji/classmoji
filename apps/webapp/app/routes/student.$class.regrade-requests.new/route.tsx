import { Modal, Alert, Input, Form, Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';

import { tasks } from '@trigger.dev/sdk';

import type { Route } from './+types/route';
import { useDisclosure, useGlobalFetcher } from '~/hooks';
import { signedOutAnswer, unlessSignedOut } from '~/utils/sessionEnded';
import { ClassmojiService } from '@classmoji/services';
import {
  requireStudentAccess,
  waitForRunCompletion,
  assertClassroomMutationAllowed,
} from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { userId } = await requireStudentAccess(request, params.class!, {
    resourceType: 'REGRADE_REQUEST',
    action: 'view_new_regrade_form',
  });

  // Individual AND team submissions, as the form's dropdown lists them: the
  // submission id it posts back and the assignment title it shows.
  const studentAssignments = await ClassmojiService.helper.findRegradeOptionsForStudent(
    userId,
    params.class!
  );
  return { studentAssignments };
};

const NewRegradeRequest = ({ loaderData }: Route.ComponentProps) => {
  const { studentAssignments } = loaderData;
  const { show, close, visible } = useDisclosure();
  const [assignment, setAssignment] = useState(null);
  const [comment, setComment] = useState('');
  const [form] = Form.useForm();
  const { fetcher } = useGlobalFetcher();
  const answer = fetcher?.data as { success?: string; error?: string } | null | undefined;
  // While the request sent waits for its answer: the answer before it.
  const sent = useRef<{ before: unknown; text: string; reopened?: boolean } | null>(null);
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const { state, key } = useLocation();
  const formAction = `/student/${classSlug}/regrade-requests/new`;
  // A request waits for its answer: the form may be open again, but sends no other.
  const sending = fetcher?.state !== 'idle' && fetcher?.formAction === formAction;

  // On arrival, and on coming back to this address while a request is sent.
  useEffect(() => {
    if (sending && sent.current) sent.current.reopened = true;
    else sent.current = null;
    show();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (state?.assignment) {
      setAssignment(state.assignment.id);
    }
  }, [state]);

  // The form closes as the request is sent, over the list it opened from, and
  // the global fetcher reports the answer. A refused one opens it again, with
  // what was typed; one that went through clears it.
  useEffect(() => {
    if (!sent.current || answer === sent.current.before) return;
    if (answer?.success) {
      const { reopened, text } = sent.current;
      sent.current = null;
      // What was sent is cleared; anything typed since stays.
      if (comment === text) {
        setComment('');
        form.resetFields(['comment']);
      }
      if (!reopened) navigate(`/student/${classSlug}/regrade-requests`);
    } else if (answer?.error) {
      sent.current = null;
      show();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer]);

  const handleSubmit = () => {
    sent.current = { before: answer, text: comment };
    fetcher!.submit(
      {
        student_comment: comment,
        git_repo_assignment_id: assignment,
      },
      {
        method: 'POST',
        action: formAction,
        encType: 'application/json',
      }
    );
    close();
  };

  return (
    <Modal
      open={visible}
      onCancel={() => {
        close();
        navigate(-1);
      }}
      onOk={handleSubmit}
      okText="Request regrade/resubmit"
      title="Request regrade/resubmit"
      okButtonProps={{
        disabled: !comment || !assignment || sending,
      }}
    >
      <Alert title="Explain your regrade/resubmit request below." type="info" showIcon banner />

      <p className="my-4 text-sm text-ink-3">
        If you want a regrade or to resubmit your assignment, you can use this form to contact the
        TA responsible. Make sure to review your course regrade/resubmit policy before submitting.
      </p>

      <Form form={form} layout="vertical">
        <Form.Item label="Assignment" name="assignment" required>
          {/* Starting focus: antd 6's modal would otherwise focus its Close button. */}
          <Select
            autoFocus
            onChange={setAssignment}
            value={assignment}
            defaultValue={assignment}
            options={studentAssignments.map(repoAssignment => ({
              label: repoAssignment.assignment.title,
              value: repoAssignment.id,
            }))}
          />
        </Form.Item>

        <Form.Item label="Comment" name="comment" required>
          <Input.TextArea rows={8} value={comment} onChange={e => setComment(e.target.value)} />
        </Form.Item>
      </Form>
    </Modal>
  );
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const gate = await unlessSignedOut(
    requireStudentAccess(request, params.class!, {
      resourceType: 'REGRADE_REQUEST',
      action: 'submit_regrade_request',
    })
  );
  // Answered as data, so the form keeps the comment.
  if (!gate) return signedOutAnswer();
  const { userId, classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:student.regrade-requests.new'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();
  const repositoryAssignment = await ClassmojiService.gitRepoAssignment.findForRegradeRequest(
    data.git_repo_assignment_id
  );

  // Verify assignment belongs to this classroom AND this user (IDOR protection)
  if (
    !repositoryAssignment ||
    repositoryAssignment.git_repo.classroom_id !== classroom.id ||
    repositoryAssignment.git_repo.student_id !== userId
  ) {
    // Recorded when the submission exists: another classroom's, or another
    // student's (the same answer either way, and for a missing one). A
    // submission of the caller's own team is refused the same way (a team
    // repository has no single student) and records nothing: it is theirs.
    if (repositoryAssignment) {
      const otherClassroom = repositoryAssignment.git_repo.classroom_id !== classroom.id;
      const ownTeam =
        !otherClassroom &&
        // A failed read never changes the refusal; it only leaves the row out.
        (await ClassmojiService.teamMembership
          .isTeamMember(repositoryAssignment.git_repo.team_id, userId)
          .catch(() => true));
      if (!ownTeam) {
        await recordRefusal(
          request,
          { userId, classroom, role: membership?.role },
          {
            tool: 'web:student.regrade-requests.new',
            reason: otherClassroom ? 'other_classroom' : 'not_owner',
          }
        );
      }
    }
    throw new Response('Assignment not found or not yours', { status: 403 });
  }

  // The run records the request (REGRADE_REQUEST, CREATE) for the student
  // the gate admitted, once it is saved.
  const actor = await auditActor(request, gate, 'web:regrade_requests.create');

  try {
    // Payload key must match the task's contract (`gitRepoAssignment` —
    // packages/tasks/src/workflows/regrades.ts); the old `repositoryAssignment`
    // key was missed in the repository→gitRepo rename and made every run fail.
    const run = await tasks.trigger('request_regrade', {
      classroom_id: classroom.id,
      // What the task reads: ids, titles, repo name and the graders' emails.
      gitRepoAssignment:
        ClassmojiService.gitRepoAssignment.regradeTaskSubmission(repositoryAssignment),
      student_id: userId, // Use authenticated userId, NOT data.student_id
      student_comment: data.student_comment,
      previous_grade: repositoryAssignment.grades.map(grade => grade.emoji),
      auditActor: actor,
    });

    await waitForRunCompletion(run.id);

    return {
      action: 'REQUEST_REGRADE',
      success: 'Regrade/resubmit request submitted',
    };
  } catch (error: unknown) {
    console.error('request_regrade failed:', error);
    return {
      action: 'REQUEST_REGRADE',
      error: 'Failed to submit regrade/resubmit request. Please try again.',
    };
  }
};

export default NewRegradeRequest;
