import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import deploy_graph from "../../deploy-ecosystem/deploy-graph.js";
import * as graphs from "../../deploy-ecosystem/graph.js";
import { finish_last_deploy, wait_for_run_conclusion } from "../../deploy-ecosystem/utils.js";
import { no_sleep } from "./fake-github.js";

test("every upstream repository comes before its downstream ones", () => {
  for (const graph of Object.values(graphs)) {
    const seen = new Set();
    for (const [repo, upstreams] of Object.entries(graph)) {
      assert.ok(
        upstreams.every((upstream) => seen.has(upstream)),
        repo,
      );
      seen.add(repo);
    }
  }
});

test("the workflows check the repositories that are deployed", () => {
  for (const [workflow, graph] of Object.entries(graphs)) {
    const file = new URL(`../../.github/workflows/${workflow}-merge-request.yml`, import.meta.url);
    const [, list] = readFileSync(file, "utf8").match(/^ +repos: "([^"$]+)"/m);
    assert.deepEqual(list.split(";").toSorted(), Object.keys(graph).toSorted());
  }
});

test("a failed deploy skips the downstream repositories and lets the others finish", async () => {
  const done = [];
  const deploy = async (repo) => {
    if (repo === "a") {
      throw new Error("a failed to deploy");
    }
    await no_sleep();
    await no_sleep();
    done.push(repo);
  };
  await assert.rejects(
    deploy_graph({ a: [], b: ["a"], c: ["b"], d: [], e: ["d"] }, deploy),
    /^Error: a failed to deploy$/,
  );
  assert.deepEqual(done, ["d", "e"]);
});

function fake_octokit(conclusions, jobs, last_run) {
  const octokit = {
    reruns: 0,
    paginate: async () => jobs,
    actions: {
      listWorkflowRuns: async () => ({ data: { workflow_runs: last_run ? [last_run] : [] } }),
      getWorkflowRun: async () => ({
        data: { status: "completed", conclusion: conclusions[octokit.reruns] },
      }),
      reRunWorkflowFailedJobs: async () => {
        octokit.reruns++;
      },
    },
  };
  return octokit;
}

const failed = (name) => ({
  name,
  conclusion: "failure",
  steps: [{ name: "Set up job", conclusion: "success" }],
});

test("a failed deploy is rerun once", async () => {
  const jobs = [failed("deploy / release-node")];
  const transient = fake_octokit(["failure", "success"], jobs);
  assert.equal(await wait_for_run_conclusion(transient, "o", "r", 1, 0), "success");
  const lasting = fake_octokit(["failure", "failure", "success"], jobs);
  assert.equal(await wait_for_run_conclusion(lasting, "o", "r", 1, 0), "failure");
  assert.equal(lasting.reruns, 1);
});

test("a failed semantic-release is not rerun", async () => {
  const octokit = fake_octokit(["failure", "success"], [failed("deploy / semantic-release")]);
  assert.equal(await wait_for_run_conclusion(octokit, "o", "r", 1, 0), "failure");
});

const last_run = (status, conclusion) => ({ id: 1, status, conclusion, html_url: "url1" });
const released = { name: "deploy / semantic-release", conclusion: "success" };
const finish = (octokit) => finish_last_deploy(octokit, "o", "r", "next", 0);

test("without new release, the last deploy is left alone when it succeeded", async () => {
  const octokit = fake_octokit([], [], last_run("completed", "success"));
  await finish(octokit);
  assert.equal(octokit.reruns, 0);
  await finish(fake_octokit([], []));
});

test("a release whose deploy failed is finished, not skipped", async () => {
  const jobs = [released, failed("deploy / release-node")];
  for (const conclusion of ["failure", "cancelled"]) {
    const fixed = fake_octokit([conclusion, "success"], jobs, last_run("completed", conclusion));
    await finish(fixed);
    assert.equal(fixed.reruns, 1);
  }
  const lasting = Array(9).fill("failure");
  await assert.rejects(
    finish(fake_octokit(lasting, jobs, last_run("completed", "failure"))),
    /r failed to deploy/,
  );
});

test("a deploy still running is waited for, not rerun", async () => {
  const octokit = fake_octokit(["success"], [released], last_run("in_progress", null));
  await finish(octokit);
  assert.equal(octokit.reruns, 0);
});

test("a release that stopped at its tag needs a manual release", async () => {
  const jobs = [failed("deploy / semantic-release")];
  const octokit = fake_octokit(["failure"], jobs, last_run("completed", "failure"));
  await assert.rejects(finish(octokit), /manual_release.yml on next: url1/);
  assert.equal(octokit.reruns, 0);
});
