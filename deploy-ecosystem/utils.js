const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

// Polling delays: each one is paid at every level of the dependency graph
const RUN_STATUS_INTERVAL = 15;
const RUN_DISCOVERY_INTERVAL = 3;
const RUN_DISCOVERY_RETRIES = 60;
const RUN_INFRA_RETRIES = 2;
const RUN_STARTUP_RETRIES = 2;
const DISPATCH_RETRIES = 3;
const DISPATCH_CHECK_RETRIES = 10;

// A job failing in "Set up job" (or before any step) is a GitHub infrastructure
// error, e.g. a transient codeload failure while downloading an action
async function has_infra_failure(octokit, owner, repo, run_id) {
  const jobs = await octokit.paginate(octokit.actions.listJobsForWorkflowRun, {
    owner,
    repo,
    run_id,
    filter: "latest",
    per_page: 100,
  });
  const failed_jobs = jobs.filter((job) => job.conclusion === "failure");
  return (
    failed_jobs.length != 0 &&
    failed_jobs.every(
      (job) =>
        !job.steps ||
        job.steps.length == 0 ||
        job.steps.some((step) => step.name === "Set up job" && step.conclusion === "failure"),
    )
  );
}

// Prepare deploy only goes past its semantic-release dry run when a new release
// is due: when all other jobs were skipped, Deploy would not release either
async function has_new_release(octokit, owner, repo, run_id) {
  const jobs = await octokit.paginate(octokit.actions.listJobsForWorkflowRun, {
    owner,
    repo,
    run_id,
    filter: "latest",
    per_page: 100,
  });
  return jobs.some((job) => !job.name.endsWith("semantic-release") && job.conclusion !== "skipped");
}

// Returns the conclusion of the run, after rerunning infrastructure failures
async function wait_for_run_conclusion(octokit, owner, repo, run_id) {
  for (let attempt = 0; ; attempt++) {
    const conclusion = await wait_for_run_completed(octokit, owner, repo, run_id);
    if (
      conclusion !== "failure" ||
      attempt >= RUN_INFRA_RETRIES ||
      !(await has_infra_failure(octokit, owner, repo, run_id))
    ) {
      return conclusion;
    }
    console.log(`Rerun ${repo} ${run_id}: infrastructure failure`);
    await octokit.actions.reRunWorkflowFailedJobs({ owner, repo, run_id });
    await sleep(RUN_STATUS_INTERVAL);
  }
}

async function wait_for_run_completed(octokit, owner, repo, run_id) {
  while (true) {
    const response = await octokit.actions.getWorkflowRun({
      owner,
      repo,
      run_id,
    });
    const { status, conclusion } = response.data;
    console.log(`Status ${repo} ${run_id}: ${status} - ${conclusion}`);
    if (status === "completed") {
      return conclusion;
    }
    await sleep(RUN_STATUS_INTERVAL);
  }
}

async function find_run(octokit, owner, repo, workflow_id, trigger_time, retries) {
  for (let retry = 0; retry < retries; retry++) {
    await sleep(RUN_DISCOVERY_INTERVAL);
    const response = await octokit.actions.listWorkflowRuns({
      owner,
      repo,
      workflow_id,
      event: "workflow_dispatch",
    });
    const runs = response.data.workflow_runs.filter(
      (run) => new Date(run.created_at) >= trigger_time,
    );
    if (runs.length != 0) {
      return runs[0].id;
    }
    console.log(`${repo}::${workflow_id} retry ${retry}`);
  }
  return 0;
}

