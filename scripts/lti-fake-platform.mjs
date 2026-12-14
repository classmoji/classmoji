#!/usr/bin/env node
/**
 * A fake LTI 1.3 platform for trying a whole launch by hand against a local
 * webapp, with no real LMS: it has its own RSA key, serves its key set, takes
 * the webapp's OIDC login redirect, signs an id_token for the learner (or
 * instructor) you pick, and form-posts it to the webapp's `/lti/launch`.
 *
 * The webapp fetches platform keys only from public https addresses
 * (`ltiFetch`), so this server is reached through a Cloudflare quick tunnel.
 * The webapp is reached through its own tunnel too: the launch's cookies are
 * `SameSite=None; Secure` only when `WEBAPP_URL` is https.
 *
 * ── How to run it ───────────────────────────────────────────────────────────
 *
 * 1. Two quick tunnels, one per port (each prints a https://<name>.trycloudflare.com
 *    address; it changes on every start):
 *
 *      cloudflared tunnel --url http://localhost:3030     # the webapp   → $TOOL
 *      cloudflared tunnel --url http://localhost:7810     # this server  → $PLATFORM
 *
 * 2. The webapp on port 3030, on a local database (never the shared one). The
 *    rest of its env comes from the root `.env`; dotenv keeps the values set
 *    on the command line:
 *
 *      cd apps/webapp
 *      DATABASE_URL=postgresql://classmoji:classmoji@localhost:5432/classmoji_lti \
 *      DATABASE_URL_UNPOOLED=postgresql://classmoji:classmoji@localhost:5432/classmoji_lti \
 *      WEBAPP_URL=$TOOL \
 *      __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.trycloudflare.com \
 *      PORT=3030 ../../node_modules/.bin/dotenv -e ../../.env -- npx react-router dev --port 3030 --strictPort
 *
 * 3. This server:
 *
 *      node scripts/lti-fake-platform.mjs serve --tool $TOOL --public $PLATFORM
 *
 *    Check its key set answers through the tunnel before the first launch
 *    (a failed first fetch makes the webapp wait a minute before fetching again):
 *
 *      curl -s $PLATFORM/jwks.json
 *
 * 4. Register the platform, an approved install and an approved course link
 *    into a classroom you own (by slug), with the learners allowed before
 *    rollout:
 *
 *      DATABASE_URL=postgresql://classmoji:classmoji@localhost:5432/classmoji_lti \
 *      node scripts/lti-fake-platform.mjs seed --public $PLATFORM --classroom <slug> \
 *        --learner fake-learner-1 --learner fake-learner-2
 *
 *    `seed --print` prints the SQL instead of running it. The platform row is
 *    keyed by its issuer ($PLATFORM): a new tunnel address is a new platform.
 *
 * 5. Open $PLATFORM in a browser, pick a user and a role, and press Launch. A
 *    learner lands on the class (or the page or assignment named by its
 *    slug); an instructor goes to the class, through the sign-in page when
 *    signed out.
 *
 * ── Grades (LTI Advantage AGS) ──────────────────────────────────────────────
 *
 * Each launch carries the AGS claim (unless "Send a line item" is unticked):
 * the score scope and a line item per resource link on this server. A learner
 * launch of a page or an assignment makes the webapp record a grade target;
 * from then on its `lti-grade-sync` task asks this server for a token
 * (`POST /token`: client credentials, with a client assertion this server
 * checks against the webapp's key set at $TOOL/lti/jwks.json) and posts
 * scores to `<line item>/scores`. Every score received is listed at
 * $PLATFORM/scores (newest first) and printed on this server's console.
 *
 * The task runs on Trigger.dev: the webapp needs TRIGGER_SECRET_KEY, and a
 * worker (`npm run trigger:dev`, on the same local database) must be running,
 * or nothing is posted. The worker reaches this server through its tunnel,
 * like the webapp. The AGS client is also tested against this server
 * without tunnels (packages/services ltiFakePlatform.test.ts).
 *
 * `--refuse <sub>` answers 403 to every score for that LMS user (an auditor
 * who cannot be graded); `--fail-scores <n>` answers 503 to the next n score
 * posts (to see the task retry).
 *
 * Without tunnels (`--tool http://localhost:3030 --public http://localhost:7810`,
 * `WEBAPP_URL=http://localhost:3030`, the platform seeded with that issuer)
 * every step up to the keys fetch runs: the login redirect, this server's
 * answer and the post to `/lti/launch`, which then ends on the notice
 * `lms_unreachable` because the keys are not on a public https address.
 *
 * Options (serve): --port (7810), --client (fake-client), --deployment
 * (fake-deployment), --course (fake-course), --kind (other | canvas |
 * coursera; the product family code it sends), --refuse <sub> (repeatable),
 * --fail-scores <n>. Options (seed): the same
 * --client, --deployment, --course and --kind, plus --owner <user id> (the
 * classroom's first owner when left out) and --mode (lms_only | classmoji;
 * classmoji needs --kind canvas; a classroom that has a mode keeps it).
 *
 * Only for local testing: it signs whatever you ask it to.
 */

