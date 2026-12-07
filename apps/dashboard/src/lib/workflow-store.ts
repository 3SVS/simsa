"use client";

import type { Project, RequirementItem } from "./mock-data";
import {
  PROJECTS_BASE,
  DRAFT_BASE,
  ACTIVE_NS_KEY,
  ANON_NS,
  namespaceFor,
  projectsKeyFor,
  draftKeyFor,
  mergeProjectsById,
  planNamespaceTransition,
} from "./project-namespace.mjs";

export type WorkflowDraft = {
  ideaText: string;
  understanding: Understanding | null;
  answers: Record<string, string>;
  spec: GeneratedSpec | null;
  requirements: RequirementItem[];
};

export type Understanding = {
  summary: string;
  targetUsers: string[];
  mainFlow: string[];
};

export type GeneratedSpec = {
  productName: string;
  tagline: string;
  targetUser: string;
  problem: string;
  included: string[];
  excluded: string[];
  userFlows: string[];
  decisions: string[];
  openDecisions: string[];
};

// ─── Account-scoped storage keys ─────────────────────────────────────────────
// Projects/drafts live under a per-account namespace (see project-namespace.mjs)
// so a second account on the same browser never inherits the first account's
// projects. `conclave_active_ns` records the current identity's namespace;
// `setActiveAccountNamespace` / `clearActiveAccount` reconcile it on sign-in and
// sign-out. Old un-namespaced blobs are migrated into the current namespace once.

function activeNamespace(): string {
  if (typeof window === "undefined") return ANON_NS;
  try {
    return localStorage.getItem(ACTIVE_NS_KEY) || ANON_NS;
  } catch {
    return ANON_NS;
  }
}

function readProjectsAt(key: string): Project[] {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Project[]) : [];
  } catch (err) {
    console.error("[workflow-store] corrupt localStorage entry — data hidden from UI:", err);
    return [];
  }
}

// One-time move of the pre-namespace global blobs into the current namespace, so
// existing users don't see their local projects vanish when this ships. The
// legacy keys are the bare bases (no ":ns" suffix); after the move they're
// removed, making this idempotent.
function migrateLegacyBlobs(): void {
  if (typeof window === "undefined") return;
  try {
    const ns = activeNamespace();
    const legacyProjects = localStorage.getItem(PROJECTS_BASE);
    if (legacyProjects !== null) {
      const dest = projectsKeyFor(ns);
      const merged = mergeProjectsById(readProjectsAt(dest), readProjectsAt(PROJECTS_BASE));
      localStorage.setItem(dest, JSON.stringify(merged));
      localStorage.removeItem(PROJECTS_BASE);
    }
    const legacyDraft = localStorage.getItem(DRAFT_BASE);
    if (legacyDraft !== null) {
      const dest = draftKeyFor(ns);
      if (localStorage.getItem(dest) === null) localStorage.setItem(dest, legacyDraft);
      localStorage.removeItem(DRAFT_BASE);
    }
  } catch (err) {
    console.error("[workflow-store] legacy migration failed:", err);
  }
}

export function saveDraft(draft: WorkflowDraft): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(draftKeyFor(activeNamespace()), JSON.stringify(draft));
}

export function loadDraft(): WorkflowDraft | null {
  if (typeof window === "undefined") return null;
  migrateLegacyBlobs();
  try {
    const raw = localStorage.getItem(draftKeyFor(activeNamespace()));
    return raw ? (JSON.parse(raw) as WorkflowDraft) : null;
  } catch (err) {
    console.error("[workflow-store] corrupt localStorage entry — data hidden from UI:", err);
    return null;
  }
}

export function clearDraft(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(draftKeyFor(activeNamespace()));
}

/**
 * Fired on window whenever the projects bucket changes (save/delete), so
 * always-mounted listeners (AppSidebar) can re-read without a route change.
 * Live finding 2026-07-15: deleting on /projects left the sidebar entry
 * behind until the next navigation — same class as the 2026-07-10 create
 * bug, fixed at the store level this time so every future mutator is covered.
 */
