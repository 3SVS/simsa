"use client";

import { ProjectNotFound } from "@/components/ProjectNotFound";

// Stage 262 — Visual checks (시각 검수) list. Client component: reads the
// project from localStorage (server components 404'd on local projects before)
// and the runs from the central plane with the browser-persisted userKey.
// Stage 264 — one-click inspection run (POST …/visual-checks/run), status
// badges for queued/running/failed rows, and 5s polling while a run is active.
// Stage 266 — verdict-transition chip on the latest done row when its verdict
// differs from the previous done run (e.g. "확인 필요 → 작동해요").

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { getProject } from "@/lib/mock-data";
import { getLocalProject, getUserKey, loadExtendedProjectData, saveExtendedProjectData } from "@/lib/workflow-store";
import { hasStoredWriteConsent, writeConsentPatch } from "@/lib/write-consent.mjs";
import { LoginIntake } from "@/components/LoginIntake";
import { DEFAULT_LOGIN_INTAKE, loginIntakeBody, loginIntakeFromStore, loginIntakeReady, loginIntakeToStore, type LoginIntakeValue } from "@/lib/login-intake.mjs";
import { AppAddressStart } from "@/components/AppAddressStart";
import { navLabelKey, screenAppView, sourceFacts } from "@/lib/project-steps.mjs";
import { useAppPresence } from "@/lib/use-app-presence";
import {
  listVisualChecks,
  runVisualCheck,
  type VisualCheckListItem,
} from "@/lib/workspace-visual-checks-api";
import { listProjectSources } from "@/lib/workspace-sources-api";
import { verdictLabel } from "@/lib/visual-check-view.mjs";
import type { VerdictTone } from "@/lib/visual-check-view.mjs";
import { latestDoneTransition } from "@/lib/visual-check-compare.mjs";
import {
  isActiveStatus,
  isPlanCapKey,
  runErrorNotice,
  runErrorTone,
  runButtonState,
  RUN_POLL_INTERVAL_MS,
} from "@/lib/visual-check-run-state.mjs";
import type { RunErrorKey } from "@/lib/visual-check-run-state.mjs";
import { errorNoticeText } from "@/lib/daily-limit.mjs";
import { callGetTierApi } from "@/lib/workspace-check-api";
import { PlanCapHint } from "@/components/PlanCapHint";
import { WriteConsentCheckbox } from "@/components/WriteConsentCheckbox";
import {
  AgentRunOptions,
  DEFAULT_AGENT_OPTIONS,
  LiveLoginPanel,
  agentOptionsReady,
  agentRunBody,
  type AgentRunOptionsValue,
} from "@/components/AgentRunOptions";
import { useI18n } from "@/i18n/I18nProvider";
import type { Dictionary, Locale } from "@/i18n/dictionary.mjs";

const TONE_CLASS: Record<VerdictTone, string> = {
  passed: "bg-green-50 text-green-700 border-green-200",
  failed: "bg-red-50 text-red-700 border-red-200",
  // ★"문제를 찾지 못했어요" — 확인한 것(초록)도, 못 본 것(앰버)도 아닌 자리.
  //  근거를 모아 따라가 봤고 결함이 없었다는 뜻이라 중립적 파랑을 쓴다.
  clear: "bg-sky-50 text-sky-700 border-sky-200",
  inconclusive: "bg-amber-50 text-amber-700 border-amber-200",
};

// Stage 264 — decision-slate for queued/running, failed tokens for failed.
const STATUS_SLATE_CLASS = "bg-slate-50 text-slate-600 border-slate-200";