import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRemoteJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const AGS_CLAIM = 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint';
const AGS_SCOPE = 'https://purl.imsglobal.org/spec/lti-ags/scope/';
const SCORE_SCOPE = `${AGS_SCOPE}score`;
const SCORE_TYPE = 'application/vnd.ims.lis.v1.score+json';
const ROLES = {
  learner: ['http://purl.imsglobal.org/vocab/lis/v2/membership#Learner'],
  instructor: ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'],
  'test-student': [
    'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner',
    'http://purl.imsglobal.org/vocab/lti/system/person#TestUser',
  ],
};
const FAMILY = { other: null, canvas: 'canvas', coursera: 'Coursera' };

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { learner: [], refuse: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2);
    if (name === 'print') {
      options.print = true;
      continue;
    }
    const value = rest[++i];
    if (name === 'learner') options.learner.push(value);
    else if (name === 'refuse') options.refuse.push(value);
    else options[name] = value;
  }
  return { command, options };
}

const origin = value => {
  if (!value) return null;
  const url = new URL(value);
  return url.origin;
};

const escapeHtml = value =>
  String(value).replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

/** The LMS user key the webapp computes for a sub (`ltiUserKey`, single tenant). */
const keyPart = part => part.replace(/[%|\s]/gu, c => encodeURIComponent(c));
const userKey = (platformId, sub) => `${platformId}|${keyPart(sub)}`;

// ─── serve ────────────────────────────────────────────────────────────────────

/** Reads a request body (at most 64 KiB). */
const readBody = req =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/**
 * The fake platform. Returns the http server once it listens. `toolJwks`
 * (tests) is the webapp's key set as an object, instead of fetching
 * `<tool>/lti/jwks.json`; `scores` collects every score received.
 */