export const PROJECTS_CHANGED_EVENT = "simsa:projects-changed";

function notifyProjectsChanged(): void {
  if (typeof window === "undefined") return;
  try { window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT)); } catch { /* non-DOM env */ }
}

export function saveProject(project: Project): void {
  if (typeof window === "undefined") return;
  const projects = loadLocalProjects();
  const idx = projects.findIndex((p) => p.id === project.id);
  if (idx >= 0) {
    projects[idx] = project;
  } else {
    projects.unshift(project);
  }
  localStorage.setItem(projectsKeyFor(activeNamespace()), JSON.stringify(projects));
  notifyProjectsChanged();
}

export function loadLocalProjects(): Project[] {
  if (typeof window === "undefined") return [];
  migrateLegacyBlobs();
  return readProjectsAt(projectsKeyFor(activeNamespace()));
}

/**
 * Delete a project and every local sibling blob it owns: its extended data
 * (`conclave_wf_ext_*`), builder-pack outcomes (`conclave_outcomes_*`), and its
 * entry in the sync-failed list. The projects list is authoritative for the UI,
 * so removing it from the active namespace bucket makes the project vanish
 * immediately. Server-side D1/R2 cleanup is a separate best-effort mirror call.
 * Returns true if a project with that id was present and removed.
 */
export function deleteProject(id: string): boolean {
  if (typeof window === "undefined") return false;
  const key = projectsKeyFor(activeNamespace());
  const projects = readProjectsAt(key);
  const remaining = projects.filter((p) => p.id !== id);
  const existed = remaining.length !== projects.length;
  localStorage.setItem(key, JSON.stringify(remaining));
  // Sibling blobs keyed by project id — leaving these would orphan storage.
  try { localStorage.removeItem(EXT_KEY(id)); } catch { /* storage unavailable */ }
  try { localStorage.removeItem(OUTCOMES_KEY(id)); } catch { /* storage unavailable */ }
  // Drop from the sync-failed list so a deleted project never re-surfaces a banner.
  try {
    const raw = localStorage.getItem(SYNC_FAILED_KEY);
    if (raw) {
      const list = (JSON.parse(raw) as string[]).filter((x) => x !== id);
      localStorage.setItem(SYNC_FAILED_KEY, JSON.stringify(list));
    }
  } catch { /* storage unavailable or corrupt — nothing else to do */ }
  notifyProjectsChanged();
  return existed;
}

/**
 * Reconcile the active namespace to a signed-in identity. Call on every
 * confirmed sign-in (with the account email/id) and on sign-out (with null).
 * Moving FROM anonymous TO an account "claims" the anonymous projects into the
 * account bucket so pre-sign-in work isn't stranded; a different account never
 * inherits them.
 */
export function setActiveAccountNamespace(accountId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    migrateLegacyBlobs();
    const prevNs = activeNamespace();
    const { nextNs, claimAnon } = planNamespaceTransition(prevNs, accountId);
    if (claimAnon) {
      const anonKey = projectsKeyFor(ANON_NS);
      const anonProjects = readProjectsAt(anonKey);
      if (anonProjects.length) {
        const destKey = projectsKeyFor(nextNs);
        const merged = mergeProjectsById(readProjectsAt(destKey), anonProjects);
        localStorage.setItem(destKey, JSON.stringify(merged));
        localStorage.removeItem(anonKey);
      }
    }
    localStorage.setItem(ACTIVE_NS_KEY, nextNs);
  } catch (err) {
    console.error("[workflow-store] namespace reconcile failed:", err);
  }
}

/** Sign-out: return to the (empty) anonymous bucket; account data is preserved. */
export function clearActiveAccount(): void {
  setActiveAccountNamespace(null);
}

export function getLocalProject(id: string): Project | undefined {
  return loadLocalProjects().find((p) => p.id === id);
}

export function generateProjectId(): string {
  const ts = Date.now().toString(36).slice(-5);
  const rand = Math.random().toString(36).slice(2, 5);
  return `proj_${ts}${rand}`;
}

