import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { generateGitlabCi } from '../generateGitlabCi.ts';
import { CURL_RETRY } from '../generateClassroomWorkflow.ts';

/** Pull the job's script out of the YAML literal block and run it with bash. */
function runScript(yaml: string, env: Record<string, string> = {}) {
  const lines = yaml.split('\n');
  const start = lines.indexOf('    - |') + 1;
  const body = lines
    .slice(start)
    .map(l => (l.startsWith('      ') ? l.slice(6) : l))
    .join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'ci-'));
  const file = join(dir, 'job.sh');
  writeFileSync(file, body);
  try {
    const out = execFileSync('bash', [file], {
      env: {
        ...process.env,
        CI_PROJECT_PATH: 'cs/c1/hw1-alice',
        CI_COMMIT_SHA: 'abc',
        CI_PIPELINE_ID: '7',
        // Gitlab sets it for every job; a retried job gets a new one.
        CI_JOB_ID: '31',
        ...env,
      },
      encoding: 'utf8',
    });
    return { code: 0, out };
  } catch (error: unknown) {
    const e = error as { status: number; stdout: string };
    return { code: e.status, out: e.stdout };
  }
}

const decode = (b64: string) => JSON.parse(Buffer.from(b64, 'base64').toString('utf8')).status;

/**
 * Run the job with a stand-in `curl` first on PATH, and return the arguments
 * of each call it got. With `old`, it is a curl from before
 * --retry-all-errors (7.71): it refuses any command line that carries it.
 */
function runWithCurl(yaml: string, { old }: { old: boolean }) {
  const bin = mkdtempSync(join(tmpdir(), 'curl-'));
  const log = join(bin, 'calls.log');
  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/bin/bash',
      `printf '%s\n' "$@" '--call-end--' >> "$CURL_LOG"`,
      'if [ "${CURL_OLD:-}" = 1 ]; then',
      '  for arg in "$@"; do',
      `    if [ "$arg" = --retry-all-errors ]; then echo "curl: option --retry-all-errors: is unknown" >&2; exit 2; fi`,
      '  done',
      'fi',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'curl'), 0o755);
  const result = runScript(yaml, {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    CURL_LOG: log,
    CURL_OLD: old ? '1' : '0',
  });
  const calls = (existsSync(log) ? readFileSync(log, 'utf8') : '')
    .split('--call-end--\n')
    .filter(Boolean)
    .map(call => call.replace(/\n$/, '').split('\n'));
  return { ...result, calls };
}

const reportOptions = {
  triggerUrl: 'https://app.example.test/api/autograde',
  triggerToken: null,
  classroomSlug: 'cs50',
  hmacToken: 'h"mac',
};

