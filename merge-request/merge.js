import { OWNER, inspect_pull_request, is_behind, wait } from "./github.js";

// The job may be rerun after a partial merge: the PRs merged by the previous attempt are done
async function is_merged(github, { repo, number, sha }) {
  const { data } = await github.rest.pulls.get({ owner: OWNER, repo, pull_number: number });
  return data.merged && data.head.sha === sha;
}

// Everything that may have changed since the validation. Nothing is merged if there is a problem
async function preflight(github, branch, repos, prs, done, sleep) {
  const pinned = new Map(prs.map((pr) => [pr.repo, pr]));
  const problems = await Promise.all(
    repos.map(async (repo) => {
      const pin = pinned.get(repo);
      if (done.includes(pin)) {
        return [];
      }
      const pr = await inspect_pull_request(github, repo, branch, sleep);
      if (!pin) {
        return pr ? [`${repo}: PR opened during the check, not tested`] : [];
      }
      if (!pr) {
        return [`${repo}: PR closed or merged during the check`];
      }
      const lines = pr.problems.map((problem) => `${repo}: ${problem}`);
      if (pr.base !== pin.base) {
        lines.push(`${repo}: target changed from ${pin.base} to ${pr.base} during the check`);
      } else if (pr.number !== pin.number || pr.sha !== pin.sha) {
        lines.push(`${repo}: new commits during the check, not tested`);
      } else if (await is_behind(github, repo, branch, pin.base)) {
        lines.push(`${repo}: ${pin.base} moved during the check`);
      }
      return lines;
    }),
  );
  return problems.flat();
}

async function merge_pull_request(github, { repo, number, sha }) {
  const pull_number = number;
  try {
    await github.rest.pulls.merge({ owner: OWNER, repo, pull_number, sha });
  } catch (error) {
    // The merge API can fail (e.g. HTTP 500) although the PR got merged
    const { data } = await github.rest.pulls.get({ owner: OWNER, repo, pull_number });
    if (!data.merged) {
      throw error;
    }
    console.log(`${repo}: merge reported "${error.message}" but PR #${number} is merged`);
  }
  console.log(`${repo}: PR #${number} merged`);
}

// Head branches may already be removed by the "auto-delete head branches" setting
async function delete_ref(github, repo, ref) {
  try {
    await github.rest.git.deleteRef({ owner: OWNER, repo, ref });
  } catch (error) {
    if (error.status !== 422 && error.status !== 404) {
      throw error;
    }
    console.log(`${repo}: ${ref} already deleted`);
  }
}

async function clean_branch(github, repo, branch) {
  const tag = `${branch}-tag`;
  await delete_ref(github, repo, `heads/${branch}`);
  let release;
  try {
    release = await github.rest.repos.getReleaseByTag({ owner: OWNER, repo, tag });
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    console.log(`${repo}: no test release`);
    return;
  }
  await github.rest.repos.deleteRelease({ owner: OWNER, repo, release_id: release.data.id });
  await delete_ref(github, repo, `tags/${tag}`);
  console.log(`${repo}: test release deleted`);
}

function merge_error(merged, problems) {
  const state = merged.length
    ? `PARTIALLY MERGED, the queue is stopped\nmerged: ${merged.map((pr) => pr.repo).join(", ")}\n` +
      "Fix the other PRs, then rerun the failed job, or dispatch this branch again if they have new commits"
    : "nothing merged";
  return Object.assign(new Error(`${state}\n${problems.join("\n")}`), {
    partial: merged.length !== 0,
  });
}

export async function merge({ github, core, branch, repos, prs, sleep = wait }) {
  const already = await Promise.all(prs.map((pr) => is_merged(github, pr)));
  const done = prs.filter((_, i) => already[i]);
  const todo = prs.filter((_, i) => !already[i]);
  const problems = await preflight(github, branch, repos, prs, done, sleep);
  if (problems.length) {
    throw merge_error(done, problems);
  }
  // Repositories are independent: merge them concurrently
  const results = await Promise.allSettled(todo.map((pr) => merge_pull_request(github, pr)));
  const merged = [...done, ...todo.filter((_, i) => results[i].status === "fulfilled")];
  const failures = todo.flatMap((pr, i) =>
    results[i].status === "rejected" ? [`${pr.repo}: ${results[i].reason.message}`] : [],
  );
  if (failures.length) {
    // Nothing is cleaned: finishing the merge needs the test releases of the merged PRs
    throw merge_error(merged, failures);
  }
  // The merge is done: a leftover branch or release must not prevent the deploy
  await Promise.all(
    merged.map(({ repo }) =>
      clean_branch(github, repo, branch).catch((error) =>
        core.warning(`${repo}: cannot clean the branch, ${error.message}`),
      ),
    ),
  );
}