function formatDateTime(iso: string, locale: Locale): string {
  try {
    return new Date(iso).toLocaleString(locale === "ko" ? "ko-KR" : "en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso; }
}

// Train N4 (§8-7): the executor badge ("Cloud run"/"Local run") was removed
// from the card — where a check ran is our operations detail, not the user's.

/**
 * Chip for a non-terminal / failed run. Done (and unknown/legacy) statuses
 * return null so the row keeps the verdict chip exactly as before Stage 264.
 */
function statusChipFor(t: Dictionary, status: string): { label: string; cls: string } | null {
  if (status === "queued") return { label: t.visualChecks.statusQueued, cls: STATUS_SLATE_CLASS };
  if (status === "running") return { label: t.visualChecks.statusRunning, cls: STATUS_SLATE_CLASS };
  if (status === "failed") return { label: t.visualChecks.statusFailed, cls: TONE_CLASS.failed };
  return null;
}

// Train W — W-2: resetAt travels with the error so the daily-cap sentence can
// say when the reader can try again, in their own clock (null otherwise).
// receivedAt (#558 검증 2차 P2-1): when the answer arrived (Date.now()), so
// "you can check again now" appears only for a notice that outlived the reset.
type RunNotice =
  | { kind: "queuedOnly" }
  | { kind: "error"; errorKey: RunErrorKey; resetAt: string | null; receivedAt: number };

export default function VisualChecksPage() {
  const { id } = useParams<{ id: string }>();
  const { t, locale } = useI18n();
  const project = getLocalProject(id) ?? getProject(id);
  const userKey = getUserKey();

  const [phase, setPhase] = useState<"loading" | "done" | "error">("loading");
  const [checks, setChecks] = useState<VisualCheckListItem[]>([]);
  // The address fact: true = connected · false = confirmed none · null = not
  // known yet (loading or the lookup failed). The run button stays enabled on
  // null and lets the backend's website_source_required answer decide — that
  // answer also confirms "none" (#559 여정 렌즈 결함 5).
  const [websiteFact, setWebsiteFact] = useState<boolean | null>(null);
  const hasWebsiteSource = websiteFact !== false;
  // #559 여정 렌즈 결함 5: the screen is called what the sidebar calls it —
  // "앱 확인하기" once the app exists, the former "시각 검수" otherwise; held
  // while that is unknown so the title never swaps under the reader.
  const presence = useAppPresence(id);
  const appView = screenAppView({
    entryPath: loadExtendedProjectData(id)?.entryPath ?? null,
    presence,
    hasDeployUrl: websiteFact,
  });
  const titleKey = appView.known ? navLabelKey("visual-checks", { hasApp: appView.hasApp }) : null;
  const [intent, setIntent] = useState("");
  // ★로그인 뒤 검수 — **기본은 꺼짐.** 남의 앱에 계정을 만드는 일이라 사용자가
  //  명시적으로 켜야 한다(서버도 같은 기본을 강제한다).
  const [withSignup, setWithSignup] = useState(false);
  const [signupAvailable, setSignupAvailable] = useState<boolean | null>(null);
  // D-24 T-5: login-behind inspection is Basic+. Known free → the option says so before the
  // click (disabled + "See plans"); unknown (lookup failed) → the server's 402 answers.
  const [tier, setTier] = useState<"free" | "basic" | "pro" | "staff" | null>(null);
  // [정정 2026-12-07] 로그인 뒤 검수는 무료 포함 모두에게 연다 — 플랜 안내로 막지 않는다.
  const signupNeedsPlan = false;
  // 2026-10-05 agent 엔진 — 지금은 스태프 티어에만(서버도 스태프만 받는다). 로그인 갈래는 동의 체크 뒤에만 보낸다.
  const [agentOpts, setAgentOpts] = useState<AgentRunOptionsValue>(DEFAULT_AGENT_OPTIONS);
  // 오픈 베타 S2-min: 시험 데이터 동의(기본 꺼짐 — 서버가 없으면 읽기 전용으로 돈다).
  const [writeConsent, setWriteConsent] = useState(false);
  const [engineNotice, setEngineNotice] = useState<string | null>(null);
  // 2026-12-07: 로그인해야 쓰는 앱인가 — 일반 사용자에게도 묻는다(전에 답한 것이 있으면 미리 채운다).
  const [loginIntake, setLoginIntake] = useState<LoginIntakeValue>(DEFAULT_LOGIN_INTAKE);
  // 2026-12-04: 이 프로젝트에서 이미 동의했으면 체크된 채로 보인다(풀 수 있다).
  useEffect(() => {
    const ext = loadExtendedProjectData(id);
    setWriteConsent(hasStoredWriteConsent(ext));
    setLoginIntake(loginIntakeFromStore(ext?.loginProfile));
  }, [id]);
  const [live, setLive] = useState<{ runId: string; token: string } | null>(null);
  const isStaff = tier === "staff";
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<RunNotice | null>(null);

  const applyListResult = useCallback(
    (res: Awaited<ReturnType<typeof listVisualChecks>>): void => {
      if (res.ok) {
        setChecks(res.checks);
        // 서버가 알려주는 "로그인 뒤 검수 가능 여부" — 화면이 켤 수 없는 기능의
        // 체크박스를 활성으로 보여주지 않게 한다.
        setSignupAvailable(res.signupAvailable === true);
        setPhase("done");
      } else if (res.error === "project_not_found") {
        // A project that only exists in this browser has no server-side runs yet.
        setChecks([]);
        setPhase("done");
      } else {
        setPhase("error");
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void callGetTierApi(userKey).then((x) => { if (!cancelled) setTier(x); });
    return () => { cancelled = true; };
  }, [userKey]);

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    listVisualChecks(id, userKey).then((res) => {
      if (cancelled) return;
      applyListResult(res);
    });
    return () => { cancelled = true; };
  }, [id, userKey, applyListResult]);

  // Best-effort address lookup so a project without one gets the address box
  // up front instead of only after a 400 from the backend.
  useEffect(() => {
    let cancelled = false;
    listProjectSources(id, userKey).then((res) => {
      if (cancelled) return;
      // Same mapping as the overview and the sidebar (a project not saved on
      // the server has no address — confirmed; transient failures stay unknown).
      setWebsiteFact(sourceFacts(res).hasDeployUrl);
    });
    return () => { cancelled = true; };
  }, [id, userKey]);

  // Stage 264 — while any run is queued/running, silently re-fetch the list
  // every 5s. The interval clears on unmount and when no run is active.
  const hasActiveRun = checks.some((c) => isActiveStatus(c.status));
  useEffect(() => {
    if (!hasActiveRun) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      const res = await listVisualChecks(id, userKey);
      if (cancelled || !res.ok) return;
      setChecks(res.checks);
    }, RUN_POLL_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [hasActiveRun, id, userKey]);

  if (!project) return <ProjectNotFound />;

  const buttonState = runButtonState({ hasWebsiteSource, hasActiveRun });
  // Stage 266 — verdict transition between the two most recent done runs
  // (null when there are fewer than two done runs or the verdict is unchanged).
  const transition = latestDoneTransition(checks);
  // #559 여정 렌즈 결함 5: no address → the address box right here (the same one
  // as the overview: address → start → the run's page). It used to be a
  // disabled "run" button plus "connect a website" → the Sources screen (two
  // "connect" buttons, an "owner/repo" field) — a different place and different
  // words from the /github screen's way out for the very same situation.
  const needsAddress = websiteFact === false && !hasActiveRun;

  async function handleRun() {
    if (submitting || buttonState.disabled) return;
    setSubmitting(true);
    setNotice(null);
    const trimmedIntent = intent.trim();
    if (!isStaff) saveExtendedProjectData(id, { ...writeConsentPatch(writeConsent, new Date().toISOString()), loginProfile: loginIntakeToStore(loginIntake) });
    const res = await runVisualCheck(id, {
      userKey,
      locale,
      ...(trimmedIntent ? { intent: trimmedIntent } : {}),
      ...(withSignup && signupAvailable && !signupNeedsPlan ? { withSignup: true } : {}),
      ...(isStaff ? agentRunBody(agentOpts) : {}),
      ...(!isStaff && writeConsent ? { writeConsent: true as const } : {}),
      ...(!isStaff ? loginIntakeBody(loginIntake) : {}),
    });
    setSubmitting(false);
    if (res.ok) {
      // 입력한 비밀번호는 요청이 끝나면 화면 상태에서도 지운다.
      setAgentOpts((v) => ({ ...v, password: "", consent: false }));
      if (res.liveToken) setLive({ runId: res.check.id, token: res.liveToken });
      // 하루 예산으로 기본 검사로 돈 경우 — 숨기지 않고 바로 말한다(리포트에도 같은 문장).
      setEngineNotice(res.engineFallbackNote ?? null);
      if (!res.dispatched) setNotice({ kind: "queuedOnly" });
      setIntent("");
      applyListResult(await listVisualChecks(id, userKey));
    } else {
      // The server says no address is connected (the lookup had failed) — that
      // is a confirmed answer: show the address box instead of an error (#559).
      if (runErrorNotice(res).errorKey === "websiteSourceRequired") {
        setWebsiteFact(false);
        return;
      }
      // The whole answer, not just its code — a 429 carries resetAt (W-2).
      setNotice({ kind: "error", ...runErrorNotice(res), receivedAt: Date.now() });
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="page-title">
          {titleKey ? (
            t.nav[titleKey]
          ) : (
            // App presence not known yet — hold the name (same rule as the sidebar).
            <span aria-hidden className="inline-block h-6 w-32 animate-pulse rounded bg-gray-100 align-middle" />
          )}
        </h2>
        <p className="page-subtitle">{t.visualChecks.subtitle}</p>
      </div>

      {needsAddress ? (
        <section className="card p-5">
          <p className="text-sm leading-relaxed text-gray-700">{t.visualChecks.runNeedWebsite}</p>
          <AppAddressStart projectId={id} t={t} locale={locale} />
        </section>
      ) : (
      /* Stage 264 — one-click inspection run */
      <section className="card p-5">
        <h3 className="section-title">{t.visualChecks.runTitle}</h3>
        <p className="section-desc leading-relaxed">{t.visualChecks.runHint}</p>

        <div className="mt-3">
          <label htmlFor="vc-intent" className="text-xs font-medium text-gray-500">
            {t.visualChecks.intentLabel}
          </label>
          <input
            id="vc-intent"
            type="text"
            value={intent}
            maxLength={1000}
            onChange={(e) => setIntent(e.target.value)}
            placeholder={t.visualChecks.intentPlaceholder}
            className="mt-1 w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800 placeholder:text-gray-300 focus:border-gray-400 focus:outline-none"
          />
        </div>

        {/* ★로그인 뒤 검수 입구 (2026-09-01).
            서버 게이트만 있고 화면에 켤 방법이 없어서 **아무도 도달할 수 없던**
            기능이다. 기본은 꺼짐이고, 켤 수 없는 상태면 비활성 + 이유를 말한다 —
            켰는데 아무 일도 안 일어나는 것이 가장 나쁜 침묵이다. */}
        {/* Train N4 (§8-7): when the server says the feature is not available
            (no inbox to receive the confirmation mail yet), the option is not
            shown at all — an operational state is ours to fix, not the user's
            to read. It appears the moment the server reports it available. */}
        {signupAvailable === true && (
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={withSignup && !signupNeedsPlan}
              disabled={signupNeedsPlan}
              onChange={(e) => setWithSignup(e.target.checked)}
              className="mt-0.5 disabled:cursor-not-allowed"
            />
            <span className={signupNeedsPlan ? "text-gray-400" : "text-gray-700"}>
              {t.visualChecks.signupOptIn}
              <span className="mt-0.5 block text-xs text-gray-500">{t.visualChecks.signupOptInHint}</span>
              {signupNeedsPlan ? (
                <span className="mt-0.5 block text-xs text-gray-600" data-testid="signup-needs-basic">
                  {t.visualChecks.signupNeedsBasic}{" "}
                  <Link href="/pricing" className="font-medium underline underline-offset-2">
                    {t.quota.seePlans}
                  </Link>
                </span>
              ) : null}
            </span>
          </label>
        )}

        {isStaff && <AgentRunOptions value={agentOpts} onChange={setAgentOpts} locale={locale === "en" ? "en" : "ko"} />}
        {!isStaff && <LoginIntake value={loginIntake} onChange={setLoginIntake} locale={locale === "en" ? "en" : "ko"} allowHandover />}
        {!isStaff && <WriteConsentCheckbox checked={writeConsent} onChange={setWriteConsent} locale={locale === "en" ? "en" : "ko"} />}
        {engineNotice && <div className="callout callout-info mt-3">{engineNotice}</div>}

        <button
          onClick={handleRun}
          disabled={submitting || buttonState.disabled || (isStaff && !agentOptionsReady(agentOpts)) || (!isStaff && !loginIntakeReady(loginIntake))}
          // 2026-10-04 여정 감사 P2: 꺼지는 경우는 "보내는 중"이거나 "앞선 검수가 도는 중" — 둘 다 일하는 중이다(aria-busy).
          // 이유 문장(runActiveNotice)을 버튼에 묶어 둔다 — 왜 안 눌리는지 모르는 버튼을 남기지 않는다(#588과 같은 원칙).
          aria-busy={submitting || hasActiveRun}
          aria-describedby={hasActiveRun ? "vc-run-active-notice" : undefined}
          className="btn btn-primary btn-md mt-3 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? t.visualChecks.runSubmitting : t.visualChecks.runButton}
        </button>

        {hasActiveRun && (
          <div id="vc-run-active-notice" className="callout callout-info mt-3">{t.visualChecks.runActiveNotice}</div>
        )}

        {live && hasActiveRun && (
          <div className="mt-3">
            <LiveLoginPanel projectId={id} runId={live.runId} token={live.token} userKey={userKey} locale={locale === "en" ? "en" : "ko"} />
          </div>
        )}

        {notice?.kind === "queuedOnly" && (
          <div className="callout callout-info mt-3">{t.visualChecks.runQueuedOnly}</div>
        )}

        {notice?.kind === "error" && (
          <div
            className={`callout mt-3 ${runErrorTone(notice.errorKey) === "info" ? "callout-info" : "callout-error"}`}
          >
            {errorNoticeText(t.visualChecks.runErrors, notice.errorKey, notice.resetAt, t.visualChecks.resetWhen, { receivedAt: notice.receivedAt })}
            {isPlanCapKey(notice.errorKey) ? <PlanCapHint /> : null}
          </div>
        )}
      </section>
      )}

      {phase === "loading" && (
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <div className="h-4 w-4 flex-shrink-0 animate-spin rounded-full border-2 border-gray-200 border-t-gray-500" />
          {t.visualChecks.loading}
        </div>
      )}

      {phase === "error" && (
        <div className="callout callout-error flex items-center justify-between">
          <span>{t.visualChecks.loadError}</span>
          <button onClick={() => window.location.reload()} className="btn btn-sm btn-secondary">{t.common.retry}</button>
        </div>
      )}

      {phase === "done" && checks.length === 0 && (
        <div className="empty-state">
          <p className="text-sm font-medium text-gray-700">{t.visualChecks.emptyTitle}</p>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-gray-500">{t.visualChecks.emptyBody}</p>
        </div>
      )}

      {phase === "done" && checks.length > 0 && (
        <ul className="space-y-2">
          {checks.map((check) => {
            const statusChip = statusChipFor(t, check.status);
            const verdict = verdictLabel(check.works, check.decision, t);
            const chip = statusChip ?? { label: verdict.label, cls: TONE_CLASS[verdict.tone] };
            // Stage 266 — transition chip only on the latest done row, and only
            // when its verdict differs from the previous done run.
            const transitionChip =
              transition && transition.runId === check.id
                ? {
                    label: `${verdictLabel(transition.fromWorks, "", t).label} → ${verdictLabel(transition.toWorks, "", t).label}`,
                    cls: transition.direction === "improved" ? TONE_CLASS.passed : TONE_CLASS.failed,
                  }
                : null;
            return (
              <li key={check.id}>
                <Link
                  href={`/projects/${id}/visual-checks/${check.id}`}
                  className="card block px-4 py-3 transition-colors hover:bg-gray-50"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className={`inline-flex flex-shrink-0 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${chip.cls}`}>
                        {chip.label}
                      </span>
                      <span className="truncate text-sm font-medium text-gray-800">{check.targetUrl}</span>
                    </div>
                    <span className="flex-shrink-0 text-xs text-gray-500">{formatDateTime(check.createdAt, locale)}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-gray-500">
                    <span>{t.visualChecks.evidenceCount.replace("{count}", String(check.evidenceCount))}</span>
                    {transitionChip && (
                      <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${transitionChip.cls}`}>
                        {transitionChip.label}
                      </span>
                    )}
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
