import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dockerfile = readFileSync(new URL("../inspector-container/Dockerfile", import.meta.url), "utf8");
const ci = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");

test("CI runs the engines' real-browser tests with the container's pinned playwright and treats a skip as a failure", () => {
  const job = ci.slice(ci.indexOf("  browser-tests:"));
  assert.ok(job.length > 20, "browser-tests job exists");
  assert.match(job, /working-directory: apps\/central-plane\/inspector-container[\s\S]*npm install --no-save/);
  const prodImage = /FROM\s+(mcr\.microsoft\.com\/playwright:v[\d.]+-\w+)/.exec(dockerfile)?.[1];
  assert.ok(prodImage, "production Dockerfile uses a pinned playwright base image");
  assert.ok(job.includes(`image: ${prodImage}`), "CI browser job runs in the production base image");
  for (const f of ["test/agent-driver-browser.test.mjs", "test/inspector-server-local.test.mjs", "test/fixture-regression.test.mjs"]) assert.ok(job.includes(f), f);
  assert.match(job, /# skipped 0/);
});
