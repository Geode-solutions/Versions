import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import deploy_graph from "../../deploy-ecosystem/deploy-graph.js";
import * as graphs from "../../deploy-ecosystem/graph.js";
import { wait_for_run_conclusion } from "../../deploy-ecosystem/utils.js";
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

function fake_octokit(conclusions, jobs) {
  const octokit = {
    reruns: 0,
    paginate: async () => jobs,
    actions: {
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