export async function serve(options, { toolJwks, scores = [] } = {}) {
  const tool = origin(options.tool);
  const issuer = origin(options.public);
  if (!tool || !issuer) {
    console.error(
      'serve needs --tool <webapp https origin> and --public <this server https origin>'
    );
    process.exit(1);
  }
  const port = Number(options.port ?? 7810);
  const clientId = options.client ?? 'fake-client';
  const deploymentId = options.deployment ?? 'fake-deployment';
  const defaultCourse = options.course ?? 'fake-course';
  const kind = options.kind ?? 'other';
  if (!(kind in FAMILY)) throw new Error(`unknown --kind ${kind}`);

  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const kid = `fake-${Date.now()}`;
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }] };
  const launchUrl = `${tool}/lti/launch`;
  /** Pending launches by login hint: who to sign for. */
  const pending = new Map();
  /** Access tokens this server issued, with their expiry (ms). */
  const tokens = new Map();
  const refused = new Set(options.refuse ?? []);
  let failScores = Number(options['fail-scores'] ?? 0);
  const tokenUrl = `${issuer}/token`;
  const toolKeys = toolJwks
    ? async (header, token) => {
        const { createLocalJWKSet } = await import('jose');
        return createLocalJWKSet(toolJwks)(header, token);
      }
    : createRemoteJWKSet(new URL(`${tool}/lti/jwks.json`));
  const lineitemUrl = (course, resourceLinkId) =>
    `${issuer}/api/lti/courses/${encodeURIComponent(course)}/line_items/${encodeURIComponent(resourceLinkId)}`;

  const send = (res, status, body, type = 'text/html; charset=utf-8', extra = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra });
    res.end(body);
  };

  const startPage = () => `<!doctype html><meta charset="utf-8"><title>Fake LMS</title>
<style>body{font:15px system-ui;margin:2rem;max-width:36rem}label{display:block;margin:.6rem 0}input,select{font:inherit}</style>
<h1>Fake LMS</h1>
<p>Launches into <code>${escapeHtml(tool)}</code> as client <code>${escapeHtml(clientId)}</code>, deployment <code>${escapeHtml(deploymentId)}</code>.</p>
<form action="/start" method="get">
<label>LMS user id (sub) <input name="sub" value="fake-learner-1"></label>
<label>Name <input name="name" value="Fake Learner"></label>
<label>Role <select name="role"><option>learner</option><option>instructor</option><option>test-student</option></select></label>
<label>Course (context id) <input name="course" value="${escapeHtml(defaultCourse)}"></label>
<label>Page slug (optional) <input name="page" value=""></label>
<label>Assignment slug (optional) <input name="assignment" value=""></label>
<label><input type="checkbox" name="ags" value="1" checked> Send a line item (grades)</label>
<label>Act-as field (Canvas only; empty means not acting) <input name="acting" value=""></label>
<button>Launch</button>
</form>
<p><a href="/scores">Scores received</a></p>`;

  const scoresPage = () => `<!doctype html><meta charset="utf-8"><title>Fake LMS scores</title>
<meta http-equiv="refresh" content="5">
<style>body{font:15px system-ui;margin:2rem}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .6rem;text-align:left}</style>
<h1>Scores received</h1><p><a href="/">Launch</a> · refreshes every 5 s</p>
${
  scores.length === 0
    ? '<p>None yet.</p>'
    : `<table><tr><th>Received</th><th>Line item</th><th>LMS user</th><th>Score</th><th>Progress</th><th>Timestamp</th><th>Answer</th></tr>${[
        ...scores,
      ]
        .reverse()
        .map(
          s =>
            `<tr><td>${escapeHtml(s.receivedAt)}</td><td>${escapeHtml(s.lineitem)}</td><td>${escapeHtml(s.userId)}</td><td>${escapeHtml(
              s.scoreGiven === undefined ? '(cleared)' : `${s.scoreGiven} / ${s.scoreMaximum}`
            )}</td><td>${escapeHtml(`${s.activityProgress} / ${s.gradingProgress}`)}</td><td>${escapeHtml(s.timestamp)}</td><td>${s.status}</td></tr>`
        )
        .join('')}</table>`
}`;

  /** `POST /token`: client credentials with a client assertion signed by the tool's key. */
  const issueToken = async (req, res) => {
    const form = new URLSearchParams(await readBody(req));
    if (form.get('grant_type') !== 'client_credentials') {
      return send(
        res,
        400,
        JSON.stringify({ error: 'unsupported_grant_type' }),
        'application/json'
      );
    }
    if (
      form.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    ) {
      return send(res, 400, JSON.stringify({ error: 'invalid_client' }), 'application/json');
    }
    const scope = (form.get('scope') ?? '').split(' ').filter(Boolean);
    if (!scope.includes(SCORE_SCOPE)) {
      return send(res, 400, JSON.stringify({ error: 'invalid_scope' }), 'application/json');
    }
    try {
      await jwtVerify(form.get('client_assertion') ?? '', toolKeys, {
        issuer: clientId,
        subject: clientId,
        audience: tokenUrl,
        algorithms: ['RS256'],
        maxTokenAge: '10m',
      });
    } catch (error) {
      console.error(
        '[fake-lms] client assertion refused:',
        error instanceof Error ? (error.code ?? error.message) : error
      );
      return send(res, 401, JSON.stringify({ error: 'invalid_client' }), 'application/json');
    }
    const token = randomBytes(24).toString('base64url');
    tokens.set(token, Date.now() + 3600_000);
    console.log('[fake-lms] issued an access token for the score scope');
    return send(
      res,
      200,
      JSON.stringify({
        access_token: token,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: SCORE_SCOPE,
      }),
      'application/json'
    );
  };

  /** `POST <line item>/scores`: one score for one LMS user. */
  const receiveScore = async (req, res, lineitem) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!bearer || !((tokens.get(bearer) ?? 0) > Date.now())) {
      return send(res, 401, 'unknown or expired token', 'text/plain');
    }
    if ((req.headers['content-type'] ?? '').split(';')[0].trim() !== SCORE_TYPE) {
      return send(res, 415, `expected ${SCORE_TYPE}`, 'text/plain');
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, 'not JSON', 'text/plain');
    }
    let status = 200;
    if (failScores > 0) {
      failScores -= 1;
      status = 503;
    } else if (refused.has(body.userId)) status = 403;
    const row = { receivedAt: new Date().toISOString(), lineitem, ...body, status };
    scores.push(row);
    console.log(
      `[fake-lms] score ${status}: ${body.userId} → ${body.scoreGiven === undefined ? '(cleared)' : `${body.scoreGiven}/${body.scoreMaximum}`} on ${lineitem}`
    );
    // Coursera answers a score with an empty text/plain 200.
    return send(res, status, '', 'text/plain');
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', issuer);
      if (url.pathname === '/jwks.json') {
        return send(res, 200, JSON.stringify(jwks), 'application/json');
      }
      if (url.pathname === '/') return send(res, 200, startPage());
      if (url.pathname === '/scores' && req.method === 'GET') return send(res, 200, scoresPage());
      if (url.pathname === '/token' && req.method === 'POST') return issueToken(req, res);
      const scoreMatch = /^(\/api\/lti\/courses\/[^/]+\/line_items\/[^/]+)\/scores$/.exec(
        url.pathname
      );
      if (scoreMatch && req.method === 'POST')
        return receiveScore(req, res, `${issuer}${scoreMatch[1]}`);

      if (url.pathname === '/start') {
        const role = url.searchParams.get('role') ?? 'learner';
        if (!(role in ROLES)) return send(res, 400, 'unknown role');
        const hint = randomBytes(16).toString('hex');
        pending.set(hint, {
          sub: url.searchParams.get('sub') || 'fake-learner-1',
          name: url.searchParams.get('name') || 'Fake Learner',
          roles: ROLES[role],
          course: url.searchParams.get('course') || defaultCourse,
          page: url.searchParams.get('page') || '',
          assignment: url.searchParams.get('assignment') || '',
          ags: url.searchParams.get('ags') === '1',
          acting: url.searchParams.get('acting') || '',
          at: Date.now(),
        });
        const login = new URL(`${tool}/lti/login`);
        login.search = new URLSearchParams({
          iss: issuer,
          login_hint: hint,
          client_id: clientId,
          target_link_uri: launchUrl,
          lti_message_hint: hint,
          lti_deployment_id: deploymentId,
        }).toString();
        return send(res, 302, '', 'text/plain', { location: login.toString() });
      }

      if (url.pathname === '/auth') {
        const q = url.searchParams;
        const who = pending.get(q.get('login_hint') ?? '');
        if (!who || Date.now() - who.at > 10 * 60_000)
          return send(res, 400, 'unknown or old login');
        if (q.get('client_id') !== clientId) return send(res, 400, 'wrong client_id');
        if (q.get('redirect_uri') !== launchUrl)
          return send(res, 400, 'redirect_uri is not the registered launch URL');
        if (q.get('response_mode') !== 'form_post' || q.get('response_type') !== 'id_token') {
          return send(res, 400, 'expected response_type=id_token and response_mode=form_post');
        }
        const nonce = q.get('nonce');
        const state = q.get('state');
        if (!nonce || !state) return send(res, 400, 'missing nonce or state');
        pending.delete(q.get('login_hint'));

        const custom = {};
        if (who.page) custom.page = who.page;
        if (who.assignment) custom.assignment = who.assignment;
        const resourceLinkId = `rl-${who.page ? `page-${who.page}` : who.assignment ? `assignment-${who.assignment}` : 'home'}`;
        if (kind === 'canvas')
          custom.masquerading_user = who.acting || '$Canvas.masqueradingUser.userId';
        const family = FAMILY[kind];
        const now = Math.floor(Date.now() / 1000);
        const idToken = await new SignJWT({
          nonce,
          name: who.name,
          [`${LTI}message_type`]: 'LtiResourceLinkRequest',
          [`${LTI}version`]: '1.3.0',
          [`${LTI}deployment_id`]: deploymentId,
          [`${LTI}target_link_uri`]: launchUrl,
          [`${LTI}context`]: { id: who.course, title: `Fake course ${who.course}` },
          [`${LTI}resource_link`]: { id: resourceLinkId },
          ...(who.ags
            ? {
                [AGS_CLAIM]: {
                  scope: [`${AGS_SCOPE}lineitem`, `${AGS_SCOPE}result.readonly`, SCORE_SCOPE],
                  lineitems: `${issuer}/api/lti/courses/${encodeURIComponent(who.course)}/line_items`,
                  lineitem: lineitemUrl(who.course, resourceLinkId),
                },
              }
            : {}),
          [`${LTI}roles`]: who.roles,
          [`${LTI}custom`]: custom,
          [`${LTI}tool_platform`]: family
            ? { product_family_code: family, guid: 'fake-lms' }
            : { guid: 'fake-lms' },
          [`${LTI}launch_presentation`]: { return_url: `${issuer}/` },
        })
          .setProtectedHeader({ alg: 'RS256', kid })
          .setIssuer(issuer)
          .setAudience(clientId)
          .setSubject(who.sub)
          .setIssuedAt(now)
          .setExpirationTime(now + 300)
          .setJti(randomUUID())
          .sign(privateKey);
        const page = `<!doctype html><meta charset="utf-8"><title>Launching…</title>
<form id="f" method="post" action="${escapeHtml(launchUrl)}">
<input type="hidden" name="id_token" value="${escapeHtml(idToken)}">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<noscript><button>Continue</button></noscript>
</form><script>document.getElementById('f').submit()</script>`;
        return send(res, 200, page);
      }
      return send(res, 404, 'not found', 'text/plain');
    } catch (error) {
      console.error('[fake-lms] error:', error instanceof Error ? error.message : error);
      return send(res, 500, 'error', 'text/plain');
    }
  });

  await new Promise(resolve => server.listen(port, resolve));
  console.log(`[fake-lms] serving on http://localhost:${server.address().port} as ${issuer}`);
  console.log(
    `[fake-lms] key set: ${issuer}/jwks.json; start a launch at ${issuer}/; scores at ${issuer}/scores`
  );
  return server;
}

