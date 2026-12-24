/**
 * Where the App's webhooks deliver: the `github` hosted webhook endpoint on
 * Trigger.dev (GITHUB_WEBHOOK_URL: its URL in this environment, from the
 * environment's Webhooks page). Each Trigger.dev environment, a developer's
 * dev environment included, has its own URL, which Github reaches directly.
 * Unset, the App is created with webhooks off and receives no events until
 * its webhook URL is set in its settings on Github.
 */
export function githubWebhookUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (env.GITHUB_WEBHOOK_URL || '').trim();
  return url || null;
}

export function buildManifest(baseUrl: string, name: string) {
  const webhookUrl = githubWebhookUrl();
  return {
    name: name.toLowerCase(),
    url: baseUrl,
    // Github requires a URL here even for an inactive hook.
    hook_attributes: webhookUrl
      ? { url: webhookUrl, active: true }
      : { url: `${baseUrl}/`, active: false },
    // `push` feeds the content-asset map: a push to a classroom's content repo
    // syncs its path → SHA map. Only NEW installs get this from the manifest;
    // the live App is already subscribed. Github refuses events on an App
    // whose hook is off.
    default_events: webhookUrl ? ['issues', 'organization', 'push'] : [],
    redirect_url: `${baseUrl}/setup/callback`,
    callback_urls: [`${baseUrl}/api/auth/callback/github`],
    setup_url: `${baseUrl}/login/callback`,
    setup_on_update: true,
    description: 'GitHub App for Classmoji classroom management',
    public: true,
    default_permissions: {
      actions: 'write',
      administration: 'write',
      contents: 'write',
      emails: 'read',
      issues: 'write',
      members: 'write',
      metadata: 'read',
      organization_administration: 'write',
      organization_hooks: 'write',
      organization_projects: 'write',
      pages: 'write',
      pull_requests: 'write',
      repository_hooks: 'write',
      workflows: 'write',
    },
  };
}
