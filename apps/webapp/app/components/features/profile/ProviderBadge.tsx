import { Pill, type PillHue } from '@classmoji/ui-components';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { GithubFilled } from '@ant-design/icons';

type ProviderKey = 'GITHUB' | 'GITLAB';

const PROVIDERS: Record<ProviderKey, { label: string; icon: React.ReactNode; hue: PillHue }> = {
  GITHUB: {
    label: 'Github',
    icon: <GithubFilled style={{ fontSize: 12 }} />,
    hue: 'neutral',
  },
  GITLAB: {
    label: 'Gitlab',
    icon: <GitlabLogo size={12} />,
    hue: 'amber',
  },
};

/**
 * Small pill showing which git provider the signed-in user authenticated with.
 * `provider` is a GitProvider value derived from
 * the user's connected git accounts (see useGitProvider); unknown/null falls
 * back to GitHub.
 */
export function ProviderBadge({ provider }: { provider?: string | null }) {
  const key: ProviderKey = provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
  const m = PROVIDERS[key];
  return (
    <Pill hue={m.hue} className="shrink-0">
      {m.icon}
      {m.label}
    </Pill>
  );
}

export default ProviderBadge;