// ─── seed ─────────────────────────────────────────────────────────────────────

function seedStatements(options) {
  const issuer = origin(options.public);
  if (!issuer || !options.classroom) {
    console.error('seed needs --public <this server https origin> and --classroom <slug>');
    process.exit(1);
  }
  const kind = options.kind ?? 'other';
  if (!(kind in FAMILY)) throw new Error(`unknown --kind ${kind}`);
  // The classroom's learner accounts; a classroom that already has a mode keeps it.
  const mode = options.mode ?? 'lms_only';
  if (mode !== 'lms_only' && mode !== 'classmoji') throw new Error(`unknown --mode ${mode}`);
  if (mode === 'classmoji' && kind !== 'canvas') {
    throw new Error('--mode classmoji needs --kind canvas');
  }
  return {
    issuer,
    kind,
    mode,
    clientId: options.client ?? 'fake-client',
    deploymentId: options.deployment ?? 'fake-deployment',
    course: options.course ?? 'fake-course',
    learners: options.learner.length > 0 ? options.learner : ['fake-learner-1'],
  };
}

/** The course key the webapp stores (`courseKeyFor`): a Coursera context id keys on its course id. */
const courseKeyFor = (kind, contextId) =>
  kind === 'coursera' ? (/^ondemand~([^!]+)!~/.exec(contextId)?.[1] ?? contextId) : contextId;

