// In-memory GitHub: only what the merge request scripts call

export const no_sleep = () => new Promise((resolve) => setImmediate(resolve));

const http_error = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

export const test_run = (status, conclusion) => [
  { workflow_id: 1, name: "Test PR", status, conclusion, created_at: "1" },
];

function fake_pulls(repos, calls) {
  return {
    list: async ({ repo }) => {
      const pr = repos[repo];
      return {
        data:
          pr && !pr.merged && !pr.closed
            ? [{ number: pr.number ?? 1, head: { ref: "feat/a" }, base: { ref: pr.base ?? "next" } }]
            : [],
      };
    },
    get: async ({ repo }) => {
      const pr = repos[repo];
      return {
        data: {
          number: pr.number ?? 1,
          draft: pr.draft ?? false,
          merged: pr.merged ?? false,
          mergeable: Array.isArray(pr.mergeable) ? pr.mergeable.shift() : (pr.mergeable ?? true),
          base: { ref: pr.base ?? "next" },
          head: { ref: "feat/a", sha: pr.sha },
        },
      };
    },
    listReviews: async ({ repo }) =>
      repos[repo].reviews ?? [{ state: "APPROVED", user: { login: "reviewer" } }],
    merge: async ({ repo, sha }) => {
      calls.push(`merge ${repo} ${sha}`);
      const pr = repos[repo];
      if (pr.merge_error) {
        pr.merged = pr.merged_anyway ?? false;
        throw http_error(pr.merge_error);
      }
      pr.merged = true;
    },
  };
}

function fake_repos(repos, calls) {
  return {
    getBranchProtection: async ({ repo, branch }) => {
      calls.push(`protection ${repo} ${branch}`);
      if (!repos[repo].protection) {
        throw http_error(404);
      }
      return { data: repos[repo].protection };
    },
    compareCommitsWithBasehead: async ({ repo, basehead }) => {
      calls.push(`compare ${repo} ${basehead}`);
      return {
        data: { files: (repos[repo].behind_files ?? []).map((filename) => ({ filename })) },
      };
    },
    merge: async ({ repo, head }) => {
      calls.push(head === "next" ? `update ${repo}` : `update ${repo} from ${head}`);
      const pr = repos[repo];
      if (pr.update_error) {
        throw http_error(pr.update_error);
      }
      pr.sha = `${pr.sha}+${head}`;
      pr.behind_files = [];
      pr.checks = pr.checks_after ?? pr.checks;
    },
    listActivities: async ({ repo }) => repos[repo].pushes ?? [],
    getReleaseByTag: async () => {
      throw http_error(404);
    },
  };
}

// repos: { name: { sha, number, draft, base, mergeable, reviews, checks, behind_files, ... } }
// runs: { workflow file: runs of Versions }, jobs: { run id: jobs }
export function fake_github({ repos = {}, runs = {}, jobs = {} } = {}) {
  const calls = [];
  const rest = {
    pulls: fake_pulls(repos, calls),
    repos: fake_repos(repos, calls),
    git: {
      getRef: async ({ repo }) => ({ data: { object: { sha: repos[repo].sha } } }),
      deleteRef: async ({ repo, ref }) => {
        calls.push(`delete ${repo} ${ref}`);
        if (repos[repo].delete_error) {
          throw http_error(repos[repo].delete_error);
        }
      },
    },
    actions: {
      listWorkflowRunsForRepo: async ({ repo, head_sha }) => {
        const { checks } = repos[repo];
        calls.push(`checks ${repo} ${head_sha}`);
        return {
          data: {
            workflow_runs:
              typeof checks === "function"
                ? checks(repos[repo])
                : (checks ?? test_run("completed", "success")),
          },
        };
      },
      listWorkflowRuns: async ({ repo, workflow_id }) => ({
        data: { workflow_runs: repos[repo]?.schedules ?? runs[workflow_id] ?? [] },
      }),
      listJobsForWorkflowRun: async ({ run_id }) => jobs[run_id] ?? [],
      listJobsForWorkflowRunAttempt: async ({ run_id, attempt_number }) =>
        jobs[`${run_id}/${attempt_number}`] ?? jobs[run_id] ?? [],
    },
  };
  return { rest, calls, paginate: (request, options) => request(options) };
}
