import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Alert, App, Button, Card, Form, Input } from 'antd';

import { useGlobalFetcher } from '~/hooks';
import { ActionTypes } from '~/constants';
import { browserTimeZone } from '~/utils/browserTimeZone';
import ActiveClassLimitModal from '~/components/features/plan/ActiveClassLimitModal';
import type { ActiveClassLimitData } from '~/components/features/plan/ActiveClassLimitModal';
import { slugify } from './utils';

/**
 * Create a classroom with no git host: a name, and the classroom is made with
 * modules, pages, slides, hand-ins, quizzes, forms, the calendar and the
 * gradebook, and no repositories (`classroomCreate.createNative`).
 */
const NativeClassroomForm = ({ providerSwitch }: { providerSwitch: React.ReactNode }) => {
  const navigate = useNavigate();
  const { fetcher, notify } = useGlobalFetcher();
  const { message } = App.useApp();
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);

  const data = fetcher!.data as
    | { classroomSlug?: string; error?: string; activation_warning?: string | null }
    | undefined;
  const submitting = fetcher!.state !== 'idle';
  const slug = slugify(name);

  useEffect(() => {
    if (!data?.classroomSlug) return;
    if (data.activation_warning) message.warning(data.activation_warning, 10);
    navigate(`/admin/${data.classroomSlug}/dashboard`);
  }, [data, navigate, message]);

  // The last create request, so "Archive X and continue" can send it again.
  const lastSubmission = useRef<Record<string, unknown> | null>(null);
  const send = (submission: Record<string, unknown>) => {
    lastSubmission.current = submission;
    notify(ActionTypes.CREATE_CLASSROOM, 'Creating classroom...');
    fetcher!.submit(submission as unknown as Parameters<NonNullable<typeof fetcher>['submit']>[0], {
      method: 'post',
      action: '/create-classroom',
      encType: 'application/json',
    });
  };
  const submit = () => send({ intent: 'create-native', name, timezone: browserTimeZone() });
  const archiveAndContinue = (classroomId: string) => {
    if (lastSubmission.current)
      send({ ...lastSubmission.current, archiveClassroomId: classroomId });
  };

  return (
    <div className="max-w-2xl mx-auto">
      <ActiveClassLimitModal
        data={data as ActiveClassLimitData | undefined}
        onArchiveAndContinue={archiveAndContinue}
      />
      <h1 className="text-xl font-semibold mb-6 text-ink-1">Create New Classroom</h1>
      {providerSwitch}

      <Card>
        <p className="text-sm text-ink-3 mb-5">
          A classroom without Github or Gitlab: modules, pages, slides, hand-ins, quizzes, forms,
          the calendar and the gradebook. Students join with their email, no git account needed.
          Repository assignments are not available.
        </p>
        <Form layout="vertical" component="div">
          <Form.Item
            label="Classroom name"
            htmlFor="native-class-name"
            required
            validateStatus={nameTouched && !slug ? 'error' : undefined}
            help={
              nameTouched && !slug
                ? 'Enter a classroom name with at least one letter or number'
                : undefined
            }
          >
            <Input
              id="native-class-name"
              placeholder="Biology 101, Fall 2026"
              value={name}
              onChange={e => setName(e.target.value)}
              onBlur={() => setNameTouched(true)}
              onPressEnter={() => slug && !submitting && submit()}
            />
          </Form.Item>

          {data?.error && (
            <Alert type="error" showIcon title={data.error} style={{ marginBottom: 16 }} />
          )}

          <div className="flex justify-end gap-3">
            <Button onClick={() => navigate('/select-organization')}>Cancel</Button>
            <Button type="primary" onClick={submit} loading={submitting} disabled={!slug}>
              Create classroom
            </Button>
          </div>
        </Form>
      </Card>
    </div>
  );
};

export default NativeClassroomForm;
