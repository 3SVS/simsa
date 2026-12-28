import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ciGreenVerdict, runGate } from "../scripts/ci-green-gate.mjs";

const SHA = "a".repeat(40);
const run = (o) => ({ head_sha: SHA, status: "completed", conclusion: "success", created_at: "2026-12-28T00:00:00Z", ...o });

test("green only when the newest ci run for the commit succeeded", () => {
  assert.equal(ciGreenVerdict({ workflow_runs: [run({})] }, SHA).ok, true);
  assert.equal(ciGreenVerdict({ workflow_runs: [run({ conclusion: "failure" })] }, SHA).ok, false);
  assert.equal(ciGreenVerdict({ workflow_runs: [run({ status: "in_progress", conclusion: null })] }, SHA).ok, false);
  assert.equal(ciGreenVerdict({ workflow_runs: [run({ conclusion: "cancelled" })] }, SHA).ok, false);
});

test("no run for this commit, another commit's green run, or a strange body → refuse", () => {
  assert.equal(ciGreenVerdict({ workflow_runs: [] }, SHA).ok, false);
  assert.equal(ciGreenVerdict({ workflow_runs: [run({ head_sha: "b".repeat(40) })] }, SHA).ok, false);
  assert.equal(ciGreenVerdict(null, SHA).ok, false);
  assert.equal(ciGreenVerdict({ message: "Not Found" }, SHA).ok, false);
});

test("the newest run decides: a later failure beats an earlier success, and the reverse", () => {
  const older = run({ created_at: "2026-12-28T00:00:00Z" });
  const newerFail = run({ created_at: "2026-12-28T01:00:00Z", conclusion: "failure" });
  assert.equal(ciGreenVerdict({ workflow_runs: [older, newerFail] }, SHA).ok, false);
  assert.equal(ciGreenVerdict({ workflow_runs: [{ ...older, conclusion: "failure" }, { ...newerFail, conclusion: "success" }] }, SHA).ok, true);
});

test("runGate fails closed on missing env, HTTP errors and network errors", async () => {
  const env = { GITHUB_REPOSITORY: "o/r", GITHUB_SHA: SHA, GH_TOKEN: "t" };
  assert.equal((await runGate({ env: {}, fetchImpl: async () => assert.fail("no call") })).ok, false);
  assert.equal((await runGate({ env, fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) })).ok, false);
  assert.equal((await runGate({ env, fetchImpl: async () => { throw new Error("boom"); } })).ok, false);
  let url = "";
  const ok = await runGate({ env, fetchImpl: async (u) => ((url = String(u)), { ok: true, status: 200, json: async () => ({ workflow_runs: [run({})] }) }) });
  assert.equal(ok.ok, true);
  assert.match(url, /repos\/o\/r\/actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}/);
});

test("the deploy workflow runs the gate before anything touches production", () => {
  const wf = readFileSync(new URL("../../../.github/workflows/deploy-central-plane.yml", import.meta.url), "utf8");
  const gate = wf.indexOf("scripts/ci-green-gate.mjs");
  assert.ok(gate > 0, "gate step is wired");
  for (const later of ["wrangler r2 bucket create", "d1 migrations apply", "wrangler deploy"]) assert.ok(wf.indexOf(later) > gate, `${later} comes after the gate`);
  assert.match(wf, /actions: read/);
});
