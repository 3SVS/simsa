/**
 * inspector-run.mjs — Stage 263: the SimsaInspector deep-flow executor.
 *
 * Adapted from tools/simsa-completion-loop-spike/visual-run.mjs (Stage 260A/261
 * reference runner): goto → collect CTAs/inputs → planVisualFlow → execute
 * only SAFE steps (classifyActionSafety re-checked at click time) → per-step
 * screenshots + flow video → deterministic decideFromEvidence ladder →
 * buildNonDevReport + buildAgentFixPrompt.
 *
 * Imports the canonical Simsa modules compiled into ./dist at image build
 * time from apps/central-plane/src (see Dockerfile) — no duplicated logic.
 *
 * Safety rails:
 *   - forbidden-action list (payment/delete/send/invite/publish/deploy/
 *     logout + 결제/삭제/발행/배포/로그아웃) — never planned, never clicked
 *   - viewport 1280x800, headless Chromium
 *   - per-action timeouts; the caller (server.mjs) additionally enforces the
 *     ~4-minute total wall clock
 *   - --no-sandbox: the CF container runs as root; --disable-dev-shm-usage:
 *     container /dev/shm is tiny and crashes Chromium tabs otherwise.
 */
import { chromium } from "playwright";
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { planVisualFlow } from "./dist/visual-flow-plan.js";
import {
  buildNonDevReport,
  buildAgentFixPrompt,
  isNoiseResource,
  decideFromEvidence,
  isLoginWallStatus,
  looksLikeHostNotFoundPage,
  addedTokens,
  isCannedResult,
  variantTypedValue,
  intentMentionsReview,
  detectOutputLanguageMismatch,
  detectCredentialGate,
  detectErrorNotice,
  isAbortedRequest,
  addedLines,
  looksLikeMissingIndexFile,
} from "./dist/nondev-report.js";
import { blockerToFinding } from "./dist/signup-plan.js";
import { classifyActionSafety } from "./safety.mjs";
import { attemptSignup } from "./signup-run.mjs";
import { observeThen } from "./acceptance-observe.mjs";
import { clickControlByText } from "./click-target.mjs";
import { driveForm } from "./form-drive.mjs";
import { intentNeedsSharing } from "./dist/visual-flow-plan.js";

/**
 * E-corpus-1 live-debug rev marker. Bump on every runner change — the first
 * log line of every run carries it, so a tail session can tell instantly
 * whether the container rollout actually picked up the new image (the #412~
 * #418 train could never rule out "old image still serving").
 */
export const RUNNER_REV = "pilot-accuracy-5";

/** Forbidden action words handed to the planner (mirrors visual-run.mjs). */
export const FORBIDDEN_ACTIONS = [
  "payment", "pay", "checkout", "delete", "remove", "send", "invite",
  "publish", "deploy", "logout", "sign out",
  "결제", "구매", "삭제", "발행", "배포", "로그아웃",
];

async function collectCtas(page) {
  return page.$$eval("a, button, [role=button]", (els) =>
    els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
      })
      .slice(0, 200)
      .map((el) => ({ text: (el.innerText || el.textContent || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ") }))
      .filter((c) => c.text.length > 0)
      .map((c) => ({ text: c.text, selector: `text=${c.text}` })),
  );
}

async function collectInputs(page) {
  return page.$$eval("input, textarea", (els) =>
    els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const t = (el.getAttribute("type") || "text").toLowerCase();
        const ok = ["text", "search", "email", "tel", "url", "number", ""].includes(t) || el.tagName.toLowerCase() === "textarea";
        return r.width > 0 && r.height > 0 && ok;
      })
      .slice(0, 50)
      .map((el) => ({ type: (el.getAttribute("type") || "text").toLowerCase(), placeholder: (el.getAttribute("placeholder") || el.getAttribute("aria-label") || "").trim().slice(0, 80) }))
      .map((i) => ({ ...i, selector: i.placeholder ? `[placeholder="${i.placeholder}"]` : "input" })),
  );
}

// decideFromEvidence now lives in nondev-report.ts (shared + unit-tested).

/** Step NOTES. Like the step labels, these are quoted into the report prose. */
const STEP_NOTES = {
  ko: {
    unsafeSkipped: (cat) => `안전하지 않아 건너뜀 (${cat})`,
    noResults: "검색 결과/내용이 확인되지 않음 (또는 데이터 요청 실패)",
    networkFailed: "데이터 요청 실패가 관찰됨",
    actionFailed: (err) => `동작 실패: ${err}`,
    noChange: "동작 후 화면에 아무 변화가 없음",
    formFilled: (n, submit) => `양식의 칸 ${n}개를 채우고 "${submit}" 누르기`,
    formRejected: (sample) => `앱이 입력 안내로 되돌림: ${sample}`,
    reloadCheck: "새로고침 후에도 입력한 내용이 남아 있는지 확인",
    notPersisted: "새로고침하니 입력한 내용이 사라짐 — 화면만 바뀌고 실제 저장은 되지 않았을 가능성",
    partial: "사이트가 무거워 시간 안에 다 확인하지 못했어요 — 여기까지 본 내용만 담았어요",
  },
  en: {
    unsafeSkipped: (cat) => `Skipped — not safe to run (${cat})`,
    noResults: "No results/content appeared (or the data request failed)",
    networkFailed: "A data request was observed failing",
    actionFailed: (err) => `Action failed: ${err}`,
    noChange: "Nothing on the screen changed after the action",
    formFilled: (n, submit) => `Fill ${n} form fields and press "${submit}"`,
    formRejected: (sample) => `The app sent us back with an input message: ${sample}`,
    reloadCheck: "Check the entered content survives a page reload",
    notPersisted: "The entered content disappeared after a reload — the screen changed but nothing was actually saved",
    partial: "The site was heavy and couldn't be fully checked in time — this covers only what was seen so far",
  },
};

/**
 * Execute one inspection. Returns:
 *   { report, agentPrompt, decision, works, evidenceFiles: [{ name, path }] }
 * where `name` is the Stage 261 evidence name (screenshots/*.png | video/flow.webm)
 * and `path` is the absolute file path inside the container.
 *
 * sampleQuery has NO default here on purpose: planVisualFlow picks one from the
 * locale, and a default at this seam would silently win over it.
 */
