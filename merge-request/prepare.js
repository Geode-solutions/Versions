import * as graphs from "../deploy-ecosystem/graph.js";
import { BASE, OWNER, inspect_checks, inspect_pull_request, is_behind, wait } from "./github.js";

const CHECK_INTERVAL = 30;
// Test PR must show up on a pushed commit within 10 minutes
const CHECK_START_POLLS = 20;
// The base only moves during the update when something is pushed to it outside the queue
const UPDATE_ROUNDS = 3;

const MERGE_WORKFLOWS = { cpp: "cpp-merge-request.yml", web: "web-merge-request.yml" };

const was_started = (step) =>
  step && !["queued", "pending"].includes(step.status) && step.conclusion !== "skipped";

// What an attempt of a run left behind: "deployed", "not deployed", "partially merged",
// or undefined when it changed nothing on next. The step names are the ones of merge-pr.yml
function attempt_state(jobs) {
  const deploy_state = (job) => (job?.conclusion === "success" ? "deployed" : "not deployed");
  const merge = jobs.find((job) => job.name.startsWith("merge-PRs"));
  if (merge) {
    const find_step = (name) => merge.steps?.find((step) => step.name === name);
    // Merged into another branch than next
    if (was_started(find_step("Nothing to deploy"))) {
      return undefined;
    }
    if (merge.conclusion === "success") {
      return deploy_state(jobs.find((job) => job.name === "deploy"));
    }
    // Partial unless known otherwise, e.g. when the job is cancelled during the merges
    return was_started(find_step("Merge")) && !was_started(find_step("Nothing merged"))
      ? "partially merged"
      : undefined;
  }
  const direct = jobs.find((job) => job.name === "deploy-ecosystem");
  return direct?.steps?.length ? deploy_state(direct) : undefined;
}

// Goes back to the previous attempts when the last one changed nothing or is not finished:
// a rerun waiting in the queue does not fix anything yet
async function run_state(github, run) {
  const last = run.status === "completed" ? run.run_attempt : run.run_attempt - 1;
  for (let attempt_number = last; attempt_number > 0; attempt_number--) {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
      owner: OWNER,
      repo: "Versions",
      run_id: run.id,
      attempt_number,
      // GitHub answers 502 when it lists 100 jobs of a rerun of a large run
      per_page: 30,
    });
    const state = attempt_state(jobs);
    if (state) {
      return state;
    }
  }
  return undefined;
}

// The latest run that merged or deployed something decides. Returns why the queue is stopped,
// undefined when it is not. A partial merge only lets its own branch go on, to finish it
export async function find_queue_problem(github, workflow, branch) {
  const list = async (workflow_id) => {
    const { data } = await github.rest.actions.listWorkflowRuns({
      owner: OWNER,
      repo: "Versions",
      workflow_id,
      per_page: 50,
    });
    return data.workflow_runs;
  };
  const [merges, deploys] = await Promise.all([
    list(MERGE_WORKFLOWS[workflow]),
    list("deploy.yml"),
  ]);
  const title = `Deploy ecosystem (${workflow}) - ${BASE}`;
  const runs = [...merges, ...deploys.filter((run) => run.display_title === title)].toSorted(
    (a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at),
  );
  for (const run of runs) {
    const state = await run_state(github, run);
    if (state === "partially merged") {
      return run.display_title.endsWith(` - ${branch}`)
        ? undefined
        : `the last merge request is only partially merged, finish it first: ${run.html_url}`;
    }
    if (state === "not deployed") {
      return `the last deploy failed, rerun its failed jobs first: ${run.html_url}`;
    }
    if (state) {
      return undefined;
    }
  }
  return undefined;
}

// GitHub sometimes transiently answers with an empty list of runs
async function inspect_current_checks(github, repo, sha, sleep) {
  for (let attempt = 1; ; attempt++) {
    const checks = await inspect_checks(github, repo, sha);
    if (checks.started || attempt >= 5) {
      return checks;
    }
    await sleep(2 * attempt);
  }
}

function check_problems(checks) {
  if (!checks.started) {
    return ["PR tests not started"];
  }
  return [...checks.running.map((name) => `"${name}" still running`), ...checks.failed];
}

async function inspect_all(github, repos, branch, sleep) {
  const found = await Promise.all(
    repos.map((repo) => inspect_pull_request(github, repo, branch, sleep)),
  );
  return found.filter(Boolean);
}

function throw_problems(prs) {
  const lines = prs.flatMap((pr) => pr.problems.map((problem) => `${pr.repo}: ${problem}`));
  if (lines.length) {
    throw new Error(lines.join("\n"));
  }
}

