// State of the pull requests of a branch, shared by the validation and the merge

export const OWNER = "Geode-solutions";
// Target of the pull requests that are deployed. They may target any other branch except RELEASED
export const BASE = "next";
// Only the nightly release merges into it
const RELEASED = "master";

const TEST_WORKFLOW = "Test PR";
const OK_CONCLUSIONS = ["success", "skipped", "neutral"];

// Files the bots commit on next: the pinned Python requirements (each deploy) and the demo videos
// (each night). A branch missing only these is up to date, testing it again would prove nothing
const GENERATED_FILES = [/(^|\/)requirements\.txt$/, /\.webm$/];

// Most files that the comparison of two commits returns
const MAX_COMPARED_FILES = 300;

export const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

export async function find_pull_request(github, repo, branch) {
  const { data } = await github.rest.pulls.list({
    owner: OWNER,
    repo,
    state: "open",
    head: `${OWNER}:${branch}`,
  });
  return data.find((pr) => pr.head.ref === branch);
}

// GitHub computes "mergeable" in the background: null means not known yet, not a conflict
async function get_computed_pull_request(github, repo, pull_number, sleep) {
  for (let attempt = 1; ; attempt++) {
    const { data } = await github.rest.pulls.get({ owner: OWNER, repo, pull_number });
    if (data.mergeable !== null || attempt >= 10) {
      return data;
    }
    await sleep(3);
  }
}

async function is_locked(github, repo, base) {
  try {
    const { data } = await github.rest.repos.getBranchProtection({
      owner: OWNER,
      repo,
      branch: base,
    });
    // The merge uses an administrator token, which goes through the lock unless enforced on them
    return Boolean(data.lock_branch?.enabled && data.enforce_admins?.enabled);
  } catch (error) {
    // 404: not protected, 403: not readable with this token
    if (error.status === 404 || error.status === 403) {
      return false;
    }
    throw error;
  }
}

function review_problems(reviews) {
  const problems = [];
  let approved = false;
  let changes_requested = [];
  for (const review of reviews) {
    if (review.state === "APPROVED") {
      approved = true;
      changes_requested = changes_requested.filter((login) => login !== review.user?.login);
    } else if (review.state === "CHANGES_REQUESTED") {
      changes_requested.push(review.user?.login);
    }
  }
  if (changes_requested.length) {
    problems.push("changes requested");
  }
  if (!approved) {
    problems.push("not approved");
  }
  return problems;
}

// Everything except the state of its checks. Returns undefined without an open pull request
export async function inspect_pull_request(github, repo, branch, sleep = wait) {
  const found = await find_pull_request(github, repo, branch);
  if (!found) {
    return undefined;
  }
  const base = found.base.ref;
  const [pr, reviews, locked] = await Promise.all([
    get_computed_pull_request(github, repo, found.number, sleep),
    github.paginate(github.rest.pulls.listReviews, {
      owner: OWNER,
      repo,
      pull_number: found.number,
      per_page: 100,
    }),
    is_locked(github, repo, base),
  ]);
  const problems = review_problems(reviews);
  if (pr.draft) {
    problems.push("still a draft");
  }
  if (base === RELEASED) {
    problems.push(`targets ${RELEASED}`);
  }
  if (pr.mergeable === null) {
    problems.push("GitHub does not know yet if it is mergeable");
  } else if (!pr.mergeable) {
    problems.push(`conflicts with ${base}`);
  }
  if (locked) {
    problems.push(`${base} is locked`);
  }
  return { repo, number: pr.number, sha: pr.head.sha, base, problems };
}

// Latest pull_request run of every workflow on the commit
export async function inspect_checks(github, repo, head_sha) {
  const { data } = await github.rest.actions.listWorkflowRunsForRepo({
    owner: OWNER,
    repo,
    head_sha,
    event: "pull_request",
    per_page: 100,
  });
  const latest = new Map();
  for (const run of data.workflow_runs) {
    const previous = latest.get(run.workflow_id);
    if (!previous || run.created_at > previous.created_at) {
      latest.set(run.workflow_id, run);
    }
  }
  const runs = [...latest.values()];
  return {
    started: runs.some((run) => run.name === TEST_WORKFLOW),
    running: runs.filter((run) => run.status !== "completed").map((run) => run.name),
    failed: runs
      .filter((run) => run.status === "completed" && !OK_CONCLUSIONS.includes(run.conclusion))
      .map((run) => `"${run.name}" ${run.conclusion}`),
  };
}

// True when the base has changes, other than generated files, that the branch does not have
export async function is_behind(github, repo, branch, base = BASE) {
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    owner: OWNER,
    repo,
    basehead: `${branch}...${base}`,
  });
  const files = data.files ?? [];
  // The list is cut at this size: a real change may be missing from it
  if (files.length >= MAX_COMPARED_FILES) {
    return true;
  }
  return files.some(
    (file) => !GENERATED_FILES.some((pattern) => pattern.test(file.filename)),
  );
}
