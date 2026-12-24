import { Button, Popconfirm } from 'antd';

import { useGlobalFetcher } from '~/hooks';
import { SettingSection } from '~/components';

/**
 * Shown only while the class's students need no git account: the one-way
 * switch to a class with student repositories. A class linked to an LMS
 * course can't switch (`requireGitForStudents` refuses it), so it says why.
 */
const StudentGitSection = ({
  platform,
  lmsLinked,
}: {
  platform: 'Github' | 'Gitlab';
  lmsLinked: boolean;
}) => {
  const { fetcher } = useGlobalFetcher();
  const submit = () =>
    fetcher!.submit(
      {},
      { action: '?/requireStudentGit', method: 'POST', encType: 'application/json' }
    );

  if (lmsLinked) {
    return (
      <SettingSection
        title="Student accounts"
        description={`Students need no ${platform} account, so the class has no student repositories.`}
      >
        <p className="text-sm text-ink-3">
          This class is linked to an LMS course, whose students may have no {platform} account. To
          give repository assignments, unlink the course on LMS settings first.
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
