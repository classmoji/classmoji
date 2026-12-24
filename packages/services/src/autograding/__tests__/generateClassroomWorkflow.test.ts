/**
 * The generated classroom.yml's report step. Issue #391: the step used to end
 * in `|| true`, so a report that could not reach Classmoji left the run green
 * and nobody knew. It now fails the step (visibly) while the check-run stays
 * green for the student.
 */
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CURL_RETRY, generateClassroomWorkflow } from '../generateClassroomWorkflow';

const tests = [{ name: 'Builds', method: 'COMMAND' as const, run_command: 'npm test' }];
const options = {
  triggerUrl: 'https://api.trigger.dev/api/v1/tasks/ingest_autograde_result/trigger',
  triggerToken: 'tr_pat_x',
  classroomSlug: 'cs101',
  hmacToken: 'hmac',
};

describe('generateClassroomWorkflow report step', () => {
  it('reports to the public trigger URL and fails loudly when it cannot', () => {
    const yaml = generateClassroomWorkflow(tests, options);
    expect(yaml).toContain('- name: Report results to Classmoji');
    expect(yaml).toContain(options.triggerUrl);
    expect(yaml).toContain('--fail-with-body');
    expect(yaml).toContain('::error::Could not report autograding results');
    expect(yaml).not.toContain('|| true');
  });

  it('keeps the student check green: the report step may fail on its own', () => {
    const yaml = generateClassroomWorkflow(tests, options);
    const step = yaml.slice(yaml.indexOf('Report results to Classmoji'));
    expect(step).toContain('continue-on-error: true');
  });

  it('omits the report step when there is nothing to report to', () => {
    const yaml = generateClassroomWorkflow(tests, {});
    expect(yaml).not.toContain('Report results to Classmoji');
  });
});

/** The `run:` script of the report step, as Github Actions reads it from the YAML. */
function reportScript(yaml: string): string {
  const doc = parse(yaml) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
  };
  const step = doc.jobs['run-autograding-tests'].steps.find(
    s => s.name === 'Report results to Classmoji'
  );
  if (!step?.run) throw new Error('no report step');
  return step.run;
}

describe('generateClassroomWorkflow: a report that is posted once per run', () => {
  it('retries the post when the answer is lost', () => {
    expect(CURL_RETRY).toBe('--retry 3 --retry-all-errors --retry-max-time 60');
    const run = reportScript(generateClassroomWorkflow(tests, options));
    expect(run).toContain(
      `curl -sS --fail-with-body --retry 3 --retry-all-errors --retry-max-time 60 -X POST "${options.triggerUrl}" `
    );
    // One curl, and it still fails the step when every try failed.
    expect(run.match(/\bcurl\b/g)).toHaveLength(1);
    expect(run).toMatch(/if ! curl [\s\S]*; then\n\s*echo "::error::[^\n]*\n\s*exit 1\n\s*fi/);
  });

  it('says which attempt of the run reports, so a retried post is told from a re-run', () => {
    const run = reportScript(generateClassroomWorkflow(tests, options));
    expect(run).toContain('--arg run_id "${{ github.run_id }}" \\\n');
    expect(run).toContain('--arg run_attempt "${{ github.run_attempt }}" \\\n');
    // jq builds the body: the attempt is in the payload beside the run.
    expect(run).toContain(
      "'{payload: {classroomSlug:$slug, repo:$repo, sha:$sha, run_id:$run_id, run_attempt:$run_attempt, actor:$actor, token:$token, results:$results}}'"
    );
  });
});

describe('generateClassroomWorkflow without a Trigger token', () => {
  it('reports to the given URL with no Authorization header', () => {
    const yaml = generateClassroomWorkflow(
      [{ name: 'passes', method: 'COMMAND', run_command: 'true' }],
      {
        triggerUrl: 'https://app.example.test/api/autograde',
        triggerToken: null,
        classroomSlug: 'c1',
        hmacToken: 'abc',
      }
    );
    expect(yaml).toContain('Report results to Classmoji');
    expect(yaml).toContain('https://app.example.test/api/autograde');
    expect(yaml).not.toContain('Authorization');
  });
});