export async function runInspection({ targetUrl, intent, outDir, sampleQuery, locale = "ko", budgetMs, runId, onPhase, signup, acceptancePlan, readOnly = false }) {
  const N = STEP_NOTES[locale === "en" ? "en" : "ko"];
  // E-corpus-1 phase log: one line per runner phase, elapsed-stamped, so the
  // LAST entry before silence names the exact operation that hangs.
  // ec1-dbg2: `wrangler tail`은 컨테이너 stdout을 포함하지 않는다(2026-07-20
  // 실측) — 그래서 onPhase 콜백으로 위상을 server.mjs에 노출하고, server가
  // hard-rail 실패 콜백의 error에 마지막 위상들을 실어 보낸다(in-band 진단).
  // PRIVACY: never log userKey/callbackToken — runId + target host + phase only.
  const t0 = Date.now();
  const tag = `[insp ${runId ?? "?"}]`;
  const plog = (msg) => {
    const line = `+${((Date.now() - t0) / 1000).toFixed(1)}s ${msg}`;
    console.log(`${tag} ${line}`);
    try {
      onPhase?.(line);
    } catch {
      /* diagnostics must never break the run */
    }
  };
  plog(`runner-rev=${RUNNER_REV} budgetMs=${budgetMs ?? "none"} locale=${locale}`);
  // E-corpus-1 (2026-07-19): soft deadline. When we cross it we stop driving NEW
  // steps and fall through to observe + verdict with whatever evidence exists —
  // a partial-but-honest report beats an empty timeout on heavy sites.
  const deadline = budgetMs && budgetMs > 0 ? Date.now() + budgetMs : Infinity;
  const overBudget = () => Date.now() > deadline;
  const shotsDir = join(outDir, "screenshots");
  const videoDir = join(outDir, "video");
  mkdirSync(shotsDir, { recursive: true });
  mkdirSync(videoDir, { recursive: true });

  plog("launch:start");
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } },
    // E-corpus-2 (2026-07-20): 위치권한 게이트 앱(golf-now류)은 권한 요청이
    // 미해결로 남으면 차단 화면에 갇혀 검수가 "무엇을 눌러야 할지 못 찾음"에서
    // 끝난다. 결정론 가짜 좌표(서울시청)를 부여해 권한 뒤의 실제 플로우를
    // 관찰한다. 위치는 읽기전용 신호 — forbidden-action 안전 레일과 무관.
    permissions: ["geolocation"],
    geolocation: { latitude: 37.5665, longitude: 126.978 },
  });
  const page = await context.newPage();
  plog("launch:done");

  const consoleErrors = [];
  const networkFailures = []; // real: app domain + its backend (drives verdict)
  const noiseFailures = []; // analytics/ads/fonts/telemetry (info only)
  const recordNet = (url, line) => (isNoiseResource(url) ? noiseFailures : networkFailures).push(line);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 300)));
  // An UNCAUGHT exception fires "pageerror", not "console" — without this, a
  // load-time crash that kills every handler (dead-button app) left
  // consoleErrors empty and the D9 crash conjunction could never fire
  // (2026-07-17 eval F4: js-crash fixture read as "확인 필요" instead of broken).
  page.on("pageerror", (err) => consoleErrors.push(`Uncaught ${String(err).slice(0, 300)}`));
  page.on("requestfailed", (r) => {
    const line = `${r.method()} ${r.url().slice(0, 200)} (${r.failure()?.errorText ?? "failed"})`;
    // 화면 이동으로 취소된 요청은 실패가 아니다(2026-12-06 — isAbortedRequest 머리말). 단, 같은 오류 이름(ERR_ABORTED)이
    // **서버가 4xx·5xx로 답한 스크립트·스타일**에도 붙는다(실측 p-gemini2: 앱의 tailwind·아이콘 파일이 404 → ERR_ABORTED).
    // 그것은 진짜 실패다 — 응답이 있었고 400 이상이면 센다. 응답 없이 끊긴 것만 "취소"로 본다.
    if (!isAbortedRequest(r.failure()?.errorText)) return recordNet(r.url(), line);
    r.response().then((resp) => { if (resp && resp.status() >= 400) recordNet(r.url(), line); }).catch(() => {});
  });
  page.on("response", (r) => r.status() >= 500 && recordNet(r.url(), `HTTP ${r.status()} ${r.url().slice(0, 200)}`));
  // H2 (2026-10-04): 앱이 **처리를 위해** 보낸 요청 수(데이터 요청·소켓·GET이 아닌 문서 제출). 분석·광고·폰트는 뺀다.
  let processingRequests = 0;
  page.on("request", (r) => {
    const t = r.resourceType();
    const meaningful = t === "xhr" || t === "fetch" || t === "websocket" || t === "eventsource" || (t === "document" && r.method() !== "GET");
    if (meaningful && !isNoiseResource(r.url())) processingRequests += 1;
  });

  const evidenceFiles = [];
  const stepOutcomes = [];
  // SI 티어 A5: 수용 기준(AC)별 시나리오 결과 — 핵심 흐름 뒤, 남은 예산 안에서만.
  const acceptanceResults = [];
  // AC 실패는 **판정 사다리에만** 실패로 들어간다(리포트 steps에는 넣지 않는다 — 라이브 2026-09-24:
  // stepFailed finding과 acNotConfirmed finding이 같은 AC를 두 번 말했다).
  const acceptanceStepFailures = [];
  const evidence = {
    urlLoaded: targetUrl,
    loadStatus: null,
    primaryActionFound: false,
    interacted: false,
    routeBeforeClick: null,
    routeAfterClick: null,
    routeChanged: false,
    consoleErrors,
    networkFailures,
    // D7/D9 (2026-07-17 accuracy eval): whether the driven action visibly
    // changed anything. null until an action ran and an observe measured it.
    visibleChangeAfterAction: null,
    consoleErrorCount: 0,
    // G4-① (2026-07-18): 입력한 내용이 새로고침을 살아남는가. null = 비적용/미측정.
    persistedAfterReload: null,
    // E-corpus-1 (2026-07-19): 시간 예산 초과로 일부 단계를 건너뛰었는가.
    timedOutPartial: false,
    // 2026-08-26: 어느 깊이까지 봤는가. "L1"=공개 화면만, "L3"=로그인 뒤까지.
    loginDepth: "L1",
    signupBlocker: null,
    signupBlockerMessage: null,
    /** 막힘을 사용자 언어의 "고칠 것"으로 옮긴 것(app_gap만 리포트에 오른다). */
    blockerFindings: null,
    // 2026-10-04 파일럿 사전 실측 신호(H1·H2·H4·H5). null = 측정 안 함(판정 무영향).
    pageNotFound: null,
    cannedResult: null,
    outputLanguageMismatch: null,
    needsUserCredential: null,
    errorNoticeAfterAction: null,
    storageNotShared: null,
    sharingExpected: null,
    formHalfDriven: null,
    readOnlySkippedInput: null,
  };
  /** 리포트용 상세(판정용 boolean과 분리). */
  const pilotSignals = { cannedResult: null, outputLanguageMismatch: null, needsUserCredential: null };
  let missingIndexFile = false;

  // E-corpus-1 재작성 (2026-07-19, #415): 예산에 도달하면 컨텍스트를 강제 종료해
  // 진행 중이던 Playwright 작업을 "Target closed"로 터뜨린다 → 아래 catch가 지금까지
  // 모은 evidence로 무조건 판정을 만들어 반환한다. 개별 작업(innerText/$$eval/
  // screenshot/waitForTimeout)이 예산 가드를 우회해도(무거운 사이트) server.mjs의
  // hard 4분 레일에 닿기 전에 부분 리포트가 반드시 나온다 — 빈손 타임아웃 제거의 핵심.
  let killTimer = null;
  if (deadline !== Infinity) {
    killTimer = setTimeout(() => {
      plog("killTimer:FIRED — browser.close() forcing");
      evidence.timedOutPartial = true;
      // context.close()는 graceful이라 무한 hang(무거운 사이트의 innerText/
      // $$eval 등)을 못 깬다 — browser.close()로 브라우저 프로세스를 강제
      // 종료해 진행 중 모든 작업을 즉시 터뜨린다(아래 catch로 빠짐).
      browser
        .close()
        .then(() => plog("killTimer:browser.close() resolved"))
        .catch((err) => plog(`killTimer:browser.close() rejected: ${String(err?.message ?? err).slice(0, 120)}`));
    }, budgetMs);
  }

  async function snap(name) {
    const p = join(shotsDir, name);
    try {
      await page.screenshot({ path: p, fullPage: false });
      evidenceFiles.push({ name: `screenshots/${name}`, path: p });
    } catch (err) {
      plog(`snap:${name} failed: ${String(err?.message ?? err).slice(0, 80)}`);
    }
  }

  try {
    // E-corpus-1: goto도 남은 예산 안에서만 기다린다(무거운 사이트가 여기서
    // 30s를 다 먹는 걸 막는다). 예산이 있으면 그 이하로 캡.
    const gotoTimeout = deadline === Infinity ? 30000 : Math.max(8000, Math.min(30000, deadline - Date.now() - 5000));
    plog(`goto:start timeout=${gotoTimeout}ms host=${safeLogHost(targetUrl)}`);
    const resp = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: gotoTimeout });
    evidence.loadStatus = resp ? resp.status() : null;
    evidence.routeBeforeClick = page.url();
    plog(`goto:done status=${evidence.loadStatus}`);
    // E-corpus-1: 이후 모든 Playwright 작업(click/waitForLoadState/reload 등)이
    // 남은 예산 안에서 timeout하도록 기본 타임아웃을 예산에 건다 — 개별 작업이
    // hang해 hard 4분 레일(빈손 실패)까지 가는 걸 막는 핵심 안전장치.
    if (deadline !== Infinity) {
      page.setDefaultTimeout(Math.max(3000, Math.min(8000, deadline - Date.now())));
    }
    await page.waitForTimeout(1800);
    plog("snap:initial start");
    await snap("step-00-initial.png");

    // ★H1 (2026-10-04 파일럿 v0·Gemini): 첫 문서가 404 등(로그인 벽 401/403/407 제외)이거나, 200이어도 호스트의
    //  "배포 없음" 안내 페이지면 **앱이 없다**. 그 안내 페이지의 문서·지원 링크를 앱처럼 누르지 않는다(종전엔
    //  v0의 VIEW DOCUMENTATION, Gemini의 Netlify 지원 링크를 눌러 broken_route를 만들었다).
    const statusNotFound = !!evidence.loadStatus && evidence.loadStatus >= 400 && evidence.loadStatus < 500 && !isLoginWallStatus(evidence.loadStatus);
    const firstBody = await page.locator("body").innerText().catch(() => "");
    const phraseNotFound = !statusNotFound && looksLikeHostNotFoundPage(firstBody);
    // 2026-10-05 (Gemini): 정적 호스트 맨 위 404 → 첫 화면 파일(index.html) 없음이 가장 흔한 원인.
    missingIndexFile = statusNotFound && looksLikeMissingIndexFile(targetUrl, evidence.loadStatus, firstBody);
    const appMissing = statusNotFound || phraseNotFound;
    if (phraseNotFound) evidence.pageNotFound = true;
    if (appMissing) plog(`notfound:skip-drive status=${evidence.loadStatus} phrase=${phraseNotFound}`);

    // ★로그인 뒤까지 들어가기 (2026-08-26) — **명시적 동의가 있을 때만.**
    //
    //  남의 앱에 계정을 만드는 일이라 기본은 꺼짐이다. 실패해도 던지지 않는다:
    //  캡차·결제·메일 미도착에서 멈추면 "로그인 뒤는 못 봤습니다"로 돌아갈 뿐이고,
    //  그건 지금도 하는 말이라 나빠지지 않는다. 있던 기능을 잃는 것이 더 나쁘다.
    if (signup?.enabled && !appMissing) {
      plog("signup:start");
      const r = await attemptSignup({
        page,
        runId: signup.runId,
        mailDomain: signup.mailDomain,
        callbackBaseUrl: signup.callbackBaseUrl,
        internalToken: signup.internalToken,
        locale,
        plog,
      });
      evidence.loginDepth = r.ok ? "L3" : "L1";
      if (r.ok) {
        plog(`signup:ok as ${r.email}`);
      } else {
        evidence.signupBlocker = r.blocker;
        evidence.signupBlockerMessage = r.message;
        const bf = blockerToFinding(r.blocker, locale);
        evidence.blockerFindings = [bf];
        plog(`signup:blocked ${r.blocker}`);
      }
      // 가입 여정 뒤에는 화면이 달라져 있다 — 검수 대상 주소로 되돌아가 시작한다.
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1500);
    }

    drive: {
    if (appMissing) break drive;
    plog("collect:ctas start");
    const ctas = await collectCtas(page);
    plog(`collect:ctas done n=${ctas.length}`);
    plog("collect:inputs start");
    const inputs = await collectInputs(page);
    plog(`collect:inputs done n=${inputs.length}`);

    // 보기 전용 런: 입력 칸을 계획에서 뺀다 — 값을 넣지도, Enter로 내지도 않는다(버튼 누르기는 한다, agent 엔진과 같은 선).
    if (readOnly && inputs.length > 0) {
      evidence.readOnlySkippedInput = true;
      plog(`readonly:skipped inputs=${inputs.length}`);
    }
    const plan = planVisualFlow({
      intentAnchor: intent,
      ctas: ctas.map((c) => ({ text: c.text, selector: c.selector })),
      inputs: readOnly ? [] : inputs,
      forbidden: FORBIDDEN_ACTIONS,
      sampleQuery,
      locale,
    });
    evidence.primaryActionFound = plan.some((s) => s.action === "click" || s.action === "type");

    // E-corpus-1: goto+collect에서 이미 예산을 넘겼으면 구동 스텝을 아예 시작하지
    // 않는다(첫 화면 관찰만으로 정직 판정 — 무거운 사이트는 여기서 끝난다).
    if (overBudget()) {
      evidence.timedOutPartial = true;
      plog("budget:exceeded before drive steps");
    }

    // D7: success is measured as CHANGE from this baseline (body text or
    // route), never as an absolute page size — the old `bodyLen > 200` check
    // failed every small app card regardless of actual behavior.
    const bodyTextAt = async () => (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    /**
     * ★"추가형 흐름"을 가르는 측정 (2026-08-26).
     *
     * 지속성 검사의 원래 의도는 **"추가한 것이 남아 있는가"** 인데, 종전 관문은
     * "본문에 입력값이 들어 있는가"였다. 그건 너무 약하다 — 단위 변환기에 `5`를
     * 넣으면 결과가 "5 km = 3.11 miles"라 관문을 통과하고, 새로고침하면 당연히
     * 사라지므로 **작동하는 앱이 "낙관적 유령"으로 오판**됐다(F2 실측).
     *
     * 진짜 구분점은 **모음이 자랐는가**다: 기록장은 목록에 항목이 **추가**되고,
     * 변환기는 결과 한 칸이 **교체**된다. 저장할 것이 없는 앱에 저장을 요구하지 않는다.
     */
    const countCollectionItems = async () =>
      page.evaluate(() => document.querySelectorAll("li, tbody tr, [role='listitem']").length).catch(() => 0);
    plog(`plan:built steps=${plan.length} bodyBefore:start`);
    const bodyBefore = await bodyTextAt();
    const itemsBefore = await countCollectionItems();
    plog(`baseline:items=${itemsBefore}`);
    plog(`bodyBefore:done len=${bodyBefore.length}`);
    // D6: when the plan submits via a CLICK step, Enter after typing would
    // double-submit (or submit an incomplete form) — press Enter only when
    // typing is the plan's only driver.
    // 2026-12-04 양식 채우기: 칸이 여러 개인 양식은 한 칸 + Enter 대신 끝까지 채워 내 본다(시험 데이터 동의가 있을 때만).
    // 해냈으면 아래의 한 칸짜리 계획은 돌리지 않는다. 못 했으면(낼 단추를 못 찾음 등) 종전 계획으로 돌아간다.
    let formRun = null;
    if (!readOnly && !overBudget() && inputs.length >= 2) {
      try {
        formRun = await driveForm(page, {
          browser, targetUrl, forbidden: FORBIDDEN_ACTIONS, classifyActionSafety, settleBody, deadline, plog,
          snap: async (name) => snap(name),
        });
      } catch (err) {
        plog(`form:failed ${String(err?.message ?? err).slice(0, 120)}`);
        formRun = null;
      }
      if (formRun && !formRun.applied) plog(`form:skipped ${formRun.reason}`);
    }
    const formDone = !!formRun && formRun.applied;
    if (formDone) {
      evidence.primaryActionFound = true;
      evidence.interacted = true;
      evidence.visibleChangeAfterAction = formRun.outcome !== "no_change";
      evidence.routeAfterClick = page.url();
      stepOutcomes.push({ label: N.formFilled(formRun.filled, formRun.submitText), ok: formRun.outcome === "accepted", ...(formRun.outcome === "no_change" ? { note: N.noChange } : formRun.outcome === "rejected" ? { note: N.formRejected(formRun.rejectSample ?? "") } : {}) });
      // 낸 뒤 새로 보인 글이 오류 안내면(H7) 통과로 넘기지 않는다 — 아래 결과 화면 신호 블록은 양식 흐름에서는 돌지 않는다
      // (시간 확인 때문에 화면을 다시 열어, 그때는 낸 직후 화면이 아니다).
      const formErr = formRun.outcome === "accepted" ? detectErrorNotice(formRun.added) : null;
      if (formErr) {
        evidence.errorNoticeAfterAction = true;
        pilotSignals.errorNotice = formErr;
        plog("form:error-notice");
      }
      if (formRun.outcome === "rejected") {
        evidence.formHalfDriven = true;
        pilotSignals.formRejected = { sample: formRun.rejectSample ?? "" };
      }
      if (formRun.outcome === "accepted" && formRun.slotText && formRun.slotSameBrowser === true && formRun.slotOtherBrowser === false) {
        const sharingExpected = intentNeedsSharing(intent);
        evidence.storageNotShared = true;
        evidence.sharingExpected = sharingExpected;
        pilotSignals.storageNotShared = { slot: formRun.slotText, sharingExpected };
      }
    }
    const drivePlan = formDone ? [] : plan;
    const planHasClick = drivePlan.some((s) => s.action === "click");
    // H6: 입력 칸이 둘 이상인 양식인데 누를 버튼을 못 골라 한 칸 + Enter만 하게 된다 — 제출까지 해 본 것이 아니다.
    if (!formDone && !planHasClick && inputs.length >= 2 && plan.some((s) => s.action === "type")) {
      evidence.formHalfDriven = true;
      plog(`form:half-driven inputs=${inputs.length}`);
    }
    const requestsAtDriveStart = processingRequests;

    let stepIdx = 0;
    for (const step of drivePlan) {
      // E-corpus-1: 예산을 넘겼으면 남은 구동 스텝(click/type)은 건너뛰되
      // observe 스텝은 판정에 필요하므로 계속 실행한다(break 아님 — 마지막
      // 관찰까지 도달해 지금 화면 기준으로 정직하게 판정).
      if (overBudget() && step.action !== "observe") {
        evidence.timedOutPartial = true;
        continue;
      }
      stepIdx += 1;
      const shotName = `step-${String(stepIdx).padStart(2, "0")}.png`;
      plog(`step:${stepIdx}/${plan.length} ${step.action} start`);
      try {
        if (step.action === "click") {
          const safety = classifyActionSafety(step.targetText);
          if (!safety.safe) {
            stepOutcomes.push({ label: step.label, ok: false, note: N.unsafeSkipped(safety.category) });
            continue;
          }
          const how = await clickControlByText(page, step.targetText, { timeout: 8000 });
          plog(`click:by=${how}`);
          evidence.interacted = true;
          await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(1500);
          evidence.routeAfterClick = page.url();
          evidence.routeChanged = evidence.routeAfterClick !== evidence.routeBeforeClick;
          await snap(shotName);
          stepOutcomes.push({ label: step.label, ok: true });
        } else if (step.action === "type") {
          const field = step.placeholder ? page.getByPlaceholder(step.placeholder).first() : page.locator("input").first();
          await field.fill(step.value, { timeout: 8000 });
          if (!planHasClick) await field.press("Enter").catch(() => {});
          evidence.interacted = true;
          await page.waitForTimeout(1800);
          await snap(shotName);
          // The type step itself only claims "the value went in" — whether
          // anything HAPPENED is the observe step's job (D7 change check).
          stepOutcomes.push({ label: step.label, ok: true });
        } else {
          await snap(shotName);
          // D7: judge by change, not size. An action that changed neither the
          // body text nor the route did nothing observable.
          plog("observe:bodyNow start");
          const bodyNow = await bodyTextAt();
          plog(`observe:bodyNow done len=${bodyNow.length}`);
          const visibleChange = bodyNow !== bodyBefore || evidence.routeChanged;
          if (evidence.interacted) evidence.visibleChangeAfterAction = visibleChange;
          const ok = networkFailures.length === 0 && (!evidence.interacted || visibleChange);
          const note = networkFailures.length ? N.networkFailed : ok ? undefined : N.noChange;
          stepOutcomes.push({ label: step.label, ok, note });
        }
      } catch (err) {
        plog(`step:${stepIdx} ${step.action} failed: ${String(err?.message ?? err).slice(0, 120)}`);
        await snap(shotName);
        stepOutcomes.push({ label: step.label, ok: false, note: N.actionFailed(String(err).slice(0, 100)) });
      }
      plog(`step:${stepIdx}/${plan.length} ${step.action} done`);
    }

    // G4-① (2026-07-18): 지속성 확인 — 내용을 "추가"한 플로우(입력한 텍스트가
    // 화면에 나타남 + 액션 후 변화 관찰)에서만, 새로고침 후에도 그 텍스트가
    // 남아 있는지 본다. 낙관적 UI만 있고 저장이 없는 앱(Potemkin의 마지막
    // 형태)을 잡는 최종 시험. 전제가 하나라도 빠지면(검색 플로우, 라우트 이동,
    // 마커 미노출) null 유지 — 측정 안 된 것은 절대 판정에 영향을 주지 않는다.
    const typedStep = drivePlan.find((s) => s.action === "type");
    let persistenceChecked = false;
    if (
      typedStep &&
      !overBudget() && // E-corpus-1: 지속성 확인은 reload가 필요해 비싸다 — 예산 초과 시 생략(측정 null 유지).
      evidence.interacted &&
      evidence.visibleChangeAfterAction === true &&
      !evidence.routeChanged
    ) {
      try {
        plog("persist:check start");
        const itemsAfter = await countCollectionItems();
        const collectionGrew = itemsAfter > itemsBefore;
        plog(`persist:gate itemsBefore=${itemsBefore} itemsAfter=${itemsAfter} grew=${collectionGrew}`);
        // ★관문: **모음이 자란 흐름에서만** 지속성을 묻는다. 자라지 않았다면 이 앱은
        //  애초에 "추가"를 하는 앱이 아니므로(계산기·변환기·조회 화면) 저장을
        //  요구하는 것 자체가 틀렸다 — null 유지로 판정에 영향을 주지 않는다.
        if (collectionGrew) {
          persistenceChecked = true;
          plog("persist:reload start");
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 });
          await page.waitForTimeout(1800);
          await snap(`step-${String(stepIdx + 1).padStart(2, "0")}-reload.png`);
          const bodyReload = await bodyTextAt();
          const itemsReload = await countCollectionItems();
          // 추가된 항목이 살아남았는가. 개수가 먼저이고(정렬·페이지네이션에 강함),
          // 텍스트 잔존은 보조 신호다.
          evidence.persistedAfterReload = itemsReload > itemsBefore || bodyReload.includes(typedStep.value);
          plog(`persist:result itemsReload=${itemsReload} persisted=${evidence.persistedAfterReload}`);
          stepOutcomes.push({
            label: N.reloadCheck,
            ok: evidence.persistedAfterReload,
            note: evidence.persistedAfterReload ? undefined : N.notPersisted,
          });
        }
      } catch (err) {
        plog(`persist:check failed: ${String(err?.message ?? err).slice(0, 80)}`);
        /* best-effort — 측정 실패는 null 유지 */
      }
    }

    // ── 2026-10-04 파일럿 사전 실측: 결과 화면 신호(H5 → H4 → H2) ─────────────────────
    // 핵심 동작을 실제로 눌렀고 무언가 바뀐 흐름에서만 본다. 측정 실패는 null 유지(판정 무영향).
    if (!formDone && evidence.interacted && evidence.visibleChangeAfterAction === true && !persistenceChecked && !overBudget()) {
      try {
        const typed = typedStep?.value ?? "";
        const settled1 = await settleBody(page, deadline);
        const added1 = addedTokens(bodyBefore, settled1, typed);
        const addedText1 = [...added1].join(" ");
        const requests1 = processingRequests - requestsAtDriveStart;
        plog(`signals:run1 added=${added1.size} requests=${requests1}`);

        // H5: 사용자 자격 증명(API 키 등)을 요구하는 안내가 떴는가.
        const gate = detectCredentialGate(addedText1);
        if (gate) {
          evidence.needsUserCredential = true;
          pilotSignals.needsUserCredential = gate;
          plog("signals:credential-gate");
        }
        // H7 (2026-12-04): 오류 안내로 보이는 글이 새로 떴는가(자격 증명 안내와 겹치면 그쪽이 더 구체적이라 건너뛴다).
        const errNotice = gate ? null : detectErrorNotice(addedLines(bodyBefore, settled1));
        if (errNotice) {
          evidence.errorNoticeAfterAction = true;
          pilotSignals.errorNotice = errNotice;
          plog("signals:error-notice");
        }
        // H4: 결과 글이 화면과 다른 언어인가.
        const lang = detectOutputLanguageMismatch(bodyBefore, addedText1);
        if (lang) {
          evidence.outputLanguageMismatch = true;
          pilotSignals.outputLanguageMismatch = lang;
          plog(`signals:language-mismatch ${lang.found}`);
        }
        // H2: 입력을 바꿔 한 번 더 — 같은 결과 + 처리 요청 0이면 껍데기. 자격 증명 막힘·네트워크 실패면 건너뛴다.
        // 2026-11-29 라이브 실측: 버튼 없이 Enter로 내는 흐름(입력 → 관찰)은 여기서 빠져 있었고, 이 신호를 만든
        // 바로 그 파일럿 ChatGPT 앱이 프로덕션에서 "문제를 찾지 못했어요"로 나왔다. 클릭이 없는 계획도 본다.
        if (typedStep && !gate && networkFailures.length === 0 && !overBudget()) {
          const value2 = variantTypedValue(typed);
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
          await page.waitForTimeout(1500);
          const base2 = await bodyTextAt();
          const reqStart2 = processingRequests;
          for (const step of plan) {
            if (step.action === "type") {
              const field = step.placeholder ? page.getByPlaceholder(step.placeholder).first() : page.locator("input").first();
              await field.fill(value2, { timeout: 8000 });
              // 첫 실행과 같은 방식으로 낸다(D6): 클릭 단계가 없을 때만 Enter.
              if (!planHasClick) await field.press("Enter").catch(() => {});
            } else if (step.action === "click") {
              if (!classifyActionSafety(step.targetText).safe) continue;
              await clickControlByText(page, step.targetText, { timeout: 8000 });
              await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
            }
          }
          const settled2 = await settleBody(page, deadline);
          const added2 = addedTokens(base2, settled2, value2);
          const requests2 = processingRequests - reqStart2;
          const canned = isCannedResult({ added1, added2, requests1, requests2 });
          plog(`signals:run2 added=${added2.size} requests=${requests2} canned=${canned}`);
          evidence.cannedResult = canned;
          if (canned) pilotSignals.cannedResult = { intentMentionsReview: intentMentionsReview(intent) };
        }
      } catch (err) {
        plog(`signals:failed: ${String(err?.message ?? err).slice(0, 100)}`);
      }
    }
    } // end drive (H1: 앱이 없으면 여기까지 건너뛴다)

    // ── SI 티어 A5: 수용 기준 시나리오 ─────────────────────────────────────
    // 지시서가 있으면 AC마다 "무엇을 눌러 무엇이 보여야 하는가"가 적혀 있다. 핵심 흐름을
    // 마친 뒤 남은 예산 안에서 하나씩 돌린다. 어휘는 판정 사다리와 같은 입장:
    //  - broken       = 시나리오 중 실패 신호(네트워크 실패·크래시 결합)가 있었다
    //  - not_confirmed = 단계를 끝까지 못 갔거나 아무 변화가 없었다 (고장 아님)
    //  - no_problem   = 단계를 밟았고 실패 신호 없이 화면이 반응했다
    //  - not_run      = 예산 부족
    // 핵심 흐름의 evidence(networkFailures 등)와 섞지 않는다 — 시나리오는 자기 페이지에서
    // 자기 실패만 센다. 다만 broken/not_confirmed는 stepOutcomes에도 실패로 남겨 판정
    // 사다리가 "다 확인했다"고 말하지 못하게 한다.
    if (!appMissing && Array.isArray(acceptancePlan) && acceptancePlan.length > 0) {
      plog(`acceptance:start n=${acceptancePlan.length}`);
      for (const sc of acceptancePlan) {
        if (overBudget()) {
          acceptanceResults.push({ acceptanceId: sc.acceptanceId, featureTitle: sc.featureTitle, then: sc.then, status: "not_run", note: "budget" });
          continue;
        }
        const r = await runAcceptanceScenario({ context, targetUrl, sc, locale, deadline, plog, shotsDir, evidenceFiles, readOnly });
        acceptanceResults.push(r);
        if (r.status === "broken" || r.status === "not_confirmed") {
          acceptanceStepFailures.push({ label: `${sc.acceptanceId} ${sc.featureTitle}`, ok: false, note: r.note });
        }
      }
      plog(`acceptance:done ${acceptanceResults.map((r) => `${r.acceptanceId}=${r.status}`).join(",")}`);
    }

    // E-corpus-1: 예산 초과로 조기 종료했으면 정직하게 남긴다 — 이 스텝이
    // classifyFindings의 stepFailed로 잡혀 리포트에 "다 못 봤다"가 드러나고,
    // decideFromEvidence는 부분 증거 기준으로 (interacted면 UAR, 아니면 Needs
    // Clarification) 판정한다. 빈손 실패가 아니다.
    if (evidence.timedOutPartial) {
      stepOutcomes.push({ label: N.partial, ok: false, note: N.partial });
    }
  } catch (err) {
    // #415: 여기서 절대 다시 던지지 않는다 — 지금까지의 evidence로 판정한다.
    plog(`outer-catch: timedOutPartial=${evidence.timedOutPartial} err=${String(err?.message ?? err).slice(0, 120)}`);
    if (evidence.timedOutPartial) {
      // killTimer가 컨텍스트를 강제 종료한 경우 = 예산 초과 → 정직한 부분 리포트.
      if (!stepOutcomes.some((s) => s.label === N.partial)) {
        stepOutcomes.push({ label: N.partial, ok: false, note: N.partial });
      }
    } else {
      // 예산과 무관한 조기 실패(로드 자체 실패 등) — evidence(networkFailures/
      // loadStatus)가 이미 사실을 담고 있으니 판정 사다리에 맡긴다.
      stepOutcomes.push({ label: N.actionFailed(String(err?.message ?? err).slice(0, 100)), ok: false });
    }
  } finally {
    // ec1-fix1 (2026-07-20, in-band 트레이스로 확정): F7 hang의 실제 지점은
    // 검수 중이 아니라 여기 — context.close()가 recordVideo 파이널라이즈에서
    // 영영 안 풀린다(0.25 vCPU + 무거운 애니메이션 페이지; 검수 자체는 +50s에
    // 정상 완료, 트레이스 마지막 라인 "finally:context.close start" 후 190s
    // 침묵 → hard rail). 이전 코드는 close 전에 killTimer부터 해제해 구조
    // 수단까지 없앴다(#412~#418이 전부 빗나간 이유 — "검수 중 hang" 가정).
    //
    // 수정: close류는 전부 raceOrNull(타임아웃 레이스)로 감싸 리포트 반환을
    // 절대 막지 않는다. 못 죽인 Chromium은 per-run 컨테이너의 sleepAfter와
    // 함께 죽는다(원래 계약). killTimer는 close 시도가 끝난 뒤에 해제한다.
    plog("finally:context.close start");
    await raceOrNull(context.close().catch(() => {}), 15000, "finally:context.close", plog);
    plog("finally:browser.close start");
    await raceOrNull(browser.close().catch(() => {}), 10000, "finally:browser.close", plog);
    if (killTimer) clearTimeout(killTimer);
    plog("finally:closed");
  }

  // Save the recorded video next to the screenshots. context.close()가 위에서
  // 타임아웃했다면 비디오는 파이널라이즈 안 됐을 수 있다 — path() 대기도
  // 레이스로 캡(비디오는 선택 증거, 리포트를 볼모로 잡지 않는다).
  try {
    plog("video:path start");
    const vp = await raceOrNull(
      Promise.resolve(page.video()?.path()).catch(() => null),
      5000,
      "video:path",
      plog,
    );
    if (vp && existsSync(vp)) {
      const dest = join(videoDir, "flow.webm");
      copyFileSync(vp, dest);
      evidenceFiles.push({ name: "video/flow.webm", path: dest });
    }
    plog("video:done");
  } catch (err) {
    plog(`video:failed: ${String(err?.message ?? err).slice(0, 80)}`);
  }

  evidence.consoleErrorCount = consoleErrors.length;
  // AC 실패도 "다 확인했다"를 막아야 하므로 판정에는 합쳐 넣는다(리포트 steps와는 분리).
  const decision = decideFromEvidence(evidence, stepOutcomes.concat(acceptanceStepFailures));
  plog(`decision=${decision} timedOutPartial=${evidence.timedOutPartial}`);
  const reportInput = {
    targetUrl,
    intentAnchor: intent,
    loadStatus: evidence.loadStatus,
    primaryActionFound: evidence.primaryActionFound,
    interacted: evidence.interacted,
    routeAfterClick: evidence.routeAfterClick,
    routeChanged: evidence.routeChanged,
    consoleErrors,
    networkFailures,
    noiseFailures,
    decision,
    steps: stepOutcomes,
    // ★계정 준비가 막혔다면 그 이유를 리포트로 넘긴다 — 앱의 누락이면 "고칠 것"이
    //  되고, 정당한 선택(캡차·유료)이나 우리 사정이면 오르지 않는다.
    ...(evidence.blockerFindings?.length ? { blockerFindings: evidence.blockerFindings } : {}),
    // SI 티어 A5: 수용 기준별 결과(없으면 필드 자체가 없다 → 종전 리포트).
    ...(acceptanceResults.length ? { acceptanceResults } : {}),
    // 2026-10-04 파일럿 사전 실측 신호 — 있을 때만 싣는다(없으면 종전 리포트와 같다).
    ...(evidence.pageNotFound ? { pageNotFound: true } : {}),
    ...(missingIndexFile ? { missingIndexFile: true } : {}),
    ...(pilotSignals.cannedResult ? { cannedResult: pilotSignals.cannedResult } : {}),
    ...(evidence.formHalfDriven ? { formHalfDriven: true } : {}),
    ...(evidence.readOnlySkippedInput ? { readOnlySkippedInput: true } : {}),
    ...(pilotSignals.outputLanguageMismatch ? { outputLanguageMismatch: pilotSignals.outputLanguageMismatch } : {}),
    ...(pilotSignals.needsUserCredential ? { needsUserCredential: pilotSignals.needsUserCredential } : {}),
    ...(pilotSignals.errorNotice ? { errorNoticeAfterAction: pilotSignals.errorNotice } : {}),
    ...(pilotSignals.formRejected ? { formRejected: pilotSignals.formRejected } : {}),
    ...(pilotSignals.storageNotShared ? { storageNotShared: pilotSignals.storageNotShared } : {}),
  };
  const report = buildNonDevReport(reportInput, locale);
  const agentPrompt = buildAgentFixPrompt(reportInput, locale);

  return { report, agentPrompt, decision, works: report.works, evidenceFiles };
}

