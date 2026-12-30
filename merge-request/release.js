import { BASE, OWNER, is_behind } from "./github.js";
import { find_queue_problem } from "./prepare.js";

// When the last nightly tests of a repository started to read next: once they have waited for the
// merge request in progress. A rerun of the tests counts, its jobs have new dates
async function tests_start(github, repo) {
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner: OWNER,
    repo,
    workflow_id: "schedule.yml",
    branch: "master",
    per_page: 20,
  });
  const [run] = data.workflow_runs
    .filter((candidate) => candidate.status === "completed")
    .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  if (run?.conclusion !== "success") {
    throw new Error(`the last nightly tests are not green: ${run?.html_url}`);
  }
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    owner: OWNER,
    repo,
    run_id: run.id,
    filter: "latest",
    // GitHub answers 502 when it lists 100 jobs of a rerun of a large run
    per_page: 30,
  });
  const job = jobs.find(({ name }) => name.endsWith("wait-ecosystem"));
  return Date.parse(job?.completed_at ?? run.run_started_at);
}

// Whether next has changes that the nightly tests did not see, generated files excepted
async function has_untested_changes(github, repo) {
  const start = await tests_start(github, repo);
  const pushes = await github.paginate(github.rest.repos.listActivities, {
    owner: OWNER,
    repo,
    ref: `refs/heads/${BASE}`,
    time_period: "week",
    per_page: 100,
  });
  const [first] = pushes
    .filter((push) => Date.parse(push.timestamp) >= start)
    .toSorted((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return first ? is_behind(github, repo, first.before) : false;
}

// To run inside the queue: no merge request can change next between this check and the release
export async function check_release({ github, workflow, repos }) {
  const queue_problem = await find_queue_problem(github, workflow);
  const problems = await Promise.all(
    repos.map(async (repo) => {
      try {
        return (await has_untested_changes(github, repo))
          ? [`${repo}: next changed since the nightly tests`]
          : [];
      } catch (error) {
        return [`${repo}: ${error.message}`];
      }
    }),
  );
  const lines = [...(queue_problem ? [queue_problem] : []), ...problems.flat()];
  if (lines.length) {
    throw new Error(`nothing released\n${lines.join("\n")}`);
  }
}