// Waits for green PR tests on the head of the branch. Reads the head at each poll:
// the PR tests of some repositories push a commit, which is tested in turn
async function wait_for_checks(github, repo, { branch, base, state, sleep }) {
  let polls = 0;
  let last_sha;
  while (!state.stopped) {
    await sleep(CHECK_INTERVAL);
    const { data } = await github.rest.git.getRef({ owner: OWNER, repo, ref: `heads/${branch}` });
    const { sha } = data.object;
    if (sha !== last_sha) {
      last_sha = sha;
      polls = 0;
    }
    const checks = await inspect_checks(github, repo, sha);
    if (checks.started && !checks.running.length && !checks.failed.length) {
      return;
    }
    if (checks.failed.length) {
      // The head may have moved since it was read, which cancels the run of the previous one
      const { data: now } = await github.rest.git.getRef({
        owner: OWNER,
        repo,
        ref: `heads/${branch}`,
      });
      if (now.object.sha === sha) {
        throw new Error(`${repo}: ${checks.failed.join(", ")} after merging ${base}`);
      }
    }
    polls++;
    if (!checks.started && polls >= CHECK_START_POLLS) {
      throw new Error(`${repo}: PR tests not started after merging ${base}`);
    }
  }
}

async function merge_base(github, repo, branch, base) {
  try {
    await github.rest.repos.merge({
      owner: OWNER,
      repo,
      base: branch,
      head: base,
      commit_message: `Merge branch '${base}' into ${branch}`,
      // A conflict (409) is final
      request: { retries: 0 },
    });
  } catch (error) {
    if (error.status === 409) {
      throw new Error(`${repo}: conflicts with ${base}`);
    }
    throw new Error(`${repo}: cannot merge ${base} into the branch, ${error.message}`);
  }
}

// Every repository above this one, direct or not
function all_upstreams(graph, repo, found = new Set()) {
  for (const upstream of graph[repo] ?? []) {
    if (!found.has(upstream)) {
      found.add(upstream);
      all_upstreams(graph, upstream, found);
    }
  }
  return found;
}

// Merges the base into the outdated branches, upstream repositories first: the PR tests of a
// repository run against the branch releases of its upstream ones. Stops at the first failure
async function update_branches(github, graph, repos, { branch, base, sleep }) {
  const state = { stopped: false };
  const updates = {};
  const update = (repo) => {
    updates[repo] ??= (async () => {
      const upstreams = all_upstreams(graph, repo);
      await Promise.all(repos.filter((other) => upstreams.has(other)).map(update));
      if (state.stopped) {
        return;
      }
      console.log(`${repo}: merging ${base} into ${branch}`);
      await merge_base(github, repo, branch, base);
      await wait_for_checks(github, repo, { branch, base, state, sleep });
      console.log(`${repo}: up to date and tested`);
    })();
    return updates[repo];
  };
  try {
    await Promise.all(repos.map(update));
  } finally {
    state.stopped = true;
  }
}

// One target for the whole branch: the repositories are tested together against it, and a part
// merged into next would be deployed without the rest
function common_base(prs) {
  const [{ base }] = prs;
  if (prs.some((pr) => pr.base !== base)) {
    const targets = prs.map((pr) => `${pr.repo} into ${pr.base}`).join(", ");
    throw new Error(`the pull requests have different targets: ${targets}`);
  }
  return base;
}

// Returns the pull requests to merge, each one pinned to its tested commit
export async function prepare({ github, branch, workflow, repos, force = false, sleep = wait }) {
  if (!force) {
    const problem = await find_queue_problem(github, workflow, branch);
    if (problem) {
      throw new Error(
        `${problem}\nThis merge request left the queue, dispatch it again afterwards. ` +
          "To merge the fix of a deploy, dispatch it from Versions with force",
      );
    }
  }
  const updated = new Set();
  let base;
  try {
    for (let round = 0; ; round++) {
      const prs = await inspect_all(github, repos, branch, sleep);
      if (!prs.length) {
        throw new Error("no open pull request on this branch, maybe already merged");
      }
      await Promise.all(
        prs.map(async (pr) => {
          pr.problems.push(
            ...check_problems(await inspect_current_checks(github, pr.repo, pr.sha, sleep)),
          );
          pr.behind = await is_behind(github, pr.repo, branch, pr.base);
          console.log(
            `${pr.repo}: PR #${pr.number}, ${pr.behind ? `behind ${base}` : "up to date"}, ${pr.problems.join(", ") || "ready"}`,
          );
        }),
      );
      throw_problems(prs);
      base = common_base(prs);
      const behind = prs.filter((pr) => pr.behind).map((pr) => pr.repo);
      if (!behind.length) {
        return prs.map(({ repo, number, sha }) => ({ repo, number, sha, base }));
      }
      if (round >= UPDATE_ROUNDS) {
        throw new Error(`${base} keeps moving, still behind: ${behind.join(", ")}`);
      }
      behind.forEach((repo) => updated.add(repo));
      await update_branches(github, graphs[workflow], behind, { branch, base, sleep });
    }
  } catch (error) {
    if (updated.size) {
      error.message += `\n${base} may have been merged into the branch, pull it: ${[...updated].join(", ")}`;
    }
    throw error;
  }
}
