import assert from "node:assert/strict";
import { test } from "node:test";

import { find_queue_problem, prepare } from "../prepare.js";
import { fake_github, no_sleep, test_run } from "./fake-github.js";

const CPP = ["OpenGeode", "OpenGeode-IO", "OpenGeode-Inspector", "Geode-Common_private"];
const run = (github, options = {}) =>
  prepare({ github, branch: "feat/a", workflow: "cpp", repos: CPP, sleep: no_sleep, ...options });

test("pins every pull request that is ready", async () => {
  const github = fake_github({
    repos: { OpenGeode: { number: 3, sha: "a" }, "OpenGeode-IO": { number: 4, sha: "b" } },
  });
  assert.deepEqual(await run(github), [
    { repo: "OpenGeode", number: 3, sha: "a", base: "next" },
    { repo: "OpenGeode-IO", number: 4, sha: "b", base: "next" },
  ]);
  assert.ok(!github.calls.some((call) => call.startsWith("update")));
});

test("reports every problem at once", async () => {
  const github = fake_github({
    repos: {
      OpenGeode: { sha: "a", draft: true, base: "master" },
      "OpenGeode-IO": { sha: "b", reviews: [], mergeable: false },
      "Geode-Common_private": {
        sha: "c",
        checks: test_run("completed", "failure"),
        protection: { lock_branch: { enabled: true }, enforce_admins: { enabled: true } },
      },
    },
  });
  await assert.rejects(run(github), (error) => {
    for (const line of [
      "OpenGeode: still a draft",
      "OpenGeode: targets master",
      "OpenGeode-IO: not approved",
      "OpenGeode-IO: conflicts with next",
      'Geode-Common_private: "Test PR" failure',
      "Geode-Common_private: next is locked",
    ]) {
      assert.ok(error.message.includes(line), `${line} missing from ${error.message}`);
    }
    return true;
  });
});

test("a branch other than next is updated from its own target", async () => {
  const github = fake_github({
    repos: { OpenGeode: { number: 3, sha: "a", base: "feat/big", behind_files: ["x.cpp"] } },
  });
  assert.deepEqual(await run(github), [
    { repo: "OpenGeode", number: 3, sha: "a+feat/big", base: "feat/big" },
  ]);
  assert.ok(github.calls.includes("update OpenGeode from feat/big"));
  assert.ok(github.calls.includes("compare OpenGeode feat/a...feat/big"));
  assert.ok(github.calls.includes("protection OpenGeode feat/big"));
  assert.ok(!github.calls.some((call) => call.endsWith("next")));
});

test("a conflict with a target other than next names it", async () => {
  const github = fake_github({
    repos: {
      OpenGeode: { sha: "a", base: "feat/big", behind_files: ["x.cpp"], update_error: 409 },
    },
  });
  await assert.rejects(run(github), /OpenGeode: conflicts with feat\/big/);
});

test("pull requests with different targets are refused", async () => {
  const github = fake_github({
    repos: { OpenGeode: { sha: "a" }, "OpenGeode-IO": { sha: "b", base: "feat/big" } },
  });
  await assert.rejects(
    run(github),
    /different targets: OpenGeode into next, OpenGeode-IO into feat\/big/,
  );
  assert.ok(!github.calls.some((call) => call.startsWith("update")));
});

test("a lock that administrators go through is not a problem", async () => {
  const protection = { lock_branch: { enabled: true }, enforce_admins: { enabled: false } };
  const github = fake_github({ repos: { OpenGeode: { sha: "a", protection } } });
  assert.equal((await run(github)).length, 1);
});

test("fails without any open pull request", async () => {
  await assert.rejects(run(fake_github()), /no open pull request/);
});

test("waits for GitHub to compute mergeable", async () => {
  const github = fake_github({ repos: { OpenGeode: { sha: "a", mergeable: [null, null, true] } } });
  assert.equal((await run(github)).length, 1);
});

test("a review asking for changes blocks until its author approves", async () => {
  const reviews = [
    { state: "APPROVED", user: { login: "x" } },
    { state: "CHANGES_REQUESTED", user: { login: "y" } },
  ];
  const github = fake_github({ repos: { OpenGeode: { sha: "a", reviews } } });
  await assert.rejects(run(github), /changes requested/);
  reviews.push({ state: "APPROVED", user: { login: "y" } });
  assert.equal((await run(github)).length, 1);
});

