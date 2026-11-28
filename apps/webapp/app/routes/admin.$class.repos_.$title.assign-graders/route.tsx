import { Modal, Form, Select, Radio } from 'antd';
import { useState, useEffect } from 'react';
import { useNavigate, useLocation, useParams } from 'react-router';
import { nanoid } from 'nanoid';
import { auth } from '@trigger.dev/sdk';

import { useDisclosure, useGlobalFetcher } from '~/hooks';
import { AssignGradersError, ClassmojiService } from '@classmoji/services';
import { useCallout } from '@classmoji/ui-components';
import { assignGradersToAssignmentsHandler } from './utils';
import { auditActor } from '~/utils/auditActor.server';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug, title } = params;

  await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'view_grader_assignment',
  });

  const repository = await ClassmojiService.repository.findBySlugAndTitle(classSlug!, title!);
  return { repository };
};

const AssignGraders = ({ loaderData }: Route.ComponentProps) => {
  const { repository } = loaderData;
  const { class: classSlug, title } = useParams();

  const [selectedAssignmentId, setSelectedAssignmentId] = useState(null);
  const [templateAssignmentId, setTemplateAssignmentId] = useState(null);
  const [method, setMethod] = useState('RANDOM');
  const { show, visible } = useDisclosure();
  const navigate = useNavigate();
  const { fetcher } = useGlobalFetcher();
  const { pathname } = useLocation();
  const callout = useCallout();

  useEffect(() => {
    show();
  }, []);

  const reset = () => {
    setSelectedAssignmentId(null);
    setTemplateAssignmentId(null);
    setMethod('RANDOM');
  };

  useEffect(() => {
    setTemplateAssignmentId(null);
  }, [selectedAssignmentId]);

  const onSubmit = () => {
    if (!selectedAssignmentId) {
      callout.show({ variant: 'error', title: 'Please select an assignment' });
      return;
    }

    if (method === 'EXISTING' && !templateAssignmentId) {
      callout.show({ variant: 'error', title: 'Please select a template assignment' });
      return;
    }

    handleOk({ selectedAssignmentId, method, templateAssignmentId });

    reset();

    navigate(`/admin/${classSlug}/repos/${title}`);
  };

  const handleCancel = () => {
    navigate(-1);
  };

  const handleOk = (values: Record<string, unknown>) => {
    fetcher!.submit(JSON.stringify(values), {
      method: 'post',
      action: pathname,
      encType: 'application/json',
    });

    navigate(-1);
  };

  return (
    <Modal
      open={visible}
      onOk={onSubmit}
      onCancel={handleCancel}
      okText="Assign"
      title="Assign graders to assignment"
    >
      <Form layout="vertical">
        <Form.Item label="Assignment title">
          {/* Starting focus: antd 6's modal would otherwise focus its Close button. */}
          <Select
            autoFocus
            placeholder="Select assignment"
            options={repository!.assignments.map((assignment: { title: string; id: string }) => ({
              label: assignment.title,
              value: assignment.id,
            }))}
            value={selectedAssignmentId}
            onChange={setSelectedAssignmentId}
          />
        </Form.Item>
        <Form.Item label="How would you like to assign graders?">
          <Radio.Group value={method} onChange={e => setMethod(e.target.value)}>
            <Radio value="RANDOM">Randomly</Radio>
            <Radio value="EXISTING">From existing assignment</Radio>
          </Radio.Group>
        </Form.Item>
        {method === 'EXISTING' && (
          <Form.Item label="Select assignment from which grader assignment should be based on?">
            <Select
              placeholder="Select template assignment"
              options={repository!.assignments
                .map((assignment: { title: string; id: string }) => ({
                  label: assignment.title,
                  value: assignment.id,
                }))
                .filter((a: { value: string }) => a.value !== selectedAssignmentId)}
              value={templateAssignmentId}
              onChange={setTemplateAssignmentId}
            />
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const gate = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'assign_graders',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.repos_.$title.assign-graders'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();
  const sessionId = nanoid();

  const accessToken = await auth.createPublicToken({
    scopes: {
      read: {
        tags: [`session_${sessionId}`],
      },
    },
  });

  let numAssignmentsToAddGradersTo: number;
  try {
    ({ numAssignmentsToAddGradersTo } = await assignGradersToAssignmentsHandler(
      { ...data, classroomId: classroom.id },
      sessionId,
      await auditActor(request, gate, 'web:graders.assign_bulk')
    ));
  } catch (error: unknown) {
    // The service's caller-fixable failures (no graders flagged, missing
    // template) carry a usable message — surface it as a callout instead of
    // letting it reach the route error boundary. Anything else still throws.
    if (error instanceof AssignGradersError) {
      console.error('assignGraders failed:', error);
      return { error: error.message };
    }
    throw error;
  }

  const triggerSession = {
    accessToken,
    id: sessionId,
    numAssignmentsToAddGradersTo,
  };

  return { triggerSession };
};

export default AssignGraders;
