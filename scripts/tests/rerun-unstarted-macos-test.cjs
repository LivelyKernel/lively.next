const assert = require('node:assert/strict');
const {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_ATTEMPTS,
  MAX_ACQUISITION_DURATION_MS,
  MIN_ACQUISITION_DURATION_MS,
  MAC_JOB_NAME,
  PUBLISH_JOB_NAME,
  WORKFLOW_FILE,
  WORKFLOW_NAME,
  WORKFLOW_PATH,
  evaluateAcquisitionRetry,
  rerunRecentUnstartedMacos,
  rerunUnstartedMacos
} = require('../rerun-unstarted-macos.cjs');

const REPOSITORY = { owner: 'LivelyKernel', repo: 'lively.next' };
const FULL_NAME = 'LivelyKernel/lively.next';
const RUN_ID = 52776288139;
const HEAD_SHA = 'b850cfa62ade807087b931c1caa35b9f6f92fe5b';
const MAC_JOB_ID = 163353651055;
const NOW = Date.parse('2026-12-30T16:30:00Z');
const LIST_RUNS_ROUTE = 'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs';
const GET_RUN_ROUTE = 'GET /repos/{owner}/{repo}/actions/runs/{run_id}';
const JOBS_ROUTE = 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs';
const RERUN_ROUTE = 'POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun';

function job (id, name, conclusion, overrides = {}) {
  return {
    id, name, conclusion, run_attempt: 1, status: 'completed',
    runner_id: conclusion === 'skipped' ? null : 1000,
    runner_name: conclusion === 'skipped' ? null : 'GitHub Actions 1000',
    labels: ['ubuntu-latest'], steps: conclusion === 'skipped' ? [] : [{}], ...overrides
  };
}

function fixture () {
  const workflowRun = {
    id: RUN_ID,
    name: WORKFLOW_NAME,
    path: WORKFLOW_PATH,
    event: 'pull_request',
    head_repository: { full_name: FULL_NAME },
    head_sha: HEAD_SHA,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
    updated_at: '2026-12-30T16:26:42Z',
    pull_requests: [{ number: 1898, head: { sha: HEAD_SHA } }]
  };
  return {
    repository: REPOSITORY,
    workflowRun,
    currentRun: {
      id: RUN_ID,
      event: 'pull_request',
      head_sha: HEAD_SHA,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'failure'
    },
    pullRequest: {
      number: 1898,
      state: 'open',
      head: { sha: HEAD_SHA, repo: { full_name: FULL_NAME } }
    },
    jobs: [
      job(1, 'Desktop update metadata', 'success'),
      job(2, 'Build lively.next-linux-x64', 'success'),
      job(3, 'Build lively.next-win-x64', 'success'),
      job(MAC_JOB_ID, MAC_JOB_NAME, 'cancelled', {
        runner_id: 0, runner_name: '', labels: ['macos-15'], steps: [],
        started_at: '2026-12-30T15:03:22Z', completed_at: '2026-12-30T15:18:24Z'
      }),
      job(4, 'Package lively.next-win-x64 Velopack', 'success', { labels: ['windows-latest'] }),
      job(5, PUBLISH_JOB_NAME, 'skipped')
    ]
  };
}

function evaluate (mutate = () => {}) {
  const data = fixture();
  mutate(data);
  return evaluateAcquisitionRetry(data);
}

function mockGithub (data) {
  const calls = [];
  const github = {
    async request (route, parameters) {
      calls.push({ type: 'request', route, parameters });
      if (route === LIST_RUNS_ROUTE) {
        if (data.listRunsError) throw data.listRunsError;
        return { data: { workflow_runs: data.recentRuns || [data.workflowRun] } };
      }
      if (route === GET_RUN_ROUTE) {
        if (data.getRunError) throw data.getRunError;
        return { data: data.currentRun };
      }
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: data.pullRequest };
      if (route === RERUN_ROUTE) return { data: {} };
      throw new Error(`Unexpected route: ${route}`);
    },
    async paginate (route, parameters) {
      calls.push({ type: 'paginate', route, parameters });
      if (route !== JOBS_ROUTE) throw new Error(`Unexpected paginate route: ${route}`);
      return data.jobs;
    }
  };
  return { calls, github };
}

