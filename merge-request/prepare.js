import * as graphs from "../deploy-ecosystem/graph.js";
import {
  BASE,
  OWNER,
  inspect_checks,
  inspect_pull_request,
  is_behind,
  wait,
} from "./github.js";

const CHECK_INTERVAL = 30;
// Test PR must show up on a pushed commit within 10 minutes
const CHECK_START_POLLS = 20;
// next only moves during the update when something is pushed to it outside the queue
const UPDATE_ROUNDS = 3;

const MERGE_WORKFLOWS = { cpp: "cpp-merge-request.yml", web: "web-merge-request.yml" };

const deploy_state = (conclusion) => (conclusion === "success" ? "success" : "failure");

// Deploy result of a finished run, undefined when it had nothing to deploy
function run_deploy_state(jobs) {
  const deploy = jobs.find((job) => job.name === "deploy");
  const merge = jobs.find((job) => job.name.startsWith("merge-PRs"));
  if (merge) {
    // Merged but not deployed counts as a failure, whatever stopped the deploy
    return merge.conclusion === "success" ? deploy_state(deploy?.conclusion) : undefined;
  }
  const direct = jobs.find((job) => job.name === "deploy-ecosystem");
  return direct?.steps?.length ? deploy_state(direct.conclusion) : undefined;
}

// Latest deploy of next, launched by a merge request or by deploy.yml.
// Returns undefined if it succeeded, its URL otherwise
export async function find_failed_deploy(github, workflow) {
  const list = async (workflow_id) => {
    const { data } = await github.rest.actions.listWorkflowRuns({
      owner: OWNER,
      repo: "Versions",
      workflow_id,
      status: "completed",
      per_page: 50,
    });
    return data.workflow_runs;
  };
  const [merges, deploys] = await Promise.all([list(MERGE_WORKFLOWS[workflow]), list("deploy.yml")]);
  const title = `Deploy ecosystem (${workflow}) - ${BASE}`;
  const runs = [...merges, ...deploys.filter((run) => run.display_title === title)].toSorted(
    (a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at),
  );
  for (const run of runs) {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
      owner: OWNER,
      repo: "Versions",
      run_id: run.id,
      filter: "latest",
      per_page: 100,
    });
    const state = run_deploy_state(jobs);
    if (state) {
      return state === "success" ? undefined : run.html_url;
    }
  }
  return undefined;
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
async function wait_for_checks(github, repo, branch, state, sleep) {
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
        throw new Error(`${repo}: ${checks.failed.join(", ")} after merging ${BASE}`);
      }
    }
    polls++;
    if (!checks.started && polls >= CHECK_START_POLLS) {
      throw new Error(`${repo}: PR tests not started after merging ${BASE}`);
    }
  }
}

async function merge_base(github, repo, branch) {
  try {
    await github.rest.repos.merge({
      owner: OWNER,
      repo,
      base: branch,
      head: BASE,
      commit_message: `Merge branch '${BASE}' into ${branch}`,
      // A conflict (409) is final
      request: { retries: 0 },
    });
  } catch (error) {
    if (error.status === 409) {
      throw new Error(`${repo}: conflicts with ${BASE}`);
    }
    throw new Error(`${repo}: cannot merge ${BASE} into the branch, ${error.message}`);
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

// Merges next into the outdated branches, upstream repositories first: the PR tests of a
// repository run against the branch releases of its upstream ones. Stops at the first failure
export async function update_branches(github, graph, repos, branch, sleep = wait) {
  const state = { stopped: false };
  const updates = {};
  const update = (repo) => {
    updates[repo] ??= (async () => {
      const upstreams = all_upstreams(graph, repo);
      await Promise.all(repos.filter((other) => upstreams.has(other)).map(update));
      if (state.stopped) {
        return;
      }
      console.log(`${repo}: merging ${BASE} into ${branch}`);
      await merge_base(github, repo, branch);
      await wait_for_checks(github, repo, branch, state, sleep);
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

// Returns the pull requests to merge, each one pinned to its tested commit
export async function prepare({ github, branch, workflow, repos, force = false, sleep = wait }) {
  if (!force) {
    const failed_deploy = await find_failed_deploy(github, workflow);
    if (failed_deploy) {
      throw new Error(
        `the last deploy failed, the queue is stopped until a deploy succeeds: ${failed_deploy}\n` +
          "Rerun its failed jobs, or dispatch the merge request from Versions with force to merge the fix",
      );
    }
  }
  const updated = new Set();
  try {
    for (let round = 0; ; round++) {
      const prs = await inspect_all(github, repos, branch, sleep);
      if (!prs.length) {
        throw new Error("no open pull request on this branch, maybe already merged");
      }
      await Promise.all(
        prs.map(async (pr) => {
          pr.problems.push(...check_problems(await inspect_checks(github, pr.repo, pr.sha)));
          pr.behind = await is_behind(github, pr.repo, branch);
          console.log(
            `${pr.repo}: PR #${pr.number}, ${pr.behind ? `behind ${BASE}` : "up to date"}, ${pr.problems.join(", ") || "ready"}`,
          );
        }),
      );
      throw_problems(prs);
      const behind = prs.filter((pr) => pr.behind).map((pr) => pr.repo);
      if (!behind.length) {
        return prs.map(({ repo, number, sha }) => ({ repo, number, sha }));
      }
      if (round >= UPDATE_ROUNDS) {
        throw new Error(`${BASE} keeps moving, still behind: ${behind.join(", ")}`);
      }
      behind.forEach((repo) => updated.add(repo));
      await update_branches(github, graphs[workflow], behind, branch, sleep);
    }
  } catch (error) {
    if (updated.size) {
      error.message += `\n${BASE} may have been merged into the branch, pull it: ${[...updated].join(", ")}`;
    }
    throw error;
  }
}
