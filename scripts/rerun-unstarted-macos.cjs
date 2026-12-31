const WORKFLOW_NAME = 'Nightly desktop app build';
const WORKFLOW_PATH = '.github/workflows/build-desktop-app.yml';
const WORKFLOW_FILE = 'build-desktop-app.yml';
const MAC_JOB_NAME = 'Build lively.next-osx-arm64';
const PUBLISH_JOB_NAME = 'Publish Velopack update feed';
const HOSTED_MACOS_LABELS = new Set(['macos-latest', 'macos-15', 'macos-26']);
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MIN_ACQUISITION_DURATION_MS = 14 * 60 * 1000;
const MAX_ACQUISITION_DURATION_MS = 16 * 60 * 1000;

function skipped (reason) {
  return { retry: false, reason, rerunRequested: false };
}

function evaluateWorkflowRun (workflowRun, repository, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
  const fullName = `${repository.owner}/${repository.repo}`;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');
  if (!workflowRun || workflowRun.name !== WORKFLOW_NAME) return { eligible: false, reason: 'wrong-workflow' };
  if (workflowRun.path !== WORKFLOW_PATH) return { eligible: false, reason: 'wrong-workflow-path' };
  if (workflowRun.event !== 'pull_request') return { eligible: false, reason: 'not-pull-request' };
  if (workflowRun.head_repository?.full_name !== fullName) return { eligible: false, reason: 'fork-or-repository-mismatch' };
  if (!Number.isInteger(workflowRun.run_attempt) || workflowRun.run_attempt < 1) return { eligible: false, reason: 'invalid-attempt' };
  if (workflowRun.run_attempt >= maxAttempts) return { eligible: false, reason: 'attempt-cap' };
  if (!Array.isArray(workflowRun.pull_requests) || workflowRun.pull_requests.length !== 1) {
    return { eligible: false, reason: 'no-unique-pull-request' };
  }
  const pull = workflowRun.pull_requests[0];
  if (!Number.isInteger(pull.number) || pull.number < 1 || pull.head?.sha !== workflowRun.head_sha) {
    return { eligible: false, reason: 'invalid-pull-request-association' };
  }
  return { eligible: true, pullNumber: pull.number };
}

function evaluateAcquisitionRetry ({ workflowRun, currentRun, pullRequest, jobs, repository, maxAttempts = DEFAULT_MAX_ATTEMPTS }) {
  const eligibility = evaluateWorkflowRun(workflowRun, repository, maxAttempts);
  if (!eligibility.eligible) return skipped(eligibility.reason);
  const fullName = `${repository.owner}/${repository.repo}`;
  if (!currentRun || currentRun.id !== workflowRun.id ||
      currentRun.run_attempt !== workflowRun.run_attempt ||
      currentRun.head_sha !== workflowRun.head_sha ||
      currentRun.event !== workflowRun.event || currentRun.status !== 'completed') {
    return skipped('stale-or-duplicate-run');
  }
  if (currentRun.conclusion === 'success') return skipped('run-succeeded');
  if (!pullRequest || pullRequest.number !== eligibility.pullNumber || pullRequest.state !== 'open' ||
      pullRequest.head?.sha !== workflowRun.head_sha || pullRequest.head?.repo?.full_name !== fullName) {
    return skipped('stale-closed-or-changed-pull-request');
  }
  if (!Array.isArray(jobs)) throw new Error('jobs must be an array');
  const attemptJobs = jobs.filter(job => job.run_attempt === workflowRun.run_attempt);
  if (!attemptJobs.length) return skipped('stale-or-duplicate-jobs');
  if (attemptJobs.some(job => job.status !== 'completed')) return skipped('run-not-completed');

  const macJobs = attemptJobs.filter(job => job.name === MAC_JOB_NAME);
  if (macJobs.length !== 1) return skipped('no-unique-macos-job');
  const mac = macJobs[0];
  const labels = Array.isArray(mac.labels) ? mac.labels : [];
  if (labels.includes('self-hosted') || !labels.some(label => HOSTED_MACOS_LABELS.has(label))) {
    return skipped('not-hosted-macos');
  }
  if (mac.conclusion !== 'cancelled' || mac.runner_id !== 0 || Boolean(mac.runner_name) ||
      !Array.isArray(mac.steps) || mac.steps.length !== 0) {
    return skipped('no-acquisition-signature');
  }
  // Hosted macOS acquisition expires after roughly 15 minutes. Do not
  // resurrect a job that a user cancelled immediately or long afterwards.
  const acquisitionDuration = Date.parse(mac.completed_at) - Date.parse(mac.started_at);
  if (!Number.isFinite(acquisitionDuration) ||
      acquisitionDuration < MIN_ACQUISITION_DURATION_MS ||
      acquisitionDuration > MAX_ACQUISITION_DURATION_MS) {
    return skipped('acquisition-duration-mismatch');
  }

  const publishJobs = attemptJobs.filter(job => job.name === PUBLISH_JOB_NAME);
  if (publishJobs.length !== 1) return skipped('publish-not-confirmed-skipped');
  const publish = publishJobs[0];
  if (publish.conclusion !== 'skipped' || !Array.isArray(publish.steps) || publish.steps.length !== 0) {
    return skipped('publish-not-confirmed-skipped');
  }
  const otherFailure = attemptJobs.find(job => job.id !== mac.id && !['success', 'skipped'].includes(job.conclusion));
  if (otherFailure) return skipped(`other-job-${otherFailure.conclusion || 'not-successful'}`);

  return { retry: true, reason: 'acquisition-cancelled', jobId: mac.id, rerunRequested: false };
}