test("requirements and videos committed by the bots do not make a branch outdated", async () => {
  const behind_files = ["requirements.txt", "public/features/a.webm"];
  const github = fake_github({ repos: { OpenGeode: { sha: "a", behind_files } } });
  assert.equal((await run(github))[0].sha, "a");
});

test("updates upstream repositories first and pins the updated commits", async () => {
  // OpenGeode-Inspector is only indirectly downstream of OpenGeode
  const github = fake_github({
    repos: {
      OpenGeode: { sha: "a", behind_files: ["x.cpp"] },
      "OpenGeode-Inspector": { sha: "b", behind_files: ["x.cpp"] },
      "OpenGeode-IO": { sha: "c" },
    },
  });
  const prs = await run(github);
  assert.deepEqual(prs.map((pr) => pr.sha).toSorted(), ["a+next", "b+next", "c"]);
  const { calls } = github;
  const upstream = calls.indexOf("update OpenGeode");
  const tested = calls.indexOf("checks OpenGeode a+next");
  const downstream = calls.indexOf("update OpenGeode-Inspector");
  assert.ok(upstream !== -1 && upstream < tested && tested < downstream);
  assert.ok(!calls.includes("update OpenGeode-IO"));
});

test("a failure after the update stops the downstream updates", async () => {
  const github = fake_github({
    repos: {
      OpenGeode: {
        sha: "a",
        behind_files: ["x.cpp"],
        checks_after: test_run("completed", "failure"),
      },
      "OpenGeode-IO": { sha: "b", behind_files: ["x.cpp"] },
    },
  });
  await assert.rejects(run(github), /OpenGeode: "Test PR" failure after merging next[^]*pull it/);
  assert.ok(!github.calls.includes("update OpenGeode-IO"));
});

test("a conflict while updating is reported", async () => {
  const github = fake_github({
    repos: { OpenGeode: { sha: "a", behind_files: ["x.cpp"], update_error: 409 } },
  });
  await assert.rejects(run(github), /OpenGeode: conflicts with next/);
});

test("PR tests that never start do not hold the queue", async () => {
  const github = fake_github({
    repos: { OpenGeode: { sha: "a", behind_files: ["x.cpp"], checks_after: [] } },
  });
  await assert.rejects(run(github), /OpenGeode: PR tests not started after merging next/);
});

test("follows the commit pushed by the PR tests", async () => {
  // The first run is cancelled by the commit it pushes: only the second one counts
  const checks_after = (pr) => {
    if (pr.sha === "a+next") {
      pr.sha = "a+next+prepare";
      return test_run("completed", "cancelled");
    }
    return test_run("completed", "success");
  };
  const github = fake_github({
    repos: { OpenGeode: { sha: "a", behind_files: ["x.cpp"], checks_after } },
  });
  assert.equal((await run(github))[0].sha, "a+next+prepare");
});

test("a cut list of changed files counts as a change", async () => {
  // GitHub returns at most 300 files: the videos may hide a change of the code
  const behind_files = Array.from({ length: 300 }, (_, i) => `public/features/${i}.webm`);
  const github = fake_github({ repos: { OpenGeode: { sha: "a", behind_files } } });
  assert.equal((await run(github))[0].sha, "a+next");
});

test("an empty list of PR runs is asked again", async () => {
  let calls = 0;
  const checks = () => (++calls < 3 ? [] : test_run("completed", "success"));
  const github = fake_github({ repos: { OpenGeode: { sha: "a", checks } } });
  assert.equal((await run(github)).length, 1);
});

const step = (name, conclusion) => ({ name, conclusion, status: "completed" });
const merge_jobs = (merge, deploy, steps = []) => [
  { name: "merge-PRs / merge-PRs", conclusion: merge, steps },
  { name: "deploy", conclusion: deploy, steps: [] },
];
const direct_jobs = (conclusion, steps = [{}]) => [{ name: "deploy-ecosystem", conclusion, steps }];
const merge_run = (id, hour, extra = {}) => ({
  id,
  status: "completed",
  run_attempt: 1,
  run_started_at: `2026-12-29T${hour}:00:00Z`,
  display_title: "Ecosystem branch check (C++) - feat/other",
  html_url: `url${id}`,
  ...extra,
});
const deploy_run = (id, hour, kind) =>
  merge_run(id, hour, { display_title: `Deploy ecosystem (${kind}) - next` });
