import assert from "node:assert/strict";
import { test } from "node:test";

import { merge } from "../merge.js";
import { fake_github, no_sleep } from "./fake-github.js";

const pin = (repo, sha, base = "next") => ({ repo, number: 1, sha, base });
const run = (github, prs, warnings = []) =>
  merge({
    github,
    core: { warning: (message) => warnings.push(message) },
    branch: "feat/a",
    repos: ["Style", "Vease", "PEGGHy"],
    prs,
    sleep: no_sleep,
  });
const merges = (github) => github.calls.filter((call) => call.startsWith("merge"));

test("merges the tested commits and cleans the branches", async () => {
  const github = fake_github({ repos: { Style: { sha: "a" }, Vease: { sha: "b" } } });
  await run(github, [pin("Style", "a"), pin("Vease", "b")]);
  assert.deepEqual(merges(github), ["merge Style a", "merge Vease b"]);
  assert.ok(github.calls.includes("delete Vease heads/feat/a"));
});

const BLOCKERS = {
  "a push during the check": [{ sha: "c" }, /Vease: new commits during the check/],
  "a conflict": [{ sha: "b", mergeable: false }, /Vease: conflicts with next/],
  "next moving": [{ sha: "b", behind_files: ["x.ts"] }, /Vease: next moved during the check/],
  "a new target": [{ sha: "b", base: "feat/big" }, /Vease: target changed from next to feat\/big/],
  "a closed PR": [{ sha: "b", closed: true }, /Vease: PR closed or merged/],
};

for (const [name, [state, message]] of Object.entries(BLOCKERS)) {
  test(`${name} in one repository prevents every merge`, async () => {
    const github = fake_github({ repos: { Style: { sha: "a" }, Vease: state } });
    await assert.rejects(run(github, [pin("Style", "a"), pin("Vease", "b")]), (error) => {
      assert.match(error.message, /^nothing merged/);
      assert.match(error.message, message);
      assert.equal(error.partial, false);
      return true;
    });
    assert.deepEqual(merges(github), []);
  });
}

test("a PR opened during the check prevents every merge", async () => {
  const github = fake_github({ repos: { Style: { sha: "a" }, Vease: { sha: "b" } } });
  await assert.rejects(run(github, [pin("Style", "a")]), /Vease: PR opened during the check/);
  assert.deepEqual(merges(github), []);
});

test("a video committed during the check does not prevent the merge", async () => {
  const github = fake_github({
    repos: { Vease: { sha: "b", behind_files: ["public/features/a.webm"] } },
  });
  await run(github, [pin("Vease", "b")]);
  assert.equal(merges(github).length, 1);
});

test("merges into a target other than next", async () => {
  const github = fake_github({ repos: { Vease: { sha: "b", base: "feat/big" } } });
  await run(github, [pin("Vease", "b", "feat/big")]);
  assert.deepEqual(merges(github), ["merge Vease b"]);
  assert.ok(github.calls.includes("compare Vease feat/a...feat/big"));
});

test("names what is merged when GitHub refuses one merge", async () => {
  const github = fake_github({
    repos: { Style: { sha: "a", merge_error: 405 }, Vease: { sha: "b" } },
  });
  await assert.rejects(
    run(github, [pin("Style", "a"), pin("Vease", "b")]),
    /PARTIALLY MERGED[^]*merged: Vease\n[^]*\nStyle: HTTP 405/,
  );
});

test("a partial merge keeps the test releases and can be finished by a rerun", async () => {
  const repos = { Style: { sha: "a", merge_error: 405 }, Vease: { sha: "b" } };
  const github = fake_github({ repos });
  const pins = [pin("Style", "a"), pin("Vease", "b")];
  await assert.rejects(run(github, pins), (error) => error.partial);
  assert.ok(!github.calls.some((call) => call.startsWith("delete")));
  // Still refused: Vease stays merged, the queue must not go on
  await assert.rejects(run(github, pins), (error) => error.partial);
  repos.Style.merge_error = undefined;
  await run(github, pins);
  assert.equal(merges(github).filter((call) => call === "merge Vease b").length, 1);
  assert.ok(github.calls.includes("delete Vease heads/feat/a"));
});

test("a merge reported as failed but done is a success", async () => {
  const github = fake_github({
    repos: { Style: { sha: "a", merge_error: 500, merged_anyway: true } },
  });
  await run(github, [pin("Style", "a")]);
});

test("a cleaning failure does not prevent the deploy", async () => {
  const warnings = [];
  const github = fake_github({ repos: { Style: { sha: "a", delete_error: 500 } } });
  await run(github, [pin("Style", "a")], warnings);
  assert.equal(warnings.length, 1);
});
