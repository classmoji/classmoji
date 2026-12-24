import { Button, Popconfirm } from 'antd';

import { useGlobalFetcher } from '~/hooks';
import { SettingSection } from '~/components';

/**
 * Shown only while the class's students need no git account: the one-way
 * switch to a class with student repositories. A class with an LMS course or
 * LMS learners can't switch (`studentGitBlock`), so it says why, and who can
 * unlink the course: the owner where LTI setup is open to them (`ltiOpen`),
 * else Classmoji support.
 */
const StudentGitSection = ({
  platform,
  block,
  ltiOpen,
}: {
  platform: 'Github' | 'Gitlab';
  block: 'lms_linked' | 'launch_only_students' | null;
  ltiOpen: boolean;
}) => {
  const { fetcher } = useGlobalFetcher();
  const submit = () =>
    fetcher!.submit(
      {},
      { action: '?/requireStudentGit', method: 'POST', encType: 'application/json' }
    );

  if (block) {
    return (
      <SettingSection
        title="Student accounts"
        description={`Students need no ${platform} account, so the class has no student repositories.`}
      >
        <p className="text-sm text-ink-3">
          {block === 'lms_linked'
            ? `This class is linked to an LMS course, whose students may have no ${platform} account. To give repository assignments, ${
                ltiOpen
                  ? 'unlink the course on the LTI tab first.'
                  : 'ask Classmoji support to unlink the course first.'
              }`
            : `Some students have only an LMS account, so they can’t connect ${platform}. To give repository assignments, remove them on the Students page first.`}
        </p>
      </SettingSection>
    );
  }

  return (
    <SettingSection
      title="Student accounts"
      description={`Students join with their email and need no ${platform} account, so the class has no student repositories.`}
    >
      <p className="text-sm text-ink-3 mb-4">
        To give repository assignments, students need a {platform} account. Each student is then
        asked to connect {platform} and accept the class invitation again, and can&rsquo;t open the
        class until they do. Submissions, grades and teams stay. This can&rsquo;t be undone.
      </p>
      <Popconfirm
        title={`Require a ${platform} account?`}
        description="Students lose access until they connect and accept. This can't be undone."
        okText="Require it"
        onConfirm={submit}
      >
        <Button>Require a {platform} account</Button>
      </Popconfirm>
    </SettingSection>
  );
};

export default StudentGitSection;