const queue_problem = (runs, jobs, branch = "feat/a") =>
  find_queue_problem(fake_github({ runs, jobs }), "cpp", branch);

test("a failed deploy refuses the merge requests, unless forced", async () => {
  const github = fake_github({
    repos: { OpenGeode: { sha: "a" } },
    runs: { "cpp-merge-request.yml": [merge_run(1, 10)] },
    jobs: { 1: merge_jobs("success", "failure") },
  });
  await assert.rejects(run(github), /last deploy failed[^]*url1[^]*dispatch it again/);
  assert.equal((await run(github, { force: true })).length, 1);
});

test("the latest deploy of the same kind decides", async () => {
  const runs = {
    "cpp-merge-request.yml": [merge_run(4, 13), merge_run(1, 10)],
    "deploy.yml": [deploy_run(3, 12, "web"), deploy_run(2, 11, "cpp")],
  };
  const jobs = {
    1: merge_jobs("success", "cancelled"),
    2: direct_jobs("success"),
    3: direct_jobs("failure"),
    // Failed tests: nothing merged, nothing to deploy
    4: merge_jobs("skipped", "skipped"),
  };
  assert.equal(await queue_problem(runs, jobs), undefined);
  jobs[2] = direct_jobs("failure");
  assert.match(await queue_problem(runs, jobs), /url2$/);
  // Cancelled while waiting in the queue: it never started
  jobs[2] = direct_jobs("cancelled", []);
  assert.match(await queue_problem(runs, jobs), /url1$/);
});

test("a partial merge only lets its own branch go on", async () => {
  const runs = { "cpp-merge-request.yml": [merge_run(1, 10)] };
  for (const conclusion of ["failure", "cancelled"]) {
    const jobs = {
      1: merge_jobs(conclusion, "skipped", [
        step("Merge", conclusion),
        step("Nothing merged", "skipped"),
      ]),
    };
    assert.match(await queue_problem(runs, jobs), /partially merged[^]*url1/);
    assert.equal(await queue_problem(runs, jobs, "feat/other"), undefined);
  }
});

test("a merge that changed nothing does not stop the queue", async () => {
  const runs = { "cpp-merge-request.yml": [merge_run(1, 10)] };
  const refused = [step("Merge", "failure"), step("Nothing merged", "success")];
  assert.equal(
    await queue_problem(runs, { 1: merge_jobs("failure", "skipped", refused) }),
    undefined,
  );
  const never_started = [step("Merge", "skipped"), step("Nothing merged", "skipped")];
  assert.equal(
    await queue_problem(runs, { 1: merge_jobs("cancelled", "skipped", never_started) }),
    undefined,
  );
});

test("a merge outside next has nothing to deploy and does not decide", async () => {
  const runs = { "cpp-merge-request.yml": [merge_run(2, 12), merge_run(1, 10)] };
  const jobs = {
    1: merge_jobs("success", "success"),
    2: merge_jobs("success", "skipped", [
      step("Merge", "success"),
      step("Nothing to deploy", "success"),
    ]),
  };
  assert.equal(await queue_problem(runs, jobs), undefined);
  // It does not hide an older failed deploy of next either
  jobs[1] = merge_jobs("success", "failure");
  assert.match(await queue_problem(runs, jobs), /last deploy failed[^]*url1$/);
  // Skipped for another reason, such as a cancelled run: next is merged but not deployed
  jobs[2] = merge_jobs("success", "skipped", [
    step("Merge", "success"),
    step("Nothing to deploy", "skipped"),
  ]);
  assert.match(await queue_problem(runs, jobs), /last deploy failed[^]*url2$/);
});

test("the rerun of a failed deploy counts once it is finished", async () => {
  const jobs = {
    "1/1": merge_jobs("success", "failure"),
    "1/2": merge_jobs("success", "success"),
  };
  const rerun = (status) => ({
    "cpp-merge-request.yml": [merge_run(1, 12, { run_attempt: 2, status })],
  });
  assert.match(await queue_problem(rerun("pending"), jobs), /last deploy failed/);
  assert.equal(await queue_problem(rerun("completed"), jobs), undefined);
  // Every job rerun instead of the failed ones: stops at the validation, still not deployed
  jobs["1/2"] = merge_jobs("skipped", "skipped");
  assert.match(await queue_problem(rerun("completed"), jobs), /last deploy failed/);
});
