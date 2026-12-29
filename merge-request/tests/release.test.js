import assert from "node:assert/strict";
import { test } from "node:test";

import { check_release } from "../release.js";
import { fake_github } from "./fake-github.js";

const time = (hour) => `2026-12-29T${hour}:00:00Z`;
const schedule = (id, hour, extra = {}) => ({
  id,
  status: "completed",
  conclusion: "success",
  created_at: time(hour),
  run_started_at: time(hour),
  html_url: `url${id}`,
  ...extra,
});
const wait_job = (hour) => [{ name: "schedule / wait-ecosystem", completed_at: time(hour) }];
const push = (hour) => ({ timestamp: time(hour), before: `before${hour}` });

// The tests are dispatched at 10:00 and read next at 11:00
const check = (repo, { runs = {}, jobs = {} } = {}) =>
  check_release({
    github: fake_github({
      repos: { OpenGeode: { schedules: [schedule(1, 10)], ...repo } },
      runs,
      jobs: { 1: wait_job(11), ...jobs },
    }),
    workflow: "cpp",
    repos: ["OpenGeode"],
  });

const code = ["src/a.cpp"];

test("releases what the nightly tests saw", async () => {
  await check({});
  await check({ pushes: [push(10)], behind_files: code });
});

test("a change of next after the tests prevents the release", async () => {
  await assert.rejects(
    check({ pushes: [push(12), push(10)], behind_files: code }),
    /^Error: nothing released\nOpenGeode: next changed since the nightly tests$/,
  );
});

test("the generated files do not prevent the release", async () => {
  await check({ pushes: [push(12)], behind_files: ["requirements.txt"] });
});

test("the last completed tests decide", async () => {
  const pushes = [push(12)];
  const rerun = [schedule(1, 10), schedule(2, 13), schedule(3, 14, { status: "in_progress" })];
  await check({ pushes, behind_files: code, schedules: rerun }, { jobs: { 2: wait_job(13) } });
  const failed = [schedule(1, 10), schedule(2, 13, { conclusion: "failure" })];
  await assert.rejects(check({ schedules: failed }), /not green: url2/);
  await assert.rejects(check({ schedules: [] }), /not green/);
});

test("a stopped queue prevents the release", async () => {
  const run = { ...schedule(9, 12), display_title: "x - feat/a", run_attempt: 1 };
  const jobs = {
    9: [
      { name: "merge-PRs / merge-PRs", conclusion: "success" },
      { name: "deploy", conclusion: "failure" },
    ],
  };
  await assert.rejects(
    check({}, { runs: { "cpp-merge-request.yml": [run] }, jobs }),
    /nothing released\nthe last deploy failed[^]*url9/,
  );
});