async function test () {
  assert.equal(DEFAULT_MAX_ATTEMPTS, 4);
  assert.equal(DEFAULT_MAX_AGE_MS, 6 * 60 * 60 * 1000);
  assert.equal(MIN_ACQUISITION_DURATION_MS, 14 * 60 * 1000);
  assert.equal(MAX_ACQUISITION_DURATION_MS, 16 * 60 * 1000);
  assert.equal(WORKFLOW_FILE, 'build-desktop-app.yml');
  assert.deepEqual(evaluate(), {
    retry: true, reason: 'acquisition-cancelled', jobId: MAC_JOB_ID, rerunRequested: false
  });
  assert.equal(evaluate(data => { data.jobs.find(job => job.id === MAC_JOB_ID).labels = ['macos-latest']; }).retry, true);
  assert.equal(evaluate(data => { data.jobs.find(job => job.id === MAC_JOB_ID).labels = ['macos-26']; }).retry, true);

  assert.equal(evaluate(data => { data.workflowRun.event = 'push'; data.currentRun.event = 'push'; }).reason, 'not-pull-request');
  assert.equal(evaluate(data => { data.workflowRun.path = '.github/workflows/untrusted.yml'; }).reason, 'wrong-workflow-path');
  assert.equal(evaluate(data => { data.workflowRun.head_repository.full_name = 'fork/lively.next'; }).reason, 'fork-or-repository-mismatch');
  assert.equal(evaluate(data => { data.workflowRun.pull_requests = []; }).reason, 'no-unique-pull-request');
  assert.equal(evaluate(data => {
    data.workflowRun.run_attempt = DEFAULT_MAX_ATTEMPTS;
    data.currentRun.run_attempt = DEFAULT_MAX_ATTEMPTS;
    for (const item of data.jobs) item.run_attempt = DEFAULT_MAX_ATTEMPTS;
  }).reason, 'attempt-cap');
  assert.equal(evaluate(data => { data.currentRun.run_attempt = 2; }).reason, 'stale-or-duplicate-run');
  assert.equal(evaluate(data => { data.currentRun.head_sha = 'new-head'; }).reason, 'stale-or-duplicate-run');
  assert.equal(evaluate(data => { data.pullRequest.head.sha = 'new-head'; }).reason, 'stale-closed-or-changed-pull-request');
  assert.equal(evaluate(data => { data.pullRequest.state = 'closed'; }).reason, 'stale-closed-or-changed-pull-request');
  assert.equal(evaluate(data => { data.pullRequest.head.repo.full_name = 'fork/lively.next'; }).reason, 'stale-closed-or-changed-pull-request');
  assert.equal(evaluate(data => { for (const item of data.jobs) item.run_attempt = 2; }).reason, 'stale-or-duplicate-jobs');
  assert.equal(evaluate(data => { data.jobs.find(job => job.id === 2).status = 'in_progress'; }).reason, 'run-not-completed');

  assert.equal(evaluate(data => {
    Object.assign(data.jobs.find(job => job.id === MAC_JOB_ID), {
      conclusion: 'failure', runner_id: 1000, runner_name: 'GitHub Actions 1000', steps: [{}]
    });
  }).reason, 'no-acquisition-signature');
  assert.equal(evaluate(data => {
    Object.assign(data.jobs.find(job => job.id === MAC_JOB_ID), {
      started_at: '2026-12-30T15:03:22Z', completed_at: '2026-12-30T15:04:22Z'
    });
  }).reason, 'acquisition-duration-mismatch');
  assert.equal(evaluate(data => {
    Object.assign(data.jobs.find(job => job.id === MAC_JOB_ID), {
      started_at: '2026-12-30T15:03:22Z', completed_at: '2026-12-30T15:20:22Z'
    });
  }).reason, 'acquisition-duration-mismatch');
  assert.equal(evaluate(data => {
    const mac = data.jobs.find(job => job.id === MAC_JOB_ID);
    delete mac.started_at;
    delete mac.completed_at;
  }).reason, 'acquisition-duration-mismatch');
  assert.equal(evaluate(data => {
    data.jobs.find(job => job.id === MAC_JOB_ID).labels = ['self-hosted', 'macos-15'];
  }).reason, 'not-hosted-macos');
  assert.equal(evaluate(data => {
    data.jobs.push(job(MAC_JOB_ID + 1, MAC_JOB_NAME, 'cancelled', {
      runner_id: 0, runner_name: '', labels: ['macos-15'], steps: []
    }));
  }).reason, 'no-unique-macos-job');
  assert.equal(evaluate(data => { data.jobs.find(job => job.id === 2).conclusion = 'failure'; }).reason, 'other-job-failure');
  assert.equal(evaluate(data => { data.jobs.find(job => job.id === 4).conclusion = 'cancelled'; }).reason, 'other-job-cancelled');
  assert.equal(evaluate(data => { data.jobs.find(job => job.name === PUBLISH_JOB_NAME).conclusion = 'success'; }).reason, 'publish-not-confirmed-skipped');
  assert.equal(evaluate(data => { data.jobs = data.jobs.filter(job => job.name !== PUBLISH_JOB_NAME); }).reason, 'publish-not-confirmed-skipped');

  {
    // filter=all includes prior attempts. Carried-over jobs receive new IDs
    // and the current run_attempt, while retaining their original timestamps.
    const data = fixture();
    const attemptOneJobs = data.jobs;
    data.workflowRun.run_attempt = 2;
    data.currentRun.run_attempt = 2;
    const attemptTwoJobs = attemptOneJobs.map(item => ({
      ...item, id: item.id + 10000, run_attempt: 2
    }));
    data.jobs = [...attemptOneJobs, ...attemptTwoJobs];
    const result = evaluateAcquisitionRetry(data);
    assert.equal(result.retry, true);
    assert.equal(result.jobId, MAC_JOB_ID + 10000);
  }

  {
    const data = fixture();
    const { calls, github } = mockGithub(data);
    const result = await rerunUnstartedMacos(github, { repo: REPOSITORY }, data.workflowRun, { logger: { log () {} } });
    assert.equal(result.retry, true);
    assert.equal(result.rerunRequested, true);
    const rerun = calls.find(call => call.route === RERUN_ROUTE);
    assert.ok(rerun, 'eligible acquisition failure must request exactly one job rerun');
    assert.equal(rerun.parameters.job_id, MAC_JOB_ID);
    assert.equal(calls.filter(call => call.route?.startsWith('POST ')).length, 1);
    const jobsCall = calls.find(call => call.type === 'paginate');
    assert.equal(jobsCall.route, JOBS_ROUTE);
    assert.equal(jobsCall.parameters.per_page, 100);
    assert.equal(jobsCall.parameters.filter, 'all');
  }

  for (const [reason, mutate] of [
    ['stale-closed-or-changed-pull-request', data => { data.pullRequest.head.sha = 'new-head'; }],
    ['no-acquisition-signature', data => {
      Object.assign(data.jobs.find(job => job.id === MAC_JOB_ID), {
        conclusion: 'failure', runner_id: 1000, runner_name: 'GitHub Actions 1000', steps: [{}]
      });
    }],
    ['acquisition-duration-mismatch', data => {
      Object.assign(data.jobs.find(job => job.id === MAC_JOB_ID), {
        started_at: '2026-12-30T15:03:22Z', completed_at: '2026-12-30T15:04:22Z'
      });
    }],
    ['publish-not-confirmed-skipped', data => {
      data.jobs.find(job => job.name === PUBLISH_JOB_NAME).conclusion = 'success';
    }]
  ]) {
    const data = fixture();
    mutate(data);
    const { calls, github } = mockGithub(data);
    const result = await rerunUnstartedMacos(github, { repo: REPOSITORY }, data.workflowRun, { logger: { log () {} } });
    assert.equal(result.reason, reason);
    assert.equal(calls.some(call => call.route?.startsWith('POST ')), false, `${reason} must never be rerun`);
  }

  {
    const data = fixture();
    data.workflowRun.run_attempt = DEFAULT_MAX_ATTEMPTS;
    const { calls, github } = mockGithub(data);
    const result = await rerunUnstartedMacos(github, { repo: REPOSITORY }, data.workflowRun, { logger: { log () {} } });
    assert.equal(result.reason, 'attempt-cap');
    assert.equal(calls.length, 0, 'attempt-cap must not call the API');
  }

  {
    const data = fixture();
    data.getRunError = new Error('API unavailable');
    const { calls, github } = mockGithub(data);
    await assert.rejects(rerunUnstartedMacos(github, { repo: REPOSITORY }, data.workflowRun, { logger: { log () {} } }), /API unavailable/);
    assert.equal(calls.some(call => call.route?.startsWith('POST ')), false, 'API errors must not trigger a rerun');
  }

  {
    const data = fixture();
    data.workflowRun.updated_at = new Date(NOW - DEFAULT_MAX_AGE_MS - 1000).toISOString();
    const { calls, github } = mockGithub(data);
    const result = await rerunRecentUnstartedMacos(github, { repo: REPOSITORY }, {
      now: NOW, logger: { log () {} }
    });
    assert.equal(result.reason, 'no-eligible-recent-run');
    assert.equal(calls.length, 1, 'old runs must be filtered before fetching run details');
    assert.equal(calls[0].route, LIST_RUNS_ROUTE);
    assert.equal(calls.some(call => call.route?.startsWith('POST ')), false);
  }

  {
    const data = fixture();
    const olderRun = { ...data.workflowRun, id: RUN_ID + 1, updated_at: '2026-12-30T16:20:00Z' };
    data.workflowRun.updated_at = '2026-12-30T16:29:00Z';
    data.recentRuns = [olderRun, data.workflowRun];
    const { calls, github } = mockGithub(data);
    const result = await rerunRecentUnstartedMacos(github, { repo: REPOSITORY }, {
      now: NOW, logger: { log () {} }
    });
    assert.equal(result.rerunRequested, true);
    assert.equal(result.runId, RUN_ID);
    const list = calls.find(call => call.route === LIST_RUNS_ROUTE);
    assert.equal(list.parameters.workflow_id, WORKFLOW_FILE);
    assert.equal(list.parameters.event, 'pull_request');
    assert.equal(list.parameters.status, 'completed');
    assert.equal(list.parameters.per_page, 50);
    assert.equal(calls.filter(call => call.route === GET_RUN_ROUTE).length, 1,
      'a successful retry must stop the invocation before evaluating another run');
    assert.equal(calls.filter(call => call.route === RERUN_ROUTE).length, 1,
      'one invocation must request at most one rerun');
  }

  {
    const data = fixture();
    data.listRunsError = new Error('list unavailable');
    const { calls, github } = mockGithub(data);
    await assert.rejects(rerunRecentUnstartedMacos(github, { repo: REPOSITORY }, {
      now: NOW, logger: { log () {} }
    }), /list unavailable/);
    assert.equal(calls.some(call => call.route?.startsWith('POST ')), false);
  }

  console.log('macOS acquisition retry safety regressions passed.');
}

test().catch(error => { console.error(error); process.exitCode = 1; });
