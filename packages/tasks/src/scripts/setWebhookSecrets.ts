/**
 * Put each hosted webhook endpoint's signing secret on Trigger.dev
 * (workflows/webhooks.ts declares the endpoints; Trigger.dev checks every
 * delivery against the secret stored on its endpoint, and refuses all of them
 * until one is set).
 *
 * The secrets stay where they have always been, in the environment (Infisical
 * for staging and production, `.env` locally). This copies each one onto its
 * endpoint:
 *
 *   github            GITHUB_WEBHOOK_SECRET      (the App's webhook secret)
 *   stripe            STRIPE_WEBHOOK_SECRET      (the destination's whsec_)
 *   resend            RESEND_WEBHOOK_SECRET      (the webhook's whsec_)
 *   gitlab            derived from GITLAB_WEBHOOK_SECRET for the default Gitlab
 *   gitlab-classmoji  derived from GITLAB_WEBHOOK_SECRET and the instance id
 *                     of gitlab.classmoji.io in THIS environment's database
 *
 * The two Gitlab tokens are the ones project hooks are registered with
 * (`gitlabInstance.webhookSecret`), so an endpoint and its Gitlab's hooks
 * agree. The instance id differs per environment: run this against the
 * database of the environment whose endpoints it sets.
 *
 * DRY RUN by default: it lists each endpoint and whether its secret can be
 * worked out, and changes nothing. No secret is ever printed; with `--apply`
 * each is handed to the Trigger.dev CLI in its environment
 * (`webhooks set-secret --from-env`), never on a command line.
 *
 * Usage (from the repo root; the CLI must be logged in, `npm run trigger:login`):
 *   infisical run --env=sta -- node --experimental-strip-types --no-warnings \
 *     packages/tasks/src/scripts/setWebhookSecrets.ts --env staging
 *   ... --env staging --apply
 *   ... --env prod --apply --only gitlab,gitlab-classmoji
 *   ./scripts/devport.sh run node --experimental-strip-types --no-warnings \
 *     packages/tasks/src/scripts/setWebhookSecrets.ts --env dev [--branch <dev branch>] --apply
 *
 * Options:
 *   --env <dev|staging|prod|preview>  the Trigger.dev environment (required)
 *   --branch <name>                   a dev or preview branch
 *   --only <ids>                      comma-separated endpoint ids
 *   --previous-secret-ttl <duration>  how long a replaced secret keeps working
 *                                     (default 1h; 0 when the old one leaked)
 *   --apply                           set the secrets
 *
 * An endpoint whose secret is not available (its variable is unset, or
 * gitlab.classmoji.io is not an approved instance here) is skipped and listed.
 * Changing GITLAB_WEBHOOK_SECRET means running this again AND the
 * `gitlab-repair-webhooks-nightly` task, which rewrites every project's hook.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TRIGGER_CLI = 'trigger.dev@4.8.3';
const TRANSFER_VARIABLE = 'CLASSMOJI_WEBHOOK_SECRET_TRANSFER';
const ENVIRONMENTS = ['dev', 'staging', 'prod', 'preview'];

interface Planned {
  endpoint: string;
  from: string;
  secret: string | null;
  /** Why there is no secret, for the report. */
  missing?: string;
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

async function plan(): Promise<Planned[]> {
  const fromEnv = (endpoint: string, variable: string): Planned => {
    const secret = process.env[variable]?.trim() || null;
    return {
      endpoint,
      from: variable,
      secret,
      ...(secret ? {} : { missing: `${variable} is not set` }),
    };
  };
  const planned = [
    fromEnv('github', 'GITHUB_WEBHOOK_SECRET'),
    fromEnv('stripe', 'STRIPE_WEBHOOK_SECRET'),
    fromEnv('resend', 'RESEND_WEBHOOK_SECRET'),
  ];

  // Loaded here, after the options are read: it opens no connection until used.
  const gitlab = await import('@classmoji/services/gitlab-instance');
  const derived = 'derived from GITLAB_WEBHOOK_SECRET';
  const unset = 'GITLAB_WEBHOOK_SECRET is not set';
  const defaultToken = gitlab.webhookSecret(null);
  planned.push({
    endpoint: gitlab.GITLAB_WEBHOOK_ENDPOINT,
    from: derived,
    secret: defaultToken,
    ...(defaultToken ? {} : { missing: unset }),
  });

  const classmoji: Planned = {
    endpoint: gitlab.GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT,
    from: derived,
    secret: null,
  };
  const host = gitlab.webhookEndpointHost(gitlab.GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT);
  if (!defaultToken) {
    classmoji.missing = unset;
  } else if (!host) {
    classmoji.missing = `${gitlab.CLASSMOJI_GITLAB_HOST} is the default Gitlab here: the gitlab endpoint serves it`;
  } else {
    const instance = await gitlab.findByHost(host);
    if (!instance?.id || instance.pending) {
      classmoji.missing = `${host} is not an approved Gitlab instance in this database`;
    } else {
      classmoji.secret = gitlab.webhookSecret(instance.id);
    }
  }
  planned.push(classmoji);
  return planned;
}

async function main(): Promise<number> {
  const environment = option('--env');
  if (!environment || !ENVIRONMENTS.includes(environment)) {
    console.error(`--env is required: one of ${ENVIRONMENTS.join(', ')}`);
    return 2;
  }
  const branch = option('--branch');
  const only = option('--only')
    ?.split(',')
    .map(id => id.trim())
    .filter(Boolean);
  const ttl = option('--previous-secret-ttl') ?? '1h';
  const apply = process.argv.includes('--apply');

  const planned = (await plan()).filter(item => !only || only.includes(item.endpoint));
  const unknown = (only ?? []).filter(id => !planned.some(item => item.endpoint === id));
  if (unknown.length) {
    console.error(`No such endpoint: ${unknown.join(', ')}`);
    return 2;
  }

  console.log(
    `${apply ? 'Setting' : 'DRY RUN for'} webhook secrets in Trigger.dev ${environment}` +
      (branch ? ` (branch ${branch})` : '')
  );
  const tasksDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  let failed = 0;
  for (const item of planned) {
    if (!item.secret) {
      console.log(`  ${item.endpoint}: skipped (${item.missing})`);
      continue;
    }
    if (!apply) {
      console.log(`  ${item.endpoint}: would be set (${item.from})`);
      continue;
    }
    const args = [
      '-y',
      TRIGGER_CLI,
      'webhooks',
      'set-secret',
      item.endpoint,
      '--env',
      environment,
      ...(branch ? ['--branch', branch] : []),
      '--from-env',
      TRANSFER_VARIABLE,
      '--previous-secret-ttl',
      ttl,
    ];
    const result = spawnSync('npx', args, {
      cwd: tasksDir,
      env: { ...process.env, [TRANSFER_VARIABLE]: item.secret },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (result.status === 0) {
      console.log(`  ${item.endpoint}: set (${item.from})`);
    } else {
      failed += 1;
      console.log(`  ${item.endpoint}: FAILED (the CLI exited ${result.status ?? 'on a signal'})`);
    }
  }
  if (!apply) console.log('Nothing was changed. Run again with --apply to set them.');
  return failed ? 1 : 0;
}

main()
  .then(async code => {
    const { getPrisma } = await import('@classmoji/database');
    await getPrisma()
      .$disconnect()
      .catch(() => {});
    process.exit(code);
  })
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