async function seed(options) {
  const s = seedStatements(options);
  s.course = courseKeyFor(s.kind, s.course);
  const platformId = randomUUID();
  const upsertPlatform = {
    text: `INSERT INTO lti_platforms (id, name, issuer, auth_url, keys_url, api_origin, token_url, kind, replay_checked_at)
       VALUES ($1, 'Fake LMS', $2, $3, $4, $2, $5, $6::"LtiPlatformKind", now())
       ON CONFLICT (issuer) DO UPDATE SET auth_url = EXCLUDED.auth_url, keys_url = EXCLUDED.keys_url,
         api_origin = EXCLUDED.api_origin, token_url = EXCLUDED.token_url, kind = EXCLUDED.kind,
         disabled_at = NULL, replay_checked_at = now(), updated_at = now()
       RETURNING id`,
    values: [
      platformId,
      s.issuer,
      `${s.issuer}/auth`,
      `${s.issuer}/jwks.json`,
      `${s.issuer}/token`,
      s.kind,
    ],
  };
  if (options.print) {
    // For a new issuer only (the printed platform id is fresh); fill in the two placeholders.
    const installId = randomUUID();
    const keys = s.learners.map(sub => userKey(platformId, sub));
    console.log(`-- Fake LMS ${s.issuer}: replace <classroom id> and <owner id> (an accepted OWNER), then run in order.
INSERT INTO lti_platforms (id, name, issuer, auth_url, keys_url, api_origin, token_url, kind, replay_checked_at)
  VALUES ('${platformId}', 'Fake LMS', '${s.issuer}', '${s.issuer}/auth', '${s.issuer}/jwks.json', '${s.issuer}', '${s.issuer}/token', '${s.kind}', now());
INSERT INTO lti_installs (id, platform_id, client_id, deployment_id, registered_by, proven_at, approved_at, prerollout_user_keys)
  VALUES ('${installId}', '${platformId}', '${s.clientId}', '${s.deploymentId}', '<owner id>', now(), now(), ARRAY[${keys.map(k => `'${k}'`).join(', ')}]);
INSERT INTO lti_course_links (id, install_id, platform_id, course_key, classroom_id, bound_by, approved_at, learner_accounts)
  VALUES ('${randomUUID()}', '${installId}', '${platformId}', '${s.course}', '<classroom id>', '<owner id>', now(), '${s.mode}');
UPDATE classrooms SET lti_learner_accounts = '${s.mode}' WHERE id = '<classroom id>' AND lti_learner_accounts IS NULL;`);
    return;
  }

  const url = process.env.DATABASE_URL ?? '';
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url) || /\/classmoji(\?|$)/.test(url)) {
    console.error(
      'seed runs only against a local database that is not the shared dev one (DATABASE_URL)'
    );
    process.exit(1);
  }
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    const classroom = (
      await client.query('SELECT id, name FROM classrooms WHERE slug = $1', [options.classroom])
    ).rows;
    if (classroom.length !== 1)
      throw new Error(`no single classroom with slug ${options.classroom}`);
    const classroomId = classroom[0].id;
    const ownerId =
      options.owner ??
      (
        await client.query(
          `SELECT user_id FROM classroom_memberships
           WHERE classroom_id = $1 AND role = 'OWNER' AND has_accepted_invite ORDER BY created_at LIMIT 1`,
          [classroomId]
        )
      ).rows[0]?.user_id;
    if (!ownerId) throw new Error('the classroom has no accepted owner; pass --owner');
    const id = (await client.query(upsertPlatform)).rows[0].id;
    // A fresh install and link each run.
    await client.query('DELETE FROM lti_course_links WHERE platform_id = $1', [id]);
    await client.query('DELETE FROM lti_installs WHERE platform_id = $1', [id]);
    const installId = randomUUID();
    const keys = s.learners.map(sub => userKey(id, sub));
    await client.query(
      `INSERT INTO lti_installs (id, platform_id, client_id, deployment_id, registered_by, proven_at, approved_at, prerollout_user_keys)
       VALUES ($1, $2, $3, $4, $5, now(), now(), $6)`,
      [installId, id, s.clientId, s.deploymentId, ownerId, keys]
    );
    await client.query(
      `INSERT INTO lti_course_links (id, install_id, platform_id, course_key, classroom_id, bound_by, approved_at, learner_accounts)
       VALUES ($1, $2, $3, $4, $5, $6, now(), $7::"LtiLearnerAccounts")`,
      [randomUUID(), installId, id, s.course, classroomId, ownerId, s.mode]
    );
    await client.query(
      `UPDATE classrooms SET lti_learner_accounts = $2::"LtiLearnerAccounts"
       WHERE id = $1 AND lti_learner_accounts IS NULL`,
      [classroomId, s.mode]
    );
    await client.query('COMMIT');
    console.log(
      `[fake-lms] seeded: platform ${id} (${s.issuer}), install ${installId}, course "${s.course}" → ${classroom[0].name}; learners allowed before rollout: ${s.learners.join(', ')}`
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

// ─── main ─────────────────────────────────────────────────────────────────────

// Run as a script only: a test imports `serve`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === 'serve') await serve(options);
  else if (command === 'seed') await seed(options);
  else {
    console.log(
      'Usage: node scripts/lti-fake-platform.mjs serve|seed [options] (see the header comment)'
    );
    process.exit(command ? 1 : 0);
  }
}