// GitHub API transiently answers 5xx to a dispatch that may still have created
// the run: only dispatch again when no run shows up
async function dispatch_workflow(octokit, owner, repo, workflow_id, ref, trigger_time) {
  for (let attempt = 1; ; attempt++) {
    console.log(`Dispatch ${repo}::${workflow_id}`);
    try {
      await octokit.actions.createWorkflowDispatch({
        owner,
        repo,
        workflow_id,
        ref,
      });
      return 0;
    } catch (error) {
      const transient = !error.status || error.status >= 500 || error.status === 429;
      if (!transient || attempt >= DISPATCH_RETRIES) {
        throw error;
      }
      console.log(
        `${repo}::${workflow_id} dispatch failed (${error.status || error.message}), checking for a run... (${attempt}/${DISPATCH_RETRIES})`,
      );
      const run_id = await find_run(
        octokit,
        owner,
        repo,
        workflow_id,
        trigger_time,
        DISPATCH_CHECK_RETRIES,
      );
      if (run_id != 0) {
        return run_id;
      }
    }
  }
}

async function launch_workflow(octokit, owner, repo, workflow_id, ref) {
  try {
    // created_at has a one second resolution
    const trigger_time = Math.floor(Date.now() / 1000) * 1000;
    let run_id = await dispatch_workflow(octokit, owner, repo, workflow_id, ref, trigger_time);
    if (run_id == 0) {
      run_id = await find_run(
        octokit,
        owner,
        repo,
        workflow_id,
        trigger_time,
        RUN_DISCOVERY_RETRIES,
      );
    }
    if (run_id == 0) {
      throw new Error(`${repo}::${workflow_id} run not found`);
    }
    console.log(`Run ${repo}::${workflow_id} id: ${run_id}`);
    return run_id;
  } catch (error) {
    throw new Error(`${repo}::${workflow_id}: ${error.message}`);
  }
}

// A run ending in startup_failure has no jobs (GitHub could not start the
// workflow): rerunning its failed jobs does nothing, dispatch a new run instead
async function run_workflow(octokit, owner, repo, workflow_id, ref) {
  for (let attempt = 0; ; attempt++) {
    const run_id = await launch_workflow(octokit, owner, repo, workflow_id, ref);
    const conclusion = await wait_for_run_conclusion(octokit, owner, repo, run_id);
    if (conclusion === "success") {
      return run_id;
    }
    if (conclusion !== "startup_failure" || attempt >= RUN_STARTUP_RETRIES) {
      return 0;
    }
    console.log(
      `Dispatch ${repo}::${workflow_id} again: run ${run_id} failed to start (${attempt + 1}/${RUN_STARTUP_RETRIES})`,
    );
    await sleep(RUN_STATUS_INTERVAL);
  }
}

// A Deploy run dispatched by an earlier, since cancelled, ecosystem run may
// still be uploading the assets of the release: wait for it, or downstream
// repositories pick up a release with only part of its assets
async function wait_for_running_deploy(octokit, owner, repo, ref) {
  const response = await octokit.actions.listWorkflowRuns({
    owner,
    repo,
    workflow_id: "deploy.yml",
    branch: ref,
  });
  // No `status` query filter: its index can stay stale while the unfiltered
  // list is up to date
  const runs = response.data.workflow_runs.filter((run) => run.status !== "completed");
  for (const run of runs) {
    console.log(`Wait for ${repo}::deploy.yml run ${run.id}: ${run.status}`);
    if ((await wait_for_run_conclusion(octokit, owner, repo, run.id)) !== "success") {
      return false;
    }
  }
  return true;
}

export default async function deploy_repository(octokit, owner, repo, ref) {
  const prepare_id = await run_workflow(octokit, owner, repo, "prepare_deploy.yml", ref);
  if (prepare_id == 0) {
    throw new Error(`${repo} failed to prepare deploy`);
  }
  if (!(await has_new_release(octokit, owner, repo, prepare_id))) {
    if (!(await wait_for_running_deploy(octokit, owner, repo, ref))) {
      throw new Error(`${repo} failed to deploy`);
    }
    console.log(`Skip ${repo}::deploy.yml: no new release`);
    return;
  }
  if ((await run_workflow(octokit, owner, repo, "deploy.yml", ref)) == 0) {
    throw new Error(`${repo} failed to deploy`);
  }
}