// ─── User key (anonymous, persisted) ─────────────────────────────────────────

const USER_KEY_STORAGE = "conclave_user_key";

export function getUserKey(): string {
  if (typeof window === "undefined") return "server";
  let key = localStorage.getItem(USER_KEY_STORAGE);
  if (!key) {
    key = `uk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    localStorage.setItem(USER_KEY_STORAGE, key);
  }
  return key;
}

// ─── Extended project data (productSpec, check results, fix suggestions) ─────

import type { WorkspaceProductSpec } from "./workspace-types";
import type { CheckDraftResponse, FixSuggestionResponse } from "./workspace-check-api";

export type ExtendedProjectData = {
  productSpec?: WorkspaceProductSpec;
  itemCriteria?: Record<string, string[]>;
  /** Per-item free-text notes the user attaches to checking items (editable). */
  itemNotes?: Record<string, string>;
  checkResults?: CheckDraftResponse;
  /**
   * 가장 최근 **화면 검수**의 요약 (2026-09-01). 코드 리뷰 결과(`checkResults`)와
   * 별개다 — 화면 검수는 거기에 아무것도 쓰지 않는다. 하단 "다음 한 걸음" 바가
   * 검수 화면에서 무엇을 가리킬지 정하려면 이 사실이 필요하다.
   * 리포트 전체가 아니라 **판단에 필요한 최소만** 둔다.
   */
  // runId (#559 여정 렌즈 결함 2): which run that was — "고칠 것" points at that
  // run's page, where its findings and fixes live. Older saves have none.
  visualCheck?: { decision: string; findingCount: number; at: string; runId?: string };
  fixSuggestions?: Record<string, FixSuggestionResponse>;
  /** Which branch this project entered through — the progress map adapts to it
   *  (code branch: prepare step is optional, review never locks on items). */
  entryPath?: "idea" | "code" | "spec";
  /** C-N7 (D-17 amend): which of the three first doors the user came through.
   *  (b) "broken" and (c) "differs" share the code branch; (c) turns the intent
   *  confirm card into "what did you mean it to do?". Older projects have none
   *  (= the plain card). Rides the ext blob — no D1 column/migration. */
  entryDoor?: "idea" | "broken" | "differs";
  /** G10: 원클릭 체험용 예시 프로젝트 표시 — 개요에 안내 배너를 띄운다. */
  isSample?: boolean;
  /** Which AI tool(s) the user said they build with (canonical built-with ids,
   *  e.g. "claude-code", "lovable"). Captured at creation; the export page uses
   *  it to recommend a builder-pack target (Bae 2026-07-17). */
  builtWithTools?: string[];
  /** #296 Phase 1 — onboarding interview answers (all optional). `platform` is
   *  explicit user intent that seeds the feasibility verdict; the experience
   *  levels tune guidance strength in a later phase. */
  userProfile?: {
    platform?: "web" | "mobile" | "unknown";
    githubLevel?: "fluent" | "heard" | "new";
    aiToolLevel?: "yes" | "some" | "no";
  };
  /** 스택 불가지 Phase 1 (D-1, design lock 2026-08-20) — 유저가 답한 조합.
   *  id는 칩의 canonical 값, "other"일 때만 자유텍스트 other가 따른다(D-3:
   *  모르는 벤더도 버리지 않고 수집). 미응답 축은 키 자체가 없다 — 소비자는
   *  특정 벤더를 조용히 가정하지 말 것(D-2 중립 기본값). */
  /** AF-4: 사용자가 추론된 의도를 확인한 시각. 카드가 다시 뜨지 않게 하고,
   *  "누가 이 기준을 정했나"의 답이 된다. */
  intentConfirmedAt?: string;
  /**
   * 2026-11-29: 앱에서 읽어 낸 초안(확정 전). 저장해 두지 않으면 프로젝트를 열 때마다 다시 읽어서
   * '작동해야 하는 것들' 목록이 방문마다 달라졌고(라이브 실측 — 세 번 열어 세 번 다른 9개), 그때마다 LLM을 썼다.
   * 언어가 같을 때만 다시 쓴다. 확정하면 더 읽지 않는다(카드가 뜨지 않는다).
   */
  intentDraft?: { locale: "ko" | "en"; savedAt: string; data: unknown };
  /** 2026-12-04: 이 앱에 시험 데이터를 만들어도 된다는 동의(체크박스·"허용하고 다시 확인"). 다시 확인이 이 동의를 이어 쓴다. */
  writeConsent?: { given: true; at: string };
  /** 2026-12-07: "이 앱은 로그인해야 쓸 수 있나요?"의 답. 다음에 미리 채운다. 계정 값은 저장하지 않는다. */
  loginProfile?: { hasLogin: "no" | "open" | "admin" };
  /** C-A7 검증 P2-5: 인터뷰("내 AI에게 물어보기")로 확정 의도 문장(productSpec.oneLine)이 바뀐 시각.
   *  intentConfirmedAt은 첫 확정 시각이라 그대로 둔다. 원 런보다 이 시각이 뒤면 그 런의 '다시 확인'은
   *  원 런 intent 대신 확정 의도를 쓴다(visual-check-recheck.mjs confirmedIntentAtOf·buildRecheckBody). */
  intentRevisedAt?: string;
  /** C-A7 (D-2 amend): 유저가 "맞나요?" 카드에서 체크를 남긴(kept) 항목 id + 인터뷰 회수의
   *  MUST 항목 id. 역추론 지시서의 must는 **이 목록에서만** 나온다 — 서버가 userConfirmedAcIds로
   *  바꿔 저장한다. 없으면(옛 저장) 확인된 must 0. */
  intentConfirmedItemIds?: string[];
  stackProfile?: {
    hosting?: { id: string; other?: string };
    data?: { id: string; other?: string };
  };
  /** C2 (openQuestions 질문화): answers the user settled for spec.openDecisions,
   *  keyed by the decision text. Kept out of the core spec so example projects
   *  aren't mutated — the spec page reads this to mark a decision "resolved". */
  resolvedOpenDecisions?: Record<string, string>;
};

const EXT_KEY = (id: string) => `conclave_wf_ext_${id}`;

export function saveExtendedProjectData(projectId: string, patch: Partial<ExtendedProjectData>): void {
  if (typeof window === "undefined") return;
  const existing = loadExtendedProjectData(projectId) ?? {};
  localStorage.setItem(EXT_KEY(projectId), JSON.stringify({ ...existing, ...patch }));
  scheduleExtSync(projectId);
}

// ─── G8 D-1 (DR-2): 로컬 즉시 + 서버 best-effort 동기화 ─────────────────────
// 저장은 위에서 이미 끝났다(로컬이 UI의 진실). 서버 upsert는 디바운스된
// fire-and-forget — 404(아직 미러 전)는 다음 저장에서 자연 재시도, 그 외 실패만
// sync-failed 마킹(기존 배너 재사용). 예시/체험 프로젝트는 서버 정본 대상 아님.
const EXT_SYNC_DEBOUNCE_MS = 1500;
const extSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleExtSync(projectId: string): void {
  if (projectId.startsWith("sample_")) return;
  const prev = extSyncTimers.get(projectId);
  if (prev) clearTimeout(prev);
  extSyncTimers.set(
    projectId,
    setTimeout(() => {
      extSyncTimers.delete(projectId);
      const ext = loadExtendedProjectData(projectId);
      if (!ext) return;
      // 동적 import — workflow-store(저장소)와 API 클라이언트의 정적 순환 방지.
      void import("./workspace-check-api")
        .then(({ saveExtToDb }) => saveExtToDb(projectId, getUserKey(), ext))
        .then((res) => {
          if (!res.ok && res.error !== "not_mirrored") markProjectSyncFailed(projectId);
        })
        .catch(() => markProjectSyncFailed(projectId));
    }, EXT_SYNC_DEBOUNCE_MS),
  );
}

export function loadExtendedProjectData(projectId: string): ExtendedProjectData | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(EXT_KEY(projectId));
    return raw ? (JSON.parse(raw) as ExtendedProjectData) : null;
  } catch (err) {
    console.error("[workflow-store] corrupt localStorage entry — data hidden from UI:", err);
    return null;
  }
}

// ─── Builder pack outcome recording ──────────────────────────────────────────

import type { ExportTarget } from "./workspace-export-api";

export type OutcomeStatus = "worked" | "partial" | "failed" | "not_checked";

export type BuilderPackOutcome = {
  id: string;
  projectId: string;
  target: ExportTarget;
  selectedItemIds: string[];
  outcome: OutcomeStatus;
  note?: string;
  createdAt: string;
};

const OUTCOMES_KEY = (projectId: string) => `conclave_outcomes_${projectId}`;

export function saveOutcome(outcome: BuilderPackOutcome): void {
  if (typeof window === "undefined") return;
  const existing = loadOutcomes(outcome.projectId);
  existing.unshift(outcome);
  localStorage.setItem(OUTCOMES_KEY(outcome.projectId), JSON.stringify(existing.slice(0, 50)));
}

export function loadOutcomes(projectId: string): BuilderPackOutcome[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(OUTCOMES_KEY(projectId));
    return raw ? (JSON.parse(raw) as BuilderPackOutcome[]) : [];
  } catch (err) {
    console.error("[workflow-store] corrupt localStorage entry — data hidden from UI:", err);
    return [];
  }
}

export function generateOutcomeId(): string {
  const ts = Date.now().toString(36).slice(-5);
  const rand = Math.random().toString(36).slice(2, 5);
  return `oc_${ts}${rand}`;
}

// ── Server-sync failure flag (UX P1: silent .catch(() => undefined) saves) ──
// Local-first saves fire-and-forget to the server; when that write fails the
// user must still learn about it. Callers mark the project here and the
// project overview shows a one-time dismissible banner.
const SYNC_FAILED_KEY = "simsa:sync-failed";

export function markProjectSyncFailed(projectId: string): void {
  try {
    const raw = window.localStorage.getItem(SYNC_FAILED_KEY);
    const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    if (!list.includes(projectId)) list.push(projectId);
    window.localStorage.setItem(SYNC_FAILED_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable — nothing else we can do */
  }
}

export function consumeProjectSyncFailed(projectId: string): boolean {
  try {
    const raw = window.localStorage.getItem(SYNC_FAILED_KEY);
    if (!raw) return false;
    const list = JSON.parse(raw) as string[];
    if (!list.includes(projectId)) return false;
    window.localStorage.setItem(SYNC_FAILED_KEY, JSON.stringify(list.filter((x) => x !== projectId)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply PR-review run results to the local project's requirement statuses.
 *
 * Review results lived only in the run — the project list kept showing
 * "0% · 시작 전 N" even after items passed (2026-07-05 live finding). Any
 * surface that lands a finished run calls this so 목록/개요 진행률이 실제
 * 검수 결과를 반영한다. Unknown itemIds are ignored (deleted items).
 */
export function applyReviewResultsToLocalProject(
  projectId: string,
  results: ReadonlyArray<{ itemId: string; status: string }>,
): void {
  if (typeof window === "undefined" || results.length === 0) return;
  const project = getLocalProject(projectId);
  if (!project) return; // mock/demo projects are read-only
  const byId = new Map(results.map((r) => [r.itemId, r.status]));
  const allowed = new Set(["passed", "failed", "inconclusive", "needs_decision"]);
  let changed = false;
  const requirements = project.requirements.map((req) => {
    const next = byId.get(req.id);
    if (next && allowed.has(next) && next !== req.status) {
      changed = true;
      return { ...req, status: next as typeof req.status };
    }
    return req;
  });
  if (changed) saveProject({ ...project, requirements });
}