/**
 * 2026-10-04 (H2·H4·H5): 결과가 다 그려질 때까지 기다린 본문. 1초마다 보고 두 번 연속 같고 "검사 중/분석 중" 같은
 * 진행 문구가 없으면 멈춘다(최대 12초, 남은 예산 안). 껍데기 검사기는 1~9초 뒤에 결과를 그린다 — 진행 중 화면끼리
 * 비교하면 진짜 점검기도 "같은 결과"로 보인다.
 */
// 2026-11-29: "…하고 있습니다"·"…하는 중"·"잠시만" 형태도 진행 중이다 — 파일럿 ChatGPT 앱의 "검사하고 있습니다" 화면을
// 결과로 읽어 두 번째 시도가 첫 결과와 달라 보였고, 껍데기(H2)를 놓쳤다.
export const IN_PROGRESS_RE = /검사\s*중|분석\s*중|진단\s*중|점검\s*중|확인\s*중|불러오는\s*중|로딩|(검사|분석|진단|점검|확인|처리|생성|준비|계산|작성)하고\s*있|하는\s*중|잠시만|loading|analyzing|checking|processing|please wait/i;
async function settleBody(page, deadline) {
  const read = async () => (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  const until = Math.min(Date.now() + 12000, deadline === Infinity ? Infinity : deadline - 3000);
  let prev = await read();
  // 연속 두 번 같아야 멈춘 것으로 본다 — 한 번만 같으면 진행 표시가 뜨기 직전의 화면일 수 있다.
  let same = 0;
  while (Date.now() < until) {
    await page.waitForTimeout(1000);
    const now = await read();
    same = now === prev ? same + 1 : 0;
    if (same >= 2 && !IN_PROGRESS_RE.test(now)) return now;
    prev = now;
  }
  return prev;
}

/**
 * ec1-fix1: resolve `promise` or fall through as null after `ms` — never
 * throws, never blocks. Cleanup(close/video) 경로 전용: 리포트 반환이 어떤
 * Playwright 정리 작업의 볼모도 되지 않게 하는 레이스.
 */
function raceOrNull(promise, ms, label, plog) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => {
        plog?.(`${label}:TIMEOUT after ${ms}ms — proceeding without it`);
        resolve(null);
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Host-only URL for log lines (never the full URL — query strings can carry tokens). */
function safeLogHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

/**
 * SI 티어 A5: 수용 기준 시나리오 하나를 자기 페이지에서 돌린다.
 * 안전 레일은 핵심 흐름과 동일(forbidden 리스트로 계획, 클릭 시 classifyActionSafety 재확인).
 * 절대 throw하지 않는다 — 실패는 결과의 status로만 돌아간다.
 */
async function runAcceptanceScenario({ context, targetUrl, sc, locale, deadline, plog, shotsDir, evidenceFiles, readOnly = false }) {
  const N = STEP_NOTES[locale === "en" ? "en" : "ko"];
  const base = { acceptanceId: sc.acceptanceId, featureTitle: sc.featureTitle, then: sc.then };
  // 시나리오당 예산: 남은 시간을 넘기지 않고 최대 40초.
  const remaining = deadline === Infinity ? 40000 : deadline - Date.now();
  const budget = Math.min(40000, remaining);
  if (budget < 8000) return { ...base, status: "not_run", note: "budget" };
  const scDeadline = Date.now() + budget;
  const over = () => Date.now() > scDeadline;
  const tag = String(sc.acceptanceId).replace(/[^A-Za-z0-9-]/g, "");
  let page = null;
  const netFailures = [];
  const consoleErrors = [];
  try {
    page = await context.newPage();
    page.setDefaultTimeout(Math.max(3000, Math.min(8000, budget)));
    page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 200)));
    page.on("pageerror", (err) => consoleErrors.push(`Uncaught ${String(err).slice(0, 200)}`));
    page.on("requestfailed", (r) => {
      if (isNoiseResource(r.url())) return;
      const line = `${r.method()} ${r.url().slice(0, 160)} (${r.failure()?.errorText ?? "failed"})`;
      if (!isAbortedRequest(r.failure()?.errorText)) return void netFailures.push(line);
      r.response().then((resp) => { if (resp && resp.status() >= 400) netFailures.push(line); }).catch(() => {});
    });
    page.on("response", (r) => r.status() >= 500 && !isNoiseResource(r.url()) && netFailures.push(`HTTP ${r.status()} ${r.url().slice(0, 160)}`));
    plog(`acceptance:${tag} goto`);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: Math.max(5000, Math.min(20000, budget - 3000)) });
    await page.waitForTimeout(1200);
    const ctas = await collectCtas(page);
    const inputs = readOnly ? [] : await collectInputs(page);
    const plan = planVisualFlow({
      intentAnchor: sc.anchor,
      ctas: ctas.map((c) => ({ text: c.text, selector: c.selector })),
      inputs,
      forbidden: FORBIDDEN_ACTIONS,
      locale,
    });
    const bodyBefore = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const routeBefore = page.url();
    // 페이지를 열 때부터 난 오류(예: 하이드레이션)는 이 AC의 동작 탓이 아니다 — 기준선.
    const netBase = netFailures.length;
    const errBase = consoleErrors.length;
    let interacted = false;
    let failedStep = null;
    let idx = 0;
    for (const step of plan) {
      if (over()) { failedStep = "budget"; break; }
      idx += 1;
      const shot = `ac-${tag}-step-${String(idx).padStart(2, "0")}.png`;
      try {
        if (step.action === "click") {
          const safety = classifyActionSafety(step.targetText);
          if (!safety.safe) { failedStep = N.unsafeSkipped(safety.category); break; }
          await clickControlByText(page, step.targetText, { timeout: 6000 });
          interacted = true;
          await page.waitForLoadState("domcontentloaded", { timeout: 6000 }).catch(() => {});
          await page.waitForTimeout(1200);
        } else if (step.action === "type") {
          const field = step.placeholder ? page.getByPlaceholder(step.placeholder).first() : page.locator("input").first();
          await field.fill(step.value, { timeout: 6000 });
          if (!plan.some((s) => s.action === "click")) await field.press("Enter").catch(() => {});
          interacted = true;
          await page.waitForTimeout(1500);
        }
        const p = join(shotsDir, shot);
        await page.screenshot({ path: p, fullPage: false }).then(() => evidenceFiles.push({ name: `screenshots/${shot}`, path: p })).catch(() => {});
      } catch (err) {
        failedStep = N.actionFailed(String(err?.message ?? err).slice(0, 100));
        // 실패한 그 순간의 화면이 가장 중요한 증거다 — 성공 때만 찍으면 실패 리포트가 빈손이 된다(라이브 2026-09-24).
        const p = join(shotsDir, shot);
        await page.screenshot({ path: p, fullPage: false }).then(() => evidenceFiles.push({ name: `screenshots/${shot}`, path: p })).catch(() => {});
        break;
      }
    }
    if (idx === 0) {
      // 계획된 단계가 하나도 없었어도(주요 동작 못 찾음) 첫 화면은 남긴다.
      const shot = `ac-${tag}-step-00.png`;
      const p = join(shotsDir, shot);
      await page.screenshot({ path: p, fullPage: false }).then(() => evidenceFiles.push({ name: `screenshots/${shot}`, path: p })).catch(() => {});
    }
    const bodyAfter = await page.evaluate(() => document.body?.innerText ?? "").catch(() => bodyBefore);
    const changed = bodyAfter !== bodyBefore || page.url() !== routeBefore;
    // A5.2(라이브 E2E 2026-09-25): 동작 **뒤에** 새로 난 오류만 이 AC의 결함으로 센다.
    const newNet = netFailures.slice(netBase);
    const newErr = consoleErrors.slice(errBase);
    const crashed = interacted && !changed && newErr.length > 0;
    if (newNet.length > 0 || crashed) {
      return { ...base, status: "broken", note: (newNet[0] ?? newErr[0] ?? "").slice(0, 200) };
    }
    if (failedStep) return { ...base, status: "not_confirmed", note: String(failedStep).slice(0, 200) };
    if (!interacted) return { ...base, status: "not_confirmed", note: "no_primary_action" };
    if (!changed) return { ...base, status: "not_confirmed", note: "no_visible_change" };
    // ★then 대조 — "눌렀고 바뀌었다"는 기획대로라는 뜻이 아니다. then의 내용어가 화면에 있어야 한다.
    const obs = observeThen(sc.then, bodyAfter);
    if (!obs.judgeable) return { ...base, status: "not_confirmed", note: "then_not_checkable" };
    if (!obs.observed) return { ...base, status: "not_confirmed", note: `then_not_observed: ${obs.missing.join(", ")}`.slice(0, 200) };
    return { ...base, status: "no_problem", note: `then_observed: ${obs.found.join(", ")}`.slice(0, 200) };
  } catch (err) {
    return { ...base, status: "not_confirmed", note: String(err?.message ?? err).slice(0, 200) };
  } finally {
    if (page) await page.close().catch(() => {});
    plog(`acceptance:${tag} done`);
  }
}