describe('generateGitlabCi', () => {
  it('runs command and IO tests with the same pass/fail semantics as the Github graders', () => {
    const yaml = generateGitlabCi([
      { name: 'passes', method: 'COMMAND', run_command: 'true' },
      { name: 'fails', method: 'COMMAND', run_command: 'exit 3' },
      {
        name: 'io included',
        method: 'IO',
        run_command: 'cat',
        input: 'hello world',
        expected_output: 'world',
        comparison_method: 'INCLUDED',
      },
      {
        name: 'io exact',
        method: 'IO',
        run_command: 'tr a-z A-Z',
        input: "it's",
        expected_output: "IT'S",
        comparison_method: 'EXACT',
      },
      {
        name: 'io regex',
        method: 'IO',
        run_command: 'cat',
        input: 'n=42',
        expected_output: '^n=[0-9]+$',
        comparison_method: 'REGEX',
      },
      {
        name: 'multi\nline',
        method: 'IO',
        run_command: 'cat',
        input: 'a\nb',
        expected_output: 'a\nb',
        comparison_method: 'EXACT',
      },
      { name: 'setup fails', method: 'PYTHON', setup_command: 'false', run_command: 'true' },
    ]);
    const { code, out } = runScript(yaml);
    expect(code).toBe(1); // a failing test fails the job
    const statuses = [...out.matchAll(/\[classmoji\] (\S+): (pass|fail)/g)].map(m => m[2]);
    expect(statuses).toEqual(['pass', 'fail', 'pass', 'pass', 'pass', 'pass', 'fail']);
  });

  it('builds a report payload the ingest task reads', () => {
    const yaml = generateGitlabCi([{ name: 'say "hi"', method: 'COMMAND', run_command: 'true' }], {
      triggerUrl: 'http://127.0.0.1:9/never',
      triggerToken: 'tok',
      classroomSlug: 'cs50',
      hmacToken: 'h"mac',
    });
    // Swap curl for an echo of the payload so the test needs no network.
    const echoed = yaml.replace(/curl -sS[^\n]*/, `printf '%s\\n' "$payload"`);
    const { code, out } = runScript(echoed);
    expect(code).toBe(0);
    const line = out.split('\n').find(l => l.startsWith('{"payload"'));
    const body = JSON.parse(line as string).payload;
    expect(body).toMatchObject({
      classroomSlug: 'cs50',
      repo: 'cs/c1/hw1-alice',
      sha: 'abc',
      run_id: '7',
      // The job's id: a retried job of the same pipeline is another attempt.
      run_attempt: '31',
      token: 'h"mac',
    });
    const [entry] = Object.values(body.results) as Array<{ name: string; result: string }>;
    expect(entry.name).toBe('say "hi"');
    expect(decode(entry.result)).toBe('pass');
  });

  it('keeps the YAML intact when test values carry carriage returns', () => {
    const yaml = generateGitlabCi([
      {
        name: 'crlf\r\nname\rhere',
        method: 'IO',
        run_command: 'cat',
        input: 'a\r\nb',
        expected_output: 'a\nb',
        comparison_method: 'EXACT',
      },
      { name: 'evil', method: 'COMMAND', run_command: 'true\rinjected: {key: 1}' },
    ]);
    expect(yaml).not.toContain('\r');
    const doc = parse(yaml) as Record<string, unknown>;
    // Exactly one job, nothing smuggled in beside it.
    expect(Object.keys(doc)).toEqual(['classmoji-autograding']);
    const { code, out } = runScript(yaml);
    // The name became one line (its id is derived from it), and the CRLF
    // input still matches its LF expected output.
    expect(out).toContain('crlf-name-here-0: pass');
    expect(code).toBe(1);
  });

  it('names the pipeline as the run and the job as its attempt', () => {
    const yaml = generateGitlabCi(
      [{ name: 't', method: 'COMMAND', run_command: 'true' }],
      reportOptions
    );
    expect(yaml).toContain('"run_id":"%s","run_attempt":"%s"');
    expect(yaml).toMatch(/"\$CI_COMMIT_SHA" "\$CI_PIPELINE_ID" "\$CI_JOB_ID" /);
  });

  it('retries the report, through $retry, only where the image’s curl knows the flags', () => {
    expect(CURL_RETRY).toBe('--retry 3 --retry-all-errors --retry-max-time 60');
    const yaml = generateGitlabCi(
      [{ name: 't', method: 'COMMAND', run_command: 'true' }],
      reportOptions
    );
    // The flags are asked of curl first, and reach the post only through $retry.
    expect(yaml).toContain(
      `retry=''; if curl ${CURL_RETRY} --version >/dev/null 2>&1; then retry='${CURL_RETRY}'; fi`
    );
    expect(yaml).toContain('curl -sS --fail-with-body $retry -X POST ');
    expect(yaml.split('--retry-all-errors')).toHaveLength(3);
  });

  it.each([
    ['a curl that knows the flags retries', false, CURL_RETRY.split(' ')],
    ['a curl that does not posts once, without them', true, []],
  ])('run in a job: %s, and posts the same JSON payload', (_label, old, retryArgs) => {
    const yaml = generateGitlabCi(
      [{ name: 'say "hi"', method: 'COMMAND', run_command: 'true' }],
      reportOptions
    );
    const { code, out, calls } = runWithCurl(yaml, { old });

    expect(code).toBe(0);
    expect(out).not.toContain('Could not report');
    // The probe, then the one post.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([...CURL_RETRY.split(' '), '--version']);
    const post = calls[1];
    const data = post.indexOf('-d');
    expect(post.slice(0, data)).toEqual([
      '-sS',
      '--fail-with-body',
      ...retryArgs,
      '-X',
      'POST',
      'https://app.example.test/api/autograde',
      '-H',
      'Content-Type: application/json',
    ]);
    // What curl is handed is one argument, and it is JSON.
    expect(post).toHaveLength(data + 2);
    const body = JSON.parse(post[data + 1]).payload;
    expect(body).toMatchObject({
      classroomSlug: 'cs50',
      repo: 'cs/c1/hw1-alice',
      sha: 'abc',
      run_id: '7',
      run_attempt: '31',
      actor: '',
      token: 'h"mac',
    });
    expect(Object.keys(body.results)).toEqual(['say-hi-0']);
    expect(decode(body.results['say-hi-0'].result)).toBe('pass');
  });

  it('a post that fails is said in the job log, and does not fail the job', () => {
    const yaml = generateGitlabCi(
      [{ name: 't', method: 'COMMAND', run_command: 'true' }],
      reportOptions
    ).replace(/curl -sS[^\n]*-X POST/, 'false -X POST');
    const { code, out } = runScript(yaml);
    expect(code).toBe(0);
    expect(out).toContain('[classmoji] Could not report autograding results to Classmoji');
  });

  it('posts to the callback URL with no credentials when given no token', () => {
    const yaml = generateGitlabCi([{ name: 't', method: 'COMMAND', run_command: 'true' }], {
      triggerUrl: 'https://app.example.test/api/autograde',
      triggerToken: null,
      classroomSlug: 'c1',
      hmacToken: 'abc',
    });
    expect(yaml).toContain("'https://app.example.test/api/autograde'");
    expect(yaml).not.toContain('Authorization');
    expect(yaml).not.toContain('Bearer');
  });
});
