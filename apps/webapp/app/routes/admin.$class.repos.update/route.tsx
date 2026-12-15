import { Modal, Form, Input, Alert } from 'antd';
import { isRepoSetUp, repoNamespace, resolveTemplateRef } from '@classmoji/utils';
import { useNavigate, useParams } from 'react-router';
import { useEffect, useState, useRef } from 'react';
import { auth, tasks } from '@trigger.dev/sdk';
import { nanoid } from 'nanoid';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { addClassroomAuditLog } from '~/utils/helpers';
import { useDisclosure, useGlobalFetcher } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import { parseUpdateRequest } from './updateRequest.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'view_module_update',
  });

  const url = new URL(request.url);
  const repositoryId = url.searchParams.get('id');
  const repository = await ClassmojiService.repository.findByIdInClassroom(
    repositoryId,
    classroom.id
  );
  if (!repository) throw new Response('Repository not found', { status: 404 });
  return { repository };
};

const UpdateRepositories = ({ loaderData }: Route.ComponentProps) => {
  const { show, visible, close } = useDisclosure();
  const { repository } = loaderData;
  const navigate = useNavigate();
  const [form] = Form.useForm();
  const { terms } = useGitWeb();
  const { fetcher } = useGlobalFetcher();
  const { class: classSlug } = useParams();

  useEffect(() => {
    show();
  }, []);

  // Leave only once the update has round-tripped: closing on the same tick as
  // submit() unmounted this route and cancelled the request. The fetcher can
  // still read idle right after submit(), so wait for idle→busy→idle.
  const [submitting, setSubmitting] = useState(false);
  const sawBusyRef = useRef(false);
  useEffect(() => {
    if (!submitting) return;
    if (fetcher!.state !== 'idle') {
      sawBusyRef.current = true;
      return;
    }
    if (!sawBusyRef.current) return;
    sawBusyRef.current = false;
    setSubmitting(false);
    close();
    navigate(-1);
  }, [submitting, fetcher!.state, close, navigate]);

  const onSubmit = () => {
    form
      .validateFields()
      .then(() => {
        const values = form.getFieldsValue();
        setSubmitting(true);
        fetcher!.submit(JSON.stringify({ values, repository: { id: repository.id } }), {
          method: 'post',
          action: `/admin/${classSlug}/repos/update`,
          encType: 'application/json',
        });
      })
      .catch(errorInfo => {
        console.error('Validation Failed:', errorInfo);
      });
  };

  return (
    <Modal
      open={visible}
      onCancel={() => {
        close();
        navigate(-1);
      }}
      onOk={onSubmit}
      okText="Update"
    >
      <Form layout="vertical" form={form}>
        <h2 className="font-bold text-lg">Update {terms.repos}</h2>
        <Alert
          description={`Make sure to push your changes to the template ${terms.repo} before running this.`}
          type="warning"
          className="my-4"
        />
        <Form.Item
          label={`${terms.PR} title`}
          name="title"
          required
          rules={[{ required: true, message: 'Title is required' }]}
        >
          {/* Starting focus: antd 6's modal would otherwise focus its Close button. */}
          <Input autoFocus />
        </Form.Item>
        <Form.Item label={`${terms.PR} description`} name="description">
          <Input.TextArea rows={6} />
        </Form.Item>
      </Form>
    </Modal>
  );
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const { classroom, membership, userId } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'update_repository',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.repos.update'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const parsed = await parseUpdateRequest(request);
  if (!parsed) return { error: 'Invalid request.' };
  const { values } = parsed;

  // The body names the repository by id only; it is loaded from this classroom,
  // and the template the student repos are updated from is the stored one. A
  // bare template name is a repository in the classroom's own organization.
  const repository = await ClassmojiService.repository.findByIdInClassroom(
    parsed.repositoryId,
    classroom.id
  );
  if (!repository) return { error: 'Repository not found.' };
  const templateRef = resolveTemplateRef(repository.template, classroom.git_organization?.login);
  if (!templateRef) {
    return {
      error: 'This repository has no template repository to update from.',
    };
  }

  const sessionId = nanoid();
  const accessToken = await auth.createPublicToken({
    scopes: {
      read: {
        tags: [`session_${sessionId}`],
      },
    },
  });

  // Use git_organization.login for GitHub API calls, not the classroom slug
  const gitOrgLogin = classroom.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Response('Github organization not configured', { status: 400 });
  }

  // Every repo. One whose set-up has not finished says so, and the update
  // skips it unless its set-up branches are all there (`setupFinished`).
  const repositories = await ClassmojiService.gitRepo.findByRepository(classSlug!, repository.id);
  const { owner: templateOwner, repo: templateRepo } = templateRef;

  const payloads = repositories.map(repo => {
    return {
      payload: {
        gitOrganization: classroom.git_organization,
        repoName: repo.name,
        setupFinished: isRepoSetUp(repo),
        branchName: values.branchName,
        prTitle: values.title,
        prDescription: values.description,
        templateOwner,
        templateRepo,
        // Gitlab: student projects live in the class subgroup's `projects`.
        repoOwner: classroom.git_namespace ? repoNamespace(classroom) : null,
      },
      options: { tags: [`session_${sessionId}`] },
    };
  });

  await tasks.batchTrigger('update_git_repo', payloads);
  // One row per request, once the runs are queued: how many student repos get
  // the template's changes (the branch, title and description are not kept).
  if (payloads.length > 0) {
    await addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action: 'UPDATE',
      resourceType: 'REPOSITORIES',
      resourceId: repository.id,
      metadata: { tool: 'web:repos.update_student_repos', repos_to_update: payloads.length },
    });
  }

  return {
    triggerSession: {
      accessToken,
      id: sessionId,
      numReposToUpdate: payloads.length,
    },
  };
};

export default UpdateRepositories;