async function rerunUnstartedMacos (github, context, workflowRun, { maxAttempts = DEFAULT_MAX_ATTEMPTS, logger = console } = {}) {
  const repository = context.repo;
  const eligibility = evaluateWorkflowRun(workflowRun, repository, maxAttempts);
  if (!eligibility.eligible) {
    const result = skipped(eligibility.reason);
    logger.log(`Not retrying workflow run ${workflowRun?.id || '(unknown)'}: ${result.reason}`);
    return result;
  }

  const [currentRunResponse, pullResponse] = await Promise.all([
    github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', {
      ...repository, run_id: workflowRun.id
    }),
    github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      ...repository, pull_number: eligibility.pullNumber
    })
  ]);
  const jobs = await github.paginate('GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs', {
    ...repository, run_id: workflowRun.id, per_page: 100, filter: 'all'
  });
  const evaluation = evaluateAcquisitionRetry({
    workflowRun,
    currentRun: currentRunResponse.data,
    pullRequest: pullResponse.data,
    jobs,
    repository,
    maxAttempts
  });
  if (evaluation.retry) {
    await github.request('POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun', {
      ...repository, job_id: evaluation.jobId
    });
    evaluation.rerunRequested = true;
  }
  logger.log(`${evaluation.rerunRequested ? 'Requested retry for' : 'Not retrying'} workflow run ${workflowRun.id}: ${evaluation.reason}`);
  return evaluation;
}

async function rerunRecentUnstartedMacos (github, context, {
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  now = Date.now(),
  logger = console
} = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error('maxAgeMs must be a non-negative number');
  }
  if (!Number.isFinite(now)) {
    throw new Error('now must be a finite timestamp in milliseconds');
  }

  const response = await github.request(
    'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs',
    {
      ...context.repo,
      workflow_id: WORKFLOW_FILE,
      event: 'pull_request',
      status: 'completed',
      per_page: 50
    }
  );
  const runs = response.data && response.data.workflow_runs;
  if (!Array.isArray(runs)) {
    throw new Error('Workflow runs response did not contain a workflow_runs array');
  }

  const recentRuns = runs
    .filter(workflowRun => {
      const updatedAt = Date.parse(workflowRun.updated_at);
      const age = now - updatedAt;
      return Number.isFinite(updatedAt) && age >= 0 && age <= maxAgeMs;
    })
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));

  for (const workflowRun of recentRuns) {
    const result = await rerunUnstartedMacos(github, context, workflowRun, {
      maxAttempts,
      logger
    });
    if (result.rerunRequested) return { ...result, runId: workflowRun.id };
  }

  const result = skipped('no-eligible-recent-run');
  logger.log(
    `No eligible unstarted macOS job in ${recentRuns.length} recent completed PR runs; ` +
    'no rerun requested.'
  );
  return result;
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_ATTEMPTS,
  HOSTED_MACOS_LABELS,
  MAX_ACQUISITION_DURATION_MS,
  MIN_ACQUISITION_DURATION_MS,
  MAC_JOB_NAME,
  PUBLISH_JOB_NAME,
  WORKFLOW_FILE,
  WORKFLOW_NAME,
  WORKFLOW_PATH,
  evaluateAcquisitionRetry,
  evaluateWorkflowRun,
  rerunRecentUnstartedMacos,
  rerunUnstartedMacos
};
