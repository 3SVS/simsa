#!/usr/bin/env node
/**
 * CI green gate — refuse a production deploy unless the `ci` workflow succeeded
 * on the exact commit being deployed.
 *
 * Why (2026-12-28): deploy-central-plane is manual and never looked at CI. A merge
 * could be deployed minutes later while its main-branch CI run was still running or
 * red ("re-run and it passes" had become a habit). The rule "CI green, then deploy"
 * was a sentence in a checklist; this script makes it a step that fails.
 *
 * Fail-closed: passes ONLY when the newest `ci` run for the commit is completed
 * with conclusion "success". No run, still running, failed, cancelled, or an API
 * error → refuse ("don't know" is not "green").
 *
 * Usage:  node scripts/ci-green-gate.mjs            (inside GitHub Actions)
 * Env:    GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN (the workflow token, actions:read).
 * Wired:  .github/workflows/deploy-central-plane.yml, before anything touches
 *         production. Escape hatch: the workflow's `ci-gate: skip` input (logged).
 *
 * The verdict function is pure and unit-tested (test/ci-green-gate.test.mjs);
 * only `main` touches the network.
 */
import { pathToFileURL } from "node:url";

export const CI_WORKFLOW_FILE = "ci.yml";

/**
 * @param {unknown} payload  body of GET /actions/workflows/ci.yml/runs?head_sha=…
 * @param {string} sha
 * @returns {{ ok: boolean, reason: string }}
 */
export function ciGreenVerdict(payload, sha) {
  const runs = payload && typeof payload === "object" && Array.isArray(/** @type {{workflow_runs?: unknown}} */ (payload).workflow_runs)
    ? /** @type {{workflow_runs: Array<Record<string, unknown>>}} */ (payload).workflow_runs
    : null;
  if (!runs) return { ok: false, reason: "could not read CI runs (unexpected response)" };
  const mine = runs.filter((r) => r && r.head_sha === sha);
  if (mine.length === 0) return { ok: false, reason: `no ci run found for ${sha.slice(0, 8)} — CI has not run on this commit` };
  // Newest first: a re-run replaces the earlier attempt, a newer run supersedes an older one.
  mine.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  const latest = mine[0];
  if (!latest) return { ok: false, reason: "no ci run found" };
  if (latest.status !== "completed") return { ok: false, reason: `ci is still ${String(latest.status)} for ${sha.slice(0, 8)} — wait for it to finish` };
  if (latest.conclusion !== "success") return { ok: false, reason: `ci concluded "${String(latest.conclusion)}" for ${sha.slice(0, 8)}` };
  return { ok: true, reason: `ci succeeded for ${sha.slice(0, 8)}` };
}

/** @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [deps] */
export async function runGate({ env = process.env, fetchImpl = fetch } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const sha = env.GITHUB_SHA;
  const token = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  if (!repo || !sha || !token) return { ok: false, reason: "GITHUB_REPOSITORY / GITHUB_SHA / GH_TOKEN missing" };
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${CI_WORKFLOW_FILE}/runs?head_sha=${sha}&per_page=20`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "ci-green-gate" },
    });
    if (!res.ok) return { ok: false, reason: `GitHub API answered ${res.status}` };
    return ciGreenVerdict(await res.json(), sha);
  } catch (err) {
    return { ok: false, reason: `GitHub API unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const v = await runGate();
  console.log(`${v.ok ? "✓" : "✗"} ci-green-gate: ${v.reason}`);
  if (!v.ok) {
    console.log("Refusing to deploy. Wait for / fix CI on this commit, then run the deploy again.");
    process.exit(1);
  }
}
