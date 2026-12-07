/**
 * agent-run.mjs — 검수 "agent" 엔진: 수용 기준(AC) 실행기 (2026-10-05).
 *
 * 한 런의 순서(세 문 공통):
 *   1) 첫 화면 열기 + #594 신호(없는 앱 404·첫 화면 파일 없음)
 *   2) 로그인(동의된 경우만) — 일회용 계정 가입(signup-run.mjs 재사용) · 시험 계정(login) · 직접 로그인 넘겨주기(라이브)
 *   3) 기준 — 받은 AC(지시서·확인된 추론·기획서·원 런) 또는 첫 화면을 보고 추정(미확인 표시)
 *   4) 화면·버튼 점검(같은 출처 화면 ≤25 · 안전한 버튼 ≤60, classifyActionSafety)
 *   5) AC 하나씩: 관찰 → LLM이 행동 하나 → 검증·안전 판정 → 실행 … → 판정(증거 접지 확인)
 *   6) 판정 사다리 · 리포트(AC 표 + 화면·버튼 점검) · 고침 지시(실제 실패만) — 비밀은 전부 가린 뒤 돌려준다
 *
 * 브라우저는 driver, 판단은 llm으로 주입한다 — 테스트는 가짜 둘로 이 파일을 끝까지 돈다(네트워크·브라우저 없음).
 */
import { classifyActionSafety } from "./safety.mjs";

/** 순수 모듈 — 이미지 안(./dist)과 저장소(../dist, central-plane tsc 출력) 둘 다에서 찾는다. */
async function importPure(name) {
  try {
    return await import(`./dist/${name}`);
  } catch {
    return import(`../dist/${name}`);
  }
}

export const AGENT_RUNNER_REV = "agent-ac-1";
/**
 * B5 단일파일 고침 호출의 출력 상한 — 실행기에서 가장 큰 호출(고친 파일의 편집 목록 JSON). Worker 프록시의
 * INSPECT_LLM_MAX_OUTPUT_TOKENS(routes/inspect-llm-proxy.ts)보다 크면 프로덕션에서 400으로 끝난다(2026-10-06 3차까지 그랬다).
 */
export const SINGLE_FILE_FIX_MAX_TOKENS = 4000;
const SWEEP_TIME_SHARE = 0.3;
const SWEEP_MAX_MS = 4 * 60 * 1000;
const LOGIN_HANDOVER_WAIT_MS = 10 * 60 * 1000;

/**
 * @param {object} o
 * @param {string} o.targetUrl
 * @param {string} o.intent
 * @param {"ko"|"en"} [o.locale]
 * @param {number} [o.budgetMs]  로그인 대기 뒤부터 세는 실행 예산
 * @param {Array} [o.acs]
 * @param {string} [o.acSource]
 * @param {"none"|"credentials"|"handover"} [o.loginMode]
 * @param {{username:string,password:string,loginUrl?:string}} [o.credentials]
 * @param {object} [o.signup]   signup-run.mjs 옵션(동의된 경우만)
 * @param {(req:{system:string,user:string,maxTokens?:number}) => Promise<string>} o.llm
 * @param {object} o.driver      agent-driver.mjs 인터페이스
 * @param {{ setState:(s:string)=>void, waitDone:(ms:number)=>Promise<boolean>, typedSecrets:()=>string[] }} [o.live]
 * @param {number} [o.testDataSeed]  시험 데이터 seed(프로덕션 = runId 해시, 하네스 = 런·앱 해시). 없으면 시각.
 * @param {string} [o.runTag]        시험 기록 메모에 남기는 런 표지.
 * @param {"user"|"bench"} [o.setupPolicy]  given 셋업 정책(2026-10-19 Bae): bench = 정리 예산이 모자라도 셋업하고 "남음 n건" 표시 ·
 *                                    user(기본) = 치울 여유가 없으면 만들지 않는다(setup_skipped_budget).
 */
export async function runAgentInspection(o) {
  const pure = await importPure("agent-inspection.js");
  const nd = await importPure("nondev-report.js");
  const locale = o.locale === "en" ? "en" : "ko";
  const t0 = Date.now();
  /** (§8 d) "지금" — 테스트가 o.nowMs로 고정할 수 있다(한국 날짜·프롬프트 시각 계산용). */
  const nowDate = () => (Number.isFinite(o.nowMs) ? new Date(o.nowMs) : new Date());
  const secrets = () => [o.credentials?.username, o.credentials?.password, ...(o.live?.typedSecrets?.() ?? [])].filter(Boolean);
  const red = (s) => pure.redactSecrets(String(s ?? ""), secrets());
  const plog = (msg) => {
    try {
      o.onPhase?.(red(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${msg}`));
    } catch {
      /* 진단이 런을 깨면 안 된다 */
    }
  };
  plog(`agent-runner-rev=${AGENT_RUNNER_REV} acs=${o.acs?.length ?? 0} login=${o.loginMode ?? "none"}`);

  const driver = o.driver;
  const evidenceFiles = [];
  const shot = async (name) => {
    const f = await driver.screenshot(name).catch(() => null);
    if (f) evidenceFiles.push(f);
    return f?.name;
  };
  const llmCalls = { n: 0, failed: 0, budgetExhausted: false };
  // 오픈 베타: 티어 상한(entitlements.agentRun). 없으면 엔진 기본값.
  const caps = {
    maxAcs: o.caps?.maxAcs ?? 11,
    maxScreens: o.caps?.maxScreens ?? 25,
    maxActions: o.caps?.maxActions ?? 1000,
  };
  let actionsUsed = 0;
  const callLlm = async (system, user, maxTokens = 700, tier = "strong") => {
    if (llmCalls.budgetExhausted) throw new Error("budget_exhausted");
    llmCalls.n += 1;
    try {
      return await o.llm({ system, user: red(user), maxTokens, tier });
    } catch (err) {
      llmCalls.failed += 1;
      if (/budget_exhausted|402/.test(String(err?.message ?? err))) llmCalls.budgetExhausted = true;
      throw err;
    }
  };

  const signals = {};
  let loginDepth = "L1";
  let writeBlockOn = false;
  let loginMethod = "none";
  let loginFailed = false;
  let handoverState = null;
  let results = [];
  let sweep = null;
  let acs = Array.isArray(o.acs) ? pure.orderAcs(o.acs) : [];
  let acSource = o.acSource ?? (acs.length ? "confirmed_inferred" : "inferred_at_run");
  let partial = false;
  let deadline = Infinity;
  let runBudgetMs = Infinity;
  let firstHtml = "";
  let usedTestData = null;
  let singleFileFix = null;
  /** 2026-10-19 given 셋업: 이 런에서 만든 기록(뒤 기준의 given을 채운다). */
  let setup = null;
  let setupAttempted = false;
  /** (§8 b-1) SETUP-1 시도 결과(리포트에 남긴다) · 그 실패가 재현돼 CORE-1 실패로 확정됐는가. */
  let setupAttempt = null;
  let coreBlockedBySetup = false;
  /** (§8 d) 한국 날짜 오늘로 다시 만든 기록 — "오늘" 전제 기준만 쓴다. */
  let todaySetup = null;
  let todaySetupTried = false;
  // (2026-10-20 격차 §8 c-5) 지울 대상 = 서버에 쓴 기록 수. 브라우저에만 남은 기록은 따로 센다(브라우저가 닫히면 사라진다).
  //  종전엔 둘을 합쳐 created 31(서버 대상은 9)로 적었다.
  let recordsCreated = 0;
  let browserRecords = 0;
  let cleanup = null;
  /** (2026-10-20 격차 §8 a-3) 측정용 기준별 기록 — 시작 상태·턴별 생각·판정 이력(재확인 사유 포함). o.trace일 때만 리포트에 싣는다. */
  const acTraces = {};
  const setupPolicy = o.setupPolicy === "bench" ? "bench" : "user";
  const SETUP_STEPS = 14;
  const cleanupBudget = () => Math.min(8, Math.floor(caps.maxActions * 0.15));
  /** C11: 진행 상황을 바깥(server.mjs)에 보인다 — 강제 시간 초과 때 여기까지로 부분 리포트를 만든다. */
  const progress = o.progress ?? {};
  const syncProgress = () => {
    Object.assign(progress, {
      targetUrl: o.targetUrl, intent: o.intent, locale, acs, acSource, results: [...results], sweep, signals,
      loginDepth, loginMethod, secrets: secrets(),
    });
  };

  try {
    await driver.start(o.targetUrl);
    // 1) 첫 화면 + #594 신호
    const first = await driver.goto(o.targetUrl);
    signals.loadStatus = first.status;
    const firstBody = await driver.bodyText();
    firstHtml = (await driver.html?.().catch(() => "")) ?? "";
    const statusNotFound = !!first.status && first.status >= 400 && first.status < 500 && !nd.isLoginWallStatus(first.status);
    signals.pageNotFound = statusNotFound || nd.looksLikeHostNotFoundPage(firstBody);
    signals.missingIndexFile = statusNotFound && nd.looksLikeMissingIndexFile(o.targetUrl, first.status, firstBody);
    await shot("agent-00-initial.png");
    plog(`first status=${first.status} notFound=${signals.pageNotFound}`);

    if (!signals.pageNotFound) {
      // 2) 로그인 — 동의된 갈래만
      if (o.loginMode === "credentials" && o.credentials) {
        const r = await driver.login(o.credentials);
        if (r.ok) {
          loginDepth = "L3";
          loginMethod = "credentials";
        } else loginFailed = true;
        plog(`login:credentials ${r.ok ? "ok" : r.reason}`);
        await driver.goto(o.targetUrl);
      } else if (o.loginMode === "handover" && o.live) {
        o.live.setState("awaiting_login");
        plog("login:handover waiting");
        const done = await o.live.waitDone(o.handoverWaitMs ?? LOGIN_HANDOVER_WAIT_MS);
        o.live.setState("running");
        if (done) {
          handoverState = await driver.captureState().catch(() => null);
          loginDepth = "L3";
          loginMethod = "handover";
        }
        plog(`login:handover ${done ? "done" : "timeout"}`);
        await driver.goto(o.targetUrl);
      } else if (o.signup?.enabled) {
        const r = await driver.signup({ ...o.signup, locale, plog });
        if (r?.ok) {
          loginDepth = "L3";
          loginMethod = "signup";
        }
        plog(`login:signup ${r?.ok ? "ok" : r?.blocker}`);
        await driver.goto(o.targetUrl);
      }
    }
    // (2026-12-07) 보기만 모드로 로그인했으면 여기서부터 쓰기 요청을 브라우저에서 끊는다(agent-driver applyWriteBlock 머리말).
    // 화면 점검이 건너뛰어져도 기준 확인 단계까지 걸려 있도록 로그인 직후에 켠다.
    if (o.readOnly === true && loginDepth !== "L1" && typeof driver.setWriteBlock === "function") {
      driver.setWriteBlock(true);
      writeBlockOn = true;
      plog("view-only + logged in → write requests blocked");
    }

    // 실행 예산은 로그인(사람 대기) 뒤부터.
    deadline = o.budgetMs && o.budgetMs > 0 ? Date.now() + o.budgetMs : Infinity;
    runBudgetMs = o.budgetMs && o.budgetMs > 0 ? o.budgetMs : Infinity;
    const timeLeft = () => deadline - Date.now();

    if (!signals.pageNotFound) {
      // 3) 기준 — 없으면 첫 화면을 보고 추정(미확인)
      if (acs.length === 0) {
        try {
          const obs = await driver.observe();
          const text = await callLlm("You write acceptance criteria. Reply with JSON only.", pure.acInferencePrompt(o.intent, redObs(obs), locale), 1500);
          acs = pure.orderAcs(pure.parseInferredAcs(text));
          acSource = "inferred_at_run";
          plog(`acs:inferred n=${acs.length}`);
        } catch (err) {
          plog(`acs:infer failed ${String(err?.message ?? err).slice(0, 60)}`);
        }
      }

      // 3b) Simsa 기본 기준 — 핵심 일을 실제로 끝까지(모든 앱 공통). 의도가 사용자 확인 기준에서 왔을 때만 confirmed.
      acs = pure.orderAcs(pure.withCoreOutcomeAc(acs, o.intent, acSource !== "inferred_at_run", locale), Math.min(pure.AGENT_MAX_ACS + 1, caps.maxAcs));
      // (2026-10-19 given 셋업) 기록이 있어야 하는 기준은 같은 우선순위 안에서 뒤로 — 앞 기준이 만든 기록을 재사용한다.
      acs = pure.orderAcsByPrecondition(acs);
      syncProgress();

      // 4) 화면·버튼 점검
      const sweepBudget = Math.min(SWEEP_MAX_MS, Number.isFinite(timeLeft()) ? timeLeft() * SWEEP_TIME_SHARE : SWEEP_MAX_MS);
      // (2026-12-05 코스나우 실측) "보기만"으로 로그인해 돌렸는데 화면 점검이 "도움돼요"와 "즐겨찾기 추가"를 눌렀다 — 실제 사용자
      // 한 명에게 3포인트와 알림이 갔다. 로그인한 상태의 단추는 눌렀을 때 남의 기록을 바꿀 수 있다(좋아요·팔로우·신청…).
      // 보기만 모드로 로그인했으면 화면은 열어 보되 단추는 누르지 않는다. 로그인하지 않은 보기만 모드는 종전대로.
      const viewOnlyLoggedIn = o.readOnly === true && loginDepth !== "L1";
      // (2026-12-07) 그 조합에서는 쓰기 요청을 브라우저에서 끊는다 — 그러면 단추를 눌러도 서버의 기록은 바뀌지 않으므로
      // 화면 점검이 다시 단추를 눌러 볼 수 있다(장바구니 같은 브라우저 안의 변화는 그대로 본다). 드라이버가 막기를 지원하지
      // 않으면(옛 가짜 드라이버) 종전대로 단추를 누르지 않는다.
      const writeBlocked = viewOnlyLoggedIn && writeBlockOn;
      if (viewOnlyLoggedIn && !writeBlocked) plog("sweep:view-only + logged in → buttons not pressed");
      sweep = await runSweep({ driver, pure, startUrl: o.targetUrl, until: Date.now() + sweepBudget, shot, plog, maxScreens: caps.maxScreens, maxButtons: viewOnlyLoggedIn && !writeBlocked ? 0 : Math.min(pure.SWEEP_MAX_BUTTONS, caps.maxScreens * 6) });
      plog(`sweep screens=${sweep.screens.length} buttons=${sweep.buttons.length}`);
      syncProgress();

      // 5) AC 실행
      // seed: 명시 > runId 해시(프로덕션, 재현 가능) > 시각. 표지: 명시 > runId 꼬리.
      const seed = Number.isFinite(o.testDataSeed) ? o.testDataSeed : typeof o.runId === "string" && o.runId ? pure.stableSeed(o.runId) : Date.now() % 100000;
      const data = pure.koreanTestData(seed, o.runTag ?? (typeof o.runId === "string" ? o.runId.slice(-6) : undefined));
      usedTestData = data;
      const acArgsBase = () => ({ o, pure, driver, callLlm, locale, data, hasCredentials: loginMethod === "credentials" || loginMethod === "handover", loginFailed, handoverState, deadline, shot, plog });
      /** 기준 결과에서 셋업 재료를 꺼내 둔다(첫 공급자만). */
      const harvest = (r, acId) => {
        const s = r._setup;
        if (s?.created) {
          if (s.serverWrites > 0) recordsCreated += 1;
          else browserRecords += 1;
        }
        if (!setup && s?.created) {
          setup = { byAc: acId, date: s.date, time: s.time, excerpt: s.excerpt, serverWrites: s.serverWrites, recipe: s.recipe, storageState: s.storageState };
          plog(`setup:from ${acId} date=${s.date ?? "?"} time=${s.time ?? "?"} writes=${s.serverWrites}`);
        }
      };
      const keepTrace = (r, key) => {
        if (o.trace === true && r?._trace) acTraces[key] = r._trace;
      };
      const strip = (r) => {
        const { _setup: _s, _trace: _t, _cleanup: _c, ...row } = r;
        return row;
      };
      /** 셋업 미니런 기준(SETUP-1 = 첫 시도, SETUP-2 = 한국 날짜 오늘로 다시). */
      const makeSetupAc = (id) => ({
        id, title: locale === "en" ? "Create one booking for later checks" : "뒤 기준을 위한 예약 1건 만들기", given: "",
        when: locale === "en"
          ? `Make ONE booking with the test data for the Korea date ${pure.kstDateString(nowDate())} at the earliest free time today; if today has no free time, the nearest later day. Then judge pass only if a confirmation shows the booking.`
          : `시험 데이터로 오늘(한국 날짜 ${pure.kstDateString(nowDate())}) 남은 가장 이른 시간에 예약을 1건 만든다. 오늘 빈 시간이 없으면 가장 가까운 날. 완료 화면에 예약이 보이면 pass.`,
        then: locale === "en" ? "A confirmation shows the booking (date, time, name)." : "완료 화면에 예약(날짜·시간·이름)이 보인다.", priority: "should", confirmed: true,
      });
      /**
       * (2026-10-20 격차 §8 b-1) SETUP-1이 "결과를 얻을 수 없다"로 실패하면 그것은 핵심 일(CORE-1)의 실패 관찰이다. 단, 셋업은 싼
       * 모델·should라 오탐 방지 관문을 하나도 거치지 않았으므로, must 관문(새 브라우저 + 강한 모델 재현 + 재확인)을 통과해 **다시 실패할
       * 때만** CORE-1을 실패로 확정한다. 같은 런에 상태를 바꾸고 통과한 must가 있으면(정상 흐름이 확인됨) 승격하지 않는다.
       */
      const promoteSetupFailure = async (s) => {
        if (s.status !== "fail" || !pure.failReasonIsOutcome(s.reason)) return;
        const coreAc = acs.find((x) => x.id === pure.CORE_OUTCOME_AC_ID);
        const coreIdx = results.findIndex((r) => r.id === pure.CORE_OUTCOME_AC_ID);
        if (!coreAc || coreIdx < 0 || results[coreIdx].status === "pass") return;
        const mustIds = new Set(acs.filter((x) => x.priority === "must").map((x) => x.id));
        if (results.some((r) => mustIds.has(r.id) && r.status === "pass" && r.exercised?.stateChange)) return;
        if (timeLeft() < 60_000 || llmCalls.budgetExhausted) return;
        const rep = await runOneAc({ ...acArgsBase(), ac: coreAc, reproduceOf: s });
        keepTrace(rep, `${coreAc.id}#setup-repro`);
        harvest(rep, coreAc.id);
        plog(`setup:fail-repro ${coreAc.id} → ${rep.status}`);
        if (rep.status !== "fail") return;
        results[coreIdx] = strip({ ...rep, evidence: [...(s.evidence ?? []), ...rep.evidence].slice(0, 4), reproduced: true });
        coreBlockedBySetup = true;
        setupAttempt = { ...setupAttempt, promoted: true };
        syncProgress();
      };
      for (const ac of acs) {
        const blockedAtAcStart = driver.blockedWriteCount?.() ?? 0;
        // (H3) 남은 예산(행동·시간)이 40% 아래면 should 기준은 건너뛴다 — must 기준과 핵심 탐침에 예산을 쓴다.
        const budgetLeft = Math.min(1 - actionsUsed / Math.max(1, caps.maxActions), Number.isFinite(timeLeft()) ? timeLeft() / Math.max(1, runBudgetMs) : 1);
        if (ac.priority !== "must" && budgetLeft < 0.4) {
          results.push({ id: ac.id, status: "not_verified", reason: pure.reasonText("budget", locale), reasonCode: "budget", evidence: [], steps: 0 });
          continue;
        }
        if (timeLeft() < 20_000 || llmCalls.budgetExhausted || actionsUsed >= caps.maxActions) {
          partial = true;
          results.push({ id: ac.id, status: "not_verified", reason: pure.reasonText("budget", locale), reasonCode: "budget", evidence: [], steps: 0 });
          continue;
        }
        // (2026-10-19 given 셋업) 전제가 "기록이 이미 있다"인 기준: 만들어 둔 기록이 없으면 — 동의 없음 → setup_not_consented,
        //  치울 여유 없음(user 정책) → setup_skipped_budget, 아니면 런당 1회 SETUP-1 미니런으로 만든다. 그래도 없으면 precondition_not_met.
        const pre = pure.classifyPrecondition(ac);
        if (pre.needsRecord && !setup) {
          const skip = (code) => {
            results.push({ id: ac.id, status: "not_verified", reason: pure.reasonText(code, locale), reasonCode: code, evidence: [], steps: 0 });
            syncProgress();
            plog(`ac ${ac.id} → not_verified(${code}) setup`);
          };
          if (o.readOnly === true) {
            skip("setup_not_consented");
            continue;
          }
          if (!setupAttempted) {
            setupAttempted = true;
            const actionsLeft = caps.maxActions - actionsUsed;
            const roomToClean = setupPolicy === "bench" || (cleanupBudget() >= 4 && actionsLeft >= SETUP_STEPS + cleanupBudget());
            if (!roomToClean) {
              skip("setup_skipped_budget");
              continue;
            }
            if (timeLeft() > 150_000 && actionsLeft >= SETUP_STEPS && !llmCalls.budgetExhausted) {
              const s = await runOneAc({ ...acArgsBase(), ac: makeSetupAc("SETUP-1"), setupMode: true });
              keepTrace(s, "SETUP-1");
              harvest(s, "SETUP-1");
              plog(`setup:run → ${s.status} created=${Boolean(s._setup?.created)}`);
              // (2026-10-20 격차 §8 b-1) 셋업 결과를 버리지 않는다 — chatgpt r1·r2에서 런의 유일한 실패 관찰이 사라졌다.
              setupAttempt = { status: s.status, ...(s.reasonCode ? { reasonCode: s.reasonCode } : {}), reason: s.reason, steps: s.steps, actions: (s.actions ?? []).slice(-14) };
              await promoteSetupFailure(s);
            }
          }
          if (!setup) {
            skip(coreBlockedBySetup ? "precondition_blocked_by_defect" : "precondition_not_met");
            continue;
          }
        }
        // "오늘" 기록이어야 하는데 만든 날짜가 한국 날짜 오늘이 아니면 — (§8 d) 한국 날짜 오늘로 런당 1번 더 만들어 본다. 앱이 UTC로
        //  날짜를 보여 주면(bolt) 첫 기록이 한국의 어제가 된다. "앱 표시 날짜를 오늘로 보자"는 알려진 결함(관리 화면 '오늘'=UTC)을
        //  pass로 만들어 기각. 그래도 오늘 기록이 없으면 정직하게 전제 미충족(Bae Q2).
        const kstToday = pure.kstDateString(nowDate());
        // 날짜를 못 읽은 셋업(date=null)은 여기서 막지 않는다 — 막으면 확정 화면에 날짜가 없는 앱의 "오늘" 기준이 전부 확인 못 함이
        //  된다. 그 경우의 거짓 pass(bolt r2 A6)는 판정 쪽 가드(에이전트 시계 이동 pass 불인정 · 서버 저장 앱은 내 번호를 봐야 pass)가 막는다.
        if (pre.needsRecord && pre.needsToday && setup?.date && setup.date !== kstToday) {
          if (!todaySetupTried && o.readOnly !== true && timeLeft() > 150_000 && caps.maxActions - actionsUsed >= SETUP_STEPS && !llmCalls.budgetExhausted) {
            todaySetupTried = true;
            const s2 = await runOneAc({ ...acArgsBase(), ac: makeSetupAc("SETUP-2"), setupMode: true });
            keepTrace(s2, "SETUP-2");
            harvest(s2, "SETUP-2");
            const i = s2._setup;
            if (i?.created && i.date === kstToday) todaySetup = { byAc: "SETUP-2", date: i.date, time: i.time, excerpt: i.excerpt, serverWrites: i.serverWrites, recipe: i.recipe, storageState: i.storageState };
            plog(`setup:today → ${s2.status} created=${Boolean(i?.created)} date=${i?.date ?? "?"}`);
          }
          if (!todaySetup) {
            results.push({ id: ac.id, status: "not_verified", reason: pure.reasonText("precondition_not_met", locale), reasonCode: "precondition_not_met", evidence: [], steps: 0 });
            syncProgress();
            plog(`ac ${ac.id} → not_verified(precondition_not_met) today≠${setup.date}`);
            continue;
          }
        }
        const acSetup = !pre.needsRecord ? null : pre.needsToday && todaySetup ? todaySetup : setup;
        const acArgs = { ...acArgsBase(), ac, setup: acSetup, sameSession: pre.needsRecord && pre.sameSession };
        let r = await runOneAc(acArgs);
        keepTrace(r, ac.id);
        harvest(r, ac.id);
        // (G1) prod bench1 run 2: 사람에겐 되는 앱에 "제출해도 완료 화면이 안 나와요" 같은 거짓 실패가 나왔다. 실패는 고침 지시를
        //  만드는 가장 해로운 출력이다 — 새 브라우저에서 강한 모델이 행동까지 골라 **다시 재현될 때만** 실패로 남긴다.
        if (r.status === "fail" && ac.priority === "must" && timeLeft() > 60_000 && !llmCalls.budgetExhausted) {
          const rep = await runOneAc({ ...acArgs, reproduceOf: r });
          keepTrace(rep, `${ac.id}#repro`);
          plog(`ac ${ac.id} fail-repro → ${rep.status}`);
          if (rep.status === "fail") {
            r = { ...r, evidence: [...r.evidence, ...rep.evidence].slice(0, 4), reproduced: true };
          } else {
            r = { ...r, status: "not_verified", reason: pure.reasonText("fail_not_reproduced", locale), reasonCode: "fail_not_reproduced", evidence: [] };
          }
        }
        // (1) 시각 경계: 날짜·시간에 걸린 must가 통과하면 기기 시계를 한국 시간 새벽 00:30으로 옮겨 한 번 더.
        if (r.status === "pass" && ac.priority === "must" && pure.isTimeRelated(ac) && timeLeft() > 90_000 && !llmCalls.budgetExhausted) {
          const iso = pure.kstEarlyMorningIso(Date.now());
          const v = await runOneAc({ ...acArgs, clockIso: iso });
          keepTrace(v, `${ac.id}#clock`);
          r = pure.mergeClockVariant(r, v, iso, locale);
          plog(`ac ${ac.id} clock-variant → ${v.status}`);
        }
        // (2026-12-07) 이 기준을 확인하는 동안 쓰기 요청을 끊었으면, 그 결과(통과든 실패든)는 앱의 실제 동작이 아니다 —
        // "동의가 없어 확인 못 함"으로 둔다(통과로도 고장으로도 세지 않는다).
        const blockedDuringAc = (driver.blockedWriteCount?.() ?? 0) - blockedAtAcStart;
        if (blockedDuringAc > 0 && r.status !== "not_verified") {
          plog(`ac ${ac.id} ${r.status} → not_verified(write_not_allowed): ${blockedDuringAc} write request(s) blocked`);
          r = { ...r, status: "not_verified", reason: pure.reasonText("write_not_allowed", locale), reasonCode: "write_not_allowed", evidence: [] };
        }
        results.push(strip(r));
        syncProgress();
        plog(`ac ${ac.id} → ${r.status}${r.reasonCode ? `(${r.reasonCode})` : ""} steps=${r.steps}`);
      }

      // #594 H4: 화면 언어와 다른 결과 언어(한국어 앱에 중국어·일본어)
      const lastText = await driver.bodyText().catch(() => "");
      signals.outputLanguageMismatch = nd.detectOutputLanguageMismatch(firstBody, lastText) ?? null;

      // B5: 단일 파일 앱이면 고친 파일을 만들고, 그 파일로 실패했던 기준을 다시 돌려 검증한다.
      if (o.singleFileFix !== false && driver.fetchSource && driver.serveOverride && timeLeft() > 120_000 && !llmCalls.budgetExhausted) {
        singleFileFix = await trySingleFileFix({ acs, results, data: usedTestData }).catch((err) => ({ attempted: true, error: String(err?.message ?? err).slice(0, 120) }));
        plog(`single-file-fix ${singleFileFix ? JSON.stringify({ v: singleFileFix.validated, s: singleFileFix.stillFailing, e: singleFileFix.error }) : "skipped"}`);
      }

      // (2026-10-19 (b) 정리) 서버에 남은 내 기록을 지우려 한다 — 내 번호(+런 표지)가 붙은 기록만, 행동 예산의 15%(≤8) 안에서.
      //  브라우저에만 저장된 기록(서버 쓰기 0)은 그 브라우저가 닫히면 사라지므로 잔여로 세지 않는다.
      if (recordsCreated > 0 && setup && o.readOnly !== true) {
        const budget = Math.min(cleanupBudget(), caps.maxActions - actionsUsed);
        if (budget < 4) cleanup = { created: recordsCreated, cleaned: 0, leftover: recordsCreated, cleanupSkipped: "budget" };
        else if (timeLeft() < 60_000 || llmCalls.budgetExhausted) cleanup = { created: recordsCreated, cleaned: 0, leftover: recordsCreated, cleanupSkipped: "timeout" };
        else {
          const cleanupAc = {
            id: "CLEANUP-1", title: locale === "en" ? "Remove the test bookings" : "시험 예약 지우기", given: "",
            when: locale === "en"
              ? `Open the admin/owner screen or 'my bookings' (follow the known path) and cancel EVERY booking whose phone is ${data.phone} (name ${data.name}); set ownRecord:true on those clicks. There may be ${recordsCreated}.`
              : `관리 화면(또는 내 예약)을 열어(아는 경로를 따라) 번호가 ${data.phone}(이름 ${data.name})인 예약을 모두 취소한다 — 그 클릭에 ownRecord:true. ${recordsCreated}건일 수 있다.`,
            then: locale === "en" ? `No booking with phone ${data.phone} remains in the list.` : `목록에 번호 ${data.phone}인 예약이 남아 있지 않다.`, priority: "should", confirmed: true,
          };
          const c = await runOneAc({ ...acArgsBase(), ac: cleanupAc, setup, cleanupMode: true, maxStepsOverride: budget });
          keepTrace(c, "CLEANUP-1");
          // (2026-10-20 격차 §8 c-3) 지운 수는 판정이 아니라 **허용된 내 기록 취소 클릭이 성공한 수**로 센다 — 취소 버튼이 없는 앱에서
          //  "목록에 없음"을 보고 pass가 나와 cleaned=1이 적혔다(v0 r2, 실제 0). 클릭은 했지만 pass가 아니면 지웠다고 하지 않는다(안전 쪽).
          const okClicks = c._cleanup?.allowedOk ?? 0;
          const cleaned = c.status === "pass" ? Math.min(okClicks, recordsCreated) : 0;
          const gate =
            c.reasonCode === "login_required" ? "login_wall"
            : (c._cleanup?.attempts ?? 0) === 0 ? "no_cancel_click"
            : cleaned < recordsCreated ? "not_confirmed"
            : null;
          cleanup = { created: recordsCreated, cleaned, leftover: recordsCreated - cleaned, ...(gate ? { cleanupSkipped: gate } : {}) };
          plog(`cleanup → ${c.status}${c.reasonCode ? `(${c.reasonCode})` : ""} leftover=${cleanup.leftover}`);
        }
      } else if (recordsCreated > 0) {
        cleanup = { created: recordsCreated, cleaned: 0, leftover: recordsCreated, cleanupSkipped: "no_setup" };
      } else if (browserRecords > 0) {
        cleanup = { created: browserRecords, cleaned: 0, leftover: 0, cleanupSkipped: "browser_only" };
      }
    }
  } catch (err) {
    partial = true;
    plog(`agent:error ${String(err?.message ?? err).slice(0, 120)}`);
  } finally {
    await driver.close().catch(() => {});
  }

  const report = pure.buildAgentReport(
    { targetUrl: o.targetUrl, intent: o.intent, acs, acSource, results, sweep, signals, loginDepth, loginMethod, partial, firstHtml: firstHtml.slice(0, 200_000) },
    locale,
  );
  report.agent.llmCalls = llmCalls.n;
  // C8: 이번 확인이 앱에 남겼을 수 있는 기록의 표지 — 사용자가 찾아 지울 수 있게 리포트에 적는다.
  if (usedTestData) {
    // 시간 초과로 정리에 못 갔으면 만든 만큼 남은 것으로 적는다(정직).
    const td =
      cleanup ??
      (recordsCreated > 0 ? { created: recordsCreated, cleaned: 0, leftover: recordsCreated, cleanupSkipped: "timeout" }
      : browserRecords > 0 ? { created: browserRecords, cleaned: 0, leftover: 0, cleanupSkipped: "browser_only" }
      : { created: 0, cleaned: 0, leftover: 0 });
    report.agent.testData = { names: [usedTestData.name, usedTestData.altName], phone: usedTestData.phone, memo: usedTestData.memo, runTag: usedTestData.runTag, ...td };
    if (td.leftover > 0) report.notes.push(pure.testDataLeftoverNote(td.leftover, usedTestData, locale));
    // (2026-12-07 프로덕션 Tribo) 보기만 모드라 아무것도 입력·제출하지 않았는데 "시험 기록을 남겼을 수 있어요"가 붙었다 — 틀린 말이다.
    // 보기만이면 한 일을 그대로 말한다. 쓰기 요청까지 끊었으면 그것도 말한다(남기지 않았다고 단정하지는 않는다 — GET·웹소켓은 못 막는다).
    else if (o.readOnly === true) report.notes.push(pure.viewOnlyNote(writeBlockOn, locale));
    else report.notes.push(locale === "en" ? `This check may have created test records in your app (names ${usedTestData.name}/${usedTestData.altName}, phone ${usedTestData.phone}). You can delete them.` : `이번 확인이 앱에 시험 기록을 남겼을 수 있어요(이름 ${usedTestData.name}/${usedTestData.altName}, 번호 ${usedTestData.phone}). 지우셔도 돼요.`);
  }
  if (o.trace === true) report.agent.trace = acTraces;
  if (setupAttempt) report.agent.setupAttempt = setupAttempt;
  if (setup) report.agent.setup = { byAc: setup.byAc, date: setup.date, time: setup.time, serverWrites: setup.serverWrites, recipeSteps: setup.recipe.length };
  if (singleFileFix) {
    report.agent.singleFileFix = singleFileFix;
    if (singleFileFix.validated?.length) {
      report.notes.push(
        locale === "en"
          ? `We made a corrected index.html and re-ran the failed criteria against it: ${singleFileFix.validated.join(", ")} now pass. Download it from this report.`
          : `고친 index.html을 만들어 실패했던 기준을 그 파일로 다시 해 봤어요: ${singleFileFix.validated.join(", ")} 통과. 이 리포트에서 받으실 수 있어요.`,
      );
    }
  }
  report.agent.durationMs = Date.now() - t0;
  if (loginFailed) report.notes.push(pure.reasonText("login_failed", locale));
  const agentPrompt = pure.buildAgentAcFixPrompt(report, locale);
  // 마지막 방어선: 내보내는 모든 글자에서 비밀을 가린다(로그인 아이디가 화면에 "○○님"으로 떠 인용된 경우 포함).
  const s = secrets();
  return {
    decision: pure.decideAgentVerdict({ acs, results, sweep, signals }).decision,
    works: report.works,
    report: pure.redactDeep(report, s),
    agentPrompt: pure.redactSecrets(agentPrompt, s),
    evidenceFiles,
  };

  function redObs(obs) {
    return { ...obs, aria: red(obs.aria), text: red(obs.text), title: red(obs.title), url: red(obs.url) };
  }

  /** B5 — 단일 파일 앱의 고친 파일 + 실패 기준 재검증(검증 통과분만 "고쳐짐"). */
  async function trySingleFileFix({ acs, results, data }) {
    const sf = await import("./single-file-fix.mjs");
    const failed = acs
      .map((a) => ({ a, r: results.find((x) => x.id === a.id) }))
      .filter(({ a, r }) => r?.status === "fail" && (a.priority === "must" || a.confirmed))
      .map(({ a, r }) => ({ id: a.id, title: a.title, then: a.then, actions: r.actions, reason: r.reason, evidence: r.evidence }));
    if (failed.length === 0) return null;
    const source = await driver.fetchSource(o.targetUrl);
    if (!sf.isSingleFileApp(source, o.targetUrl)) return null;
    const text = await callLlm("You fix single-file web apps. Reply with JSON only.", sf.singleFileFixPrompt(source, failed, locale), SINGLE_FILE_FIX_MAX_TOKENS);
    const parsed = pure.extractJsonObject(text) ?? {};
    const applied = sf.applyExactEdits(source, parsed.edits);
    const cannotFix = Array.isArray(parsed.cannotFix) ? parsed.cannotFix.filter((x) => typeof x === "string").slice(0, 10) : [];
    if (!applied.ok) return { attempted: true, error: applied.error, cannotFix };
    await driver.serveOverride(o.targetUrl, applied.html);
    const validated = [];
    const stillFailing = [];
    try {
      for (const f of failed) {
        if (Date.now() > deadline - 30_000) break;
        const ac = acs.find((a) => a.id === f.id);
        const r = await runOneAc({ ac, o, pure, driver, callLlm, locale, data, hasCredentials: false, loginFailed, handoverState: null, deadline, shot, plog });
        (r.status === "pass" ? validated : stillFailing).push(f.id);
      }
    } finally {
      await driver.serveOverride(o.targetUrl, null).catch(() => {});
    }
    return {
      attempted: true,
      validated,
      stillFailing,
      cannotFix,
      diff: sf.editsDiff(parsed.edits).slice(0, 40_000),
      ...(validated.length > 0 && applied.html.length <= sf.CORRECTED_FILE_REPORT_MAX ? { correctedHtml: applied.html } : {}),
    };
  }

  async function runOneAc({ ac, o, pure, driver, callLlm, locale, data, hasCredentials, loginFailed, handoverState, deadline, shot, plog, clockIso = null, reproduceOf = null, setup = null, sameSession = false, setupMode = false, cleanupMode = false, maxStepsOverride = null }) {
    // (2026-10-20 격차 §8 a-3) 측정용 기록 — 판정 이력(되돌림·재확인 사유)과 턴별 생각. 결과 행에는 안 들어간다(strip).
    const trace = { startedWith: "fresh", setupVisibleAtStart: null, turns: [], judgeTrail: [] };
    const TRACE_TEXT_MAX = 240;
    const judgeLog = (a, outcome, extra = {}) => {
      trace.judgeTrail.push({
        step: steps, tier: turnTier, verdict: a.verdict, reason: red(String(a.reason ?? "")).slice(0, TRACE_TEXT_MAX),
        ...(a.reasonCode ? { reasonCode: a.reasonCode } : {}), outcome, ...extra,
      });
    };
    /** (§8 c-3) 정리 미니런의 취소 클릭 집계 — 지운 수를 판정이 아니라 클릭으로 센다. */
    const cleanupClicks = { attempts: 0, allowedOk: 0 };
    async function startFresh() {
      if (driver.newSession) {
        // (2026-10-19) "새로고침해도 남는다"류는 기록을 만든 브라우저를 이어 쓴다(그 브라우저 저장소·쿠키 복원). 그 밖은 새 브라우저.
        const restore = sameSession && setup?.storageState ? setup.storageState : handoverState ?? null;
        trace.startedWith = restore ? (restore === handoverState ? "handover" : "restored_setup") : "fresh";
        await driver.newSession(o.targetUrl, restore).catch(() => driver.goto(o.targetUrl));
        if (!handoverState && o.credentials && hasCredentials && !loginFailed) {
          await driver.login(o.credentials).catch(() => null);
          await driver.goto(o.targetUrl);
        }
      } else {
        await driver.goto(o.targetUrl);
      }
    }
    const history = [];
    const actions = [];
    let corpus = "";
    let steps = 0;
    let invalidStreak = 0;
    let lastGate = null;
    // 상태 변화(입력·선택 뒤의 클릭)와 그 뒤의 확인(새로고침·새 방문자·다른 화면·다른 역할 로그인)을 행동 기록으로 잰다.
    let filled = false;
    let stateChange = false;
    let verified = false;
    const maxSteps = maxStepsOverride ?? (ac.id === pure.CORE_OUTCOME_AC_ID ? 24 : pure.AGENT_MAX_STEPS_PER_AC);
    // (2026-10-19 격차 §3-3) 내 기록 표지는 번호(+런 표지)다 — 이름 '심사테스트'만 맞으면 이전 런의 기록도 "내 것"이 됐다.
    const markers = [data.phone, data.phone.replace(/-/g, ""), data.runTag ? `테스트 ${data.runTag}` : null].filter(Boolean);
    /** 셋업 재료(첫 상태 변화 직후): 제출 화면 발췌·저장 위치·폼까지의 경로. */
    const setupInfo = { created: false, date: null, time: null, excerpt: "", serverWrites: 0, recipe: [], storageState: null };
    // 앱이 링크로 보여 준 주소만 "아는 주소". 그 밖의 goto는 짐작 — 거기서 본 "없음"은 고장 근거가 아니다.
    const known = new Set([normUrl(o.targetUrl)]);
    let onGuessedAddress = false;
    // (F1) 2026-10-06 프로덕션 진단: 기준마다 같은 브라우저를 이어 써서 앞 기준이 고른 날짜·시간·입력이 남은 채로
    //  다음 기준이 시작됐다("이미 날짜와 시간이 선택된 상태라서 …"). 기준마다 새 브라우저(쿠키·저장소 없음)로 시작한다.
    //  로그인이 있던 런은 그 로그인을 되살린다(넘겨받은 상태 · 시험 계정 재로그인).
    await startFresh();
    if (clockIso) {
      await driver.setClock(clockIso).catch(() => {});
      history.push(`(device clock set to ${clockIso} = 00:30 Korea time; re-check this criterion at this hour — dates shown as "today" must be the Korea date)`);
    }
    await driver.markStorage?.().catch(() => {});
    const system = pure.agentSystemPrompt(locale, { readOnly: o.readOnly === true });
    let nudges = 0;
    let disagreements = 0;
    let validationNudges = 0;
    let escalations = 0;
    let autoProbes = 0;
    let probeBefore = null;
    let turnTier = "cheap";
    /** (2026-10-21) 에이전트가 이 기준 안에서 시계를 옮겼는가 · 앱 화면에서 내 기록 표지를 봤는가 — 거짓 pass 가드. */
    let clockShifted = false;
    let seenOwnRecord = false;
    // "내 기록이 보여야 하는" 기준: 관리 화면·새로고침·취소. 이전 런이 남긴 남의 기록으로 pass하지 못하게.
    //  서버에 저장하는 앱만 — 브라우저에만 저장하는 앱의 목록은 이 브라우저 기록뿐이라 섞일 수 없고, 이름만 보여 주기도 한다.
    const ownRecordVisibleAc = (() => {
      const p = pure.classifyPrecondition(ac);
      return Boolean(setup && setup.serverWrites > 0) && p.needsRecord && (p.adminScreen || p.sameSession || p.cancels);
    })();
    if (reproduceOf) {
      history.push(`(an earlier attempt concluded FAIL: "${red(reproduceOf.reason)}". Re-check independently and carefully in this fresh browser — do every required step (choose service/date/time, valid inputs), then look. Judge fail only if you SEE it fail again.)`);
    }
    // (2026-10-19) 만들어 둔 기록은 관찰 기록에도 같은 문장으로 넣는다 — 판정이 그 사실을 인용할 수 있게(접지).
    if (setup) corpus += `\n${pure.setupContextLines(setup, data, ac).join("\n")}`;
    // (F5) 진전 없는 행동 감지 → 다음 턴은 강한 모델. (F6) 짐작한 주소로의 이동은 막는다.
    let stuck = 0;
    let lastDesc = "";
    let escalate = false;
    const criterionText = [ac.title, ac.given, ac.when, ac.then, ...(ac.steps ?? [])].join(" ");
    while (steps < maxSteps && Date.now() < deadline - 10_000) {
      const obsRaw = await driver.observe();
      const obs = redObs(obsRaw);
      // 앱 화면(관찰)에서 내 기록 표지(번호)를 실제로 봤는가 — 셋업 문장(corpus 머리)은 세지 않는다.
      if (!seenOwnRecord) {
        const t = String(obsRaw?.text ?? "");
        seenOwnRecord = markers.some((m) => m && t.includes(m));
      }
      if (setup && trace.setupVisibleAtStart === null) {
        // 기준을 시작한 화면에 만들어 둔 기록(번호·시간)이 보였는가 — 새 브라우저에서 기록이 안 보이는 구조(§8 a-1)를 재기 위해.
        const t = String(obsRaw?.text ?? "");
        trace.setupVisibleAtStart = Boolean(t.includes(data.phone) || (setup.time && t.includes(setup.time)));
      }
      lastGate = pure.detectLoginGate(obsRaw);
      for (const l of await driver.links().catch(() => [])) {
        const abs = pure.resolveSameOrigin(String(l.href ?? ""), o.targetUrl);
        if (abs) known.add(normUrl(abs));
      }
      corpus += `\n${obs.url}\n${obs.aria}\n${obs.text}\n${obs.networkErrors.join("\n")}\n${obs.consoleErrors.join("\n")}`;
      let text;
      let lastPrompt = "";
      try {
        lastPrompt = pure.agentTurnPrompt({
          ac, intent: o.intent, observation: obs, history, testData: data, hasCredentials, loginGate: lastGate,
          stepsLeft: Math.min(maxSteps - steps, caps.maxActions - actionsUsed), nowIso: pure.kstClockLabel(clockIso ? new Date(clockIso) : nowDate()), setup,
        });
        // (G1) 실패 재현 런은 행동도 강한 모델이 고른다. 셋업·정리 미니런은 늘 싼 모델(판정이 아니라 길 찾기).
        turnTier = (escalate || reproduceOf) && !setupMode && !cleanupMode ? "strong" : "cheap";
        text = await callLlm(system, lastPrompt, 700, turnTier);
        escalate = false;
      } catch (err) {
        const code = /budget/.test(String(err?.message ?? err)) ? "budget" : "agent_error";
        return finish({ status: "not_verified", reason: pure.reasonText(code, locale), reasonCode: code, evidence: [] });
      }
      let parsed = pure.parseAgentAction(text, o.targetUrl);
      if (o.trace === true) {
        const thought = /"thought"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(String(text ?? ""))?.[1] ?? "";
        trace.turns.push({ step: steps + 1, tier: turnTier, type: parsed.ok ? parsed.action.type : "invalid", thought: red(thought).slice(0, TRACE_TEXT_MAX) });
      }
      // (F2) 싼 모델은 길 찾기(행동)만 — 판정은 강한 모델이 한다. 진단: 행동·판정 모두 gpt-5.4-mini가 냈고(런당 41~67회),
      //  강한 모델(gpt-5.4)은 재확인 3~6회뿐이었다. 싼 모델이 judge를 내면 같은 관찰로 강한 모델에 다시 묻는다
      //  (강한 모델이 "더 해 보라"며 행동을 내면 그 행동을 따른다).
      // (H3) 비용: 강한 모델 재질문은 must 기준의 pass/fail 판정에만(should·확인 못 함은 싼 모델 그대로).
      if (parsed.ok && parsed.action.type === "judge" && turnTier === "cheap" && ac.priority === "must" && parsed.action.verdict !== "not_verified") {
        try {
          const strongText = await callLlm(system, lastPrompt, 700, "strong");
          const strong = pure.parseAgentAction(strongText, o.targetUrl);
          if (strong.ok) parsed = strong;
        } catch {
          /* 강한 모델 실패면 싼 모델의 판정을 그대로 쓴다(아래 규칙은 같다) */
        }
      }
      steps += 1;
      actionsUsed += 1;
      if (actionsUsed > caps.maxActions) {
        return finish({ status: "not_verified", reason: pure.reasonText("budget", locale), reasonCode: "budget", evidence: [] });
      }
      if (!parsed.ok) {
        invalidStreak += 1;
        history.push(`(rejected: ${parsed.error})`);
        if (invalidStreak >= 3) return finish({ status: "not_verified", reason: pure.reasonText("agent_error", locale), reasonCode: "agent_error", evidence: [] });
        continue;
      }
      invalidStreak = 0;
      let a = parsed.action;
      // (G3) 관찰로 뒷받침되지 않는 "막힌 이유"는 지운다(app_missing을 골라 되돌림을 빠져나가던 것).
      if (a.type === "judge" && a.reasonCode) {
        const rc = pure.sanitizeAgentReasonCode(a.reasonCode, { loginGate: lastGate, readOnly: o.readOnly === true });
        if (rc !== a.reasonCode) {
          const { reasonCode: _drop, ...rest } = a;
          a = rc ? { ...rest, reasonCode: rc } : rest;
        }
      }
      if (a.type === "judge") {
        // (F3) 진단: 기준 대부분이 사유 없는 "아직 확인하지 못했어요"로 몇 걸음(0~7) 만에 끝났다 — 단계 상한(14·24)도 시간
        //  상한(13분, 실제 150~206초)도 아닌 **스스로 멈춤**. 사유 코드 없는 확인 못 함은 단계가 절반 넘게 남았으면 두 번까지 되돌려
        //  보낸다(막힌 이유가 있으면 reasonCode로 말해야 끝낼 수 있다).
        // (G1) 앱이 우리 입력 형식을 거절한 것이면 고장이 아니다 — 입력을 고쳐 다시(두 번까지), 그래도면 input_rejected.
        if (a.verdict === "fail" && pure.looksLikeInputValidation(`${a.reason} ${a.evidenceQuote}`)) {
          if (validationNudges < 2 && steps < maxSteps - 2) {
            judgeLog(a, "nudged_input_rejected");
            validationNudges += 1;
            history.push("(not accepted: that message looks like the app rejecting OUR input format — not an app defect. Correct the input and retry: e.g. phone as 01012345678 or 010-1234-5678, a full Korean name, required choices selected.)");
            continue;
          }
          judgeLog(a, "input_rejected");
          return finish({ status: "not_verified", reason: pure.reasonText("input_rejected", locale), reasonCode: "input_rejected", evidence: [] });
        }
        if (pure.isPrematureGiveUp(a, steps, maxSteps) && nudges < 2) {
          judgeLog(a, "nudged_premature");
          nudges += 1;
          history.push(`(not accepted: you still have ${maxSteps - steps} actions. Actually perform the steps of the criterion — choose options, fill fields, submit, then look. Only stop early when a real blocker is on screen: a login wall (login_required) or the app asking for the user's own API key (api_key_required). If you submitted and the app says it is not connected/set up and nothing was created, that is a FAIL to judge (rule 6c), not a reason to stop.)`);
          continue;
        }
        // (H1) 실패는 "사용자가 얻을 수 없는 결과"를 말해야 한다 — 화면 구성 해석이면 확인 못 함.
        if (a.verdict === "fail" && !pure.failReasonIsOutcome(a.reason)) {
          judgeLog(a, "ui_interpretation");
          return finish({ status: "not_verified", reason: pure.reasonText("ui_interpretation", locale), reasonCode: "ui_interpretation", evidence: [] });
        }
        const f = pure.finalizeJudge(a, { corpus, loginGate: lastGate, hasCredentials, locale, onGuessedAddress });
        if (loginFailed && f.reasonCode === "login_required") f.reason = pure.reasonText("login_failed", locale);
        // (2026-10-21 거짓 pass 가드) ① 에이전트가 시계를 옮긴 뒤의 pass(시계 변형 런은 실행기가 따로 한다)
        //  ② "내 기록이 보여야 하는" 기준인데 앱 화면에서 내 번호를 한 번도 못 본 pass — 이전 런이 남긴 기록일 수 있다.
        if (f.status === "pass" && !cleanupMode && !setupMode && (clockShifted || (ownRecordVisibleAc && !seenOwnRecord))) {
          const code = clockShifted ? "clock_shifted" : "own_record_not_seen";
          judgeLog(a, code);
          return finish({ status: "not_verified", reason: pure.reasonText(code, locale), reasonCode: code, evidence: [] });
        }
        // A3: 근거가 붙은 pass/fail은 다른 눈으로 한 번 더. 동의하지 않거나 답이 깨지면 결과로 치지 않는다.
        // (H3) 재확인은 판정을 바꾸는 must 기준에만.
        if ((f.status === "pass" || f.status === "fail") && ac.priority === "must") {
          let review = null;
          try {
            review = pure.parseJudgeReview(
              await callLlm(
                "You review browser test verdicts. Reply with JSON only.",
                pure.judgeReviewPrompt({
                  ac, verdict: f.status, reason: f.reason, evidence: f.evidence, actions, observationTail: corpus, history,
                  // (2026-10-21 a-3) 재확인도 셋업 사실을 안다 — 모르고 "선행 예약 증거 없음"으로 기각하던 것.
                  ...(setup ? { setupLines: pure.setupContextLines(setup, data, ac), setupExcerpt: setup.excerpt } : {}),
                }),
                300,
              ),
            );
          } catch {
            review = null;
          }
          if (!review || !review.agree) {
            history.push(`(review disagreed: ${review?.why ?? "no answer"} — gather the missing proof, then judge again)`);
            judgeLog(a, "review_disagreed", { finalStatus: f.status, review: { agree: false, why: red(String(review?.why ?? "no answer")).slice(0, TRACE_TEXT_MAX) } });
            // (F4) 진단: 재확인 불일치 11건이 그 자리에서 기준을 끝냈다. 단계가 남았으면 불일치 이유를 들고 한 번 더 해 본다.
            disagreements += 1;
            if (disagreements < 2 && steps < maxSteps - 2) continue;
            return finish({ status: "not_verified", reason: pure.reasonText("judge_disagreed", locale), reasonCode: "judge_disagreed", evidence: [] });
          }
        }
        judgeLog(a, "final", { finalStatus: f.status, ...(f.reasonCode ? { finalReasonCode: f.reasonCode } : {}) });
        return finish(f);
      }
      const desc = red(pure.describeAction(a, locale));
      let res;
      probeBefore = null;
      // S2-min: 동의 없는 런은 입력·고르기를 하지 않는다(시험 데이터를 만들지 않는다).
      if (o.readOnly === true && (a.type === "fill" || a.type === "select")) {
        history.push(`${desc} → BLOCKED (read-only run: the owner did not allow test data; judge not_verified with reasonCode write_not_allowed if this criterion needs it)`);
        continue;
      }
      if (a.type === "click" || a.type === "select") {
        const label = a.target.name ?? a.target.text ?? a.target.label ?? a.target.placeholder ?? "";
        const safety = classifyActionSafety(label);
        if (!safety.safe && safety.category !== "empty/unknown") {
          // (2026-10-20 격차 §8 c-2) 표지 검사는 ownRecord 취소 클릭에서만 한다 — 로그의 markerMatch가 "허용 여부 전체"로 섞이지 않게
          //  markerChecked(검사했나)와 markerMatch(검사 결과)를 나눠 적는다.
          const markerChecked = safety.category === "delete" && a.type === "click" && a.ownRecord === true;
          const markerMatch = markerChecked ? await driver.ownsRecordNear(a.target, markers) : null;
          const allowed = markerMatch === true;
          if (cleanupMode && safety.category === "delete") cleanupClicks.attempts += 1;
          // (2026-10-19 Bae) 취소·삭제 클릭은 대상·표지 일치 여부를 위상 로그에 남긴다 — 측정 기록이 "무엇을 지웠나"를 보여 줄 수 있게.
          plog(`cancel-click ${ac.id} target="${red(label).slice(0, 60)}" ownRecord=${a.ownRecord === true} markerChecked=${markerChecked} markerMatch=${markerMatch} → ${allowed ? "allowed" : "blocked"}`);
          if (!allowed) {
            history.push(`${desc} → BLOCKED (unsafe: ${safety.category}; only records you created may be cancelled — set ownRecord:true on a row that shows phone ${data.phone})`);
            continue;
          }
          // 허용된 내 기록의 취소·삭제: 앱이 confirm()으로 되물으면 이 클릭 동안만 "확인"으로 답한다(그 밖엔 늘 dismiss).
          a = { ...a, acceptDialog: true };
        }
      }
      // (F6) 2026-10-06 진단(Gemini): 에이전트가 지어낸 주소(/admin/today)로 가서 404를 보고 "운영자 화면이 404"라 했다 — 실제 화면은 정상.
      //  앱이 보여 준 링크·지나온 주소·기준 문장에 적힌 경로만 열 수 있다. 짐작한 주소는 아예 열지 않는다(결론의 근거가 될 수 없다).
      if (a.type === "goto" && !known.has(normUrl(a.path)) && !pure.criterionNamesPath(criterionText, a.path)) {
        history.push(`${desc} → BLOCKED (this address was never shown by the app — navigate by clicking the app's own links/buttons; never conclude anything from an address you guessed)`);
        continue;
      }
      const sigBefore = driver.signature ? await driver.signature().catch(() => null) : null;
      if (a.type === "login") {
        if (handoverState) {
          res = await driver.newSession(o.targetUrl, handoverState).then(() => ({ ok: true, note: "session restored" }));
        } else if (o.credentials && !loginFailed) {
          const r = await driver.login(o.credentials);
          res = { ok: r.ok, note: r.ok ? "signed in" : r.reason };
        } else {
          return finish({ status: "not_verified", reason: pure.reasonText("login_required", locale), reasonCode: "login_required", evidence: [] });
        }
      } else if (a.type === "new_session") {
        await driver.newSession(o.targetUrl);
        res = { ok: true, note: "fresh browser opened" };
      } else if (a.type === "set_clock") {
        res = await driver.setClock(a.iso);
        // (2026-10-21 기준 3 위반, bolt r2 A6) 에이전트가 시계를 낮(KST 10:00)으로 옮겨 밤에만 보이는 날짜 결함이 사라진 화면을
        //  보고 pass했다. 시계를 옮긴 뒤의 관찰은 "지금"의 증거가 아니다 — 이 기준의 pass는 받지 않는다(실패 탐지용으로만).
        if (res?.ok) clockShifted = true;
      } else if (a.type === "probe_storage") {
        // A2 탐침: 결과 문장은 관찰 기록(corpus)에 그대로 들어가 판정 근거로 인용할 수 있다.
        const p = driver.storageProbe ? await driver.storageProbe().catch(() => null) : null;
        res = p ? { ok: true, note: pure.describeStorageProbe(p) } : { ok: false, note: "storage probe unavailable" };
        if (p && stateChange) verified = true;
      } else {
        // (2026-10-20 격차 §8 b-3) 입력 뒤 클릭은 기록이 확인될 때까지 기준당 3번까지 잰다. 종전엔 첫 클릭 한 번만 쟀는데 v0는 첫
        //  클릭이 "시간 예약하기"(시간 고르기 창 열기)라 쓰기 0 → 셋업 없음, 진짜 제출은 재지 않았다(같은 런 A4는 pass).
        //  제출 전 화면 글자를 남겨 둔다 — 완료 문구를 "새로 나타난 글자"로만 인정하기 위해(§8 a-4).
        //  (2026-10-21) 탐침은 **제출처럼 보이는 클릭에만** 쓴다 — gemini에서 시간·시술 칩 클릭이 3번을 다 써서, 시술을 고른 뒤의
        //  진짜 성공 제출은 한 번도 재지 못했다(3런 전부). 칩("10:30", "여성 커트 20,000원")은 재지 않는다.
        const clickLabel0 = a.type === "click" ? (a.target?.name ?? a.target?.text ?? a.target?.label ?? "") : "";
        probeBefore = a.type === "click" && filled && !setupInfo.created && autoProbes < MAX_AUTO_PROBES && pure.looksLikeSubmitLabel(clickLabel0) && driver.storageProbe && !cleanupMode ? await driver.bodyText().catch(() => "") : null;
        res = await driver.act(a);
      }
      if (res?.ok) {
        if (a.type === "fill" || a.type === "select") filled = true;
        else if (a.type === "click" && filled && (!stateChange || probeBefore !== null)) {
          stateChange = true;
          // (H2) 핵심 기준: 상태를 바꾼 직후 저장 위치를 자동으로 잰다(LLM 호출 없음). 서버 쓰기 0이면 다른 손님·사장님이
          //  볼 수 있는지를 새 브라우저로 확인하라고 알린다 — Claude 앱(브라우저에만 저장)을 놓친 실측 교정.
          // (2026-10-19 given 셋업) 어느 기준이든 제출 직후를 셋업 재료로 거둔다: 저장 위치·화면 발췌(날짜·시간)·폼까지의 경로·브라우저 상태.
          if (probeBefore !== null) {
            autoProbes += 1;
            await driver.waitAfterSubmit?.().catch(() => {});
            const probe = await driver.storageProbe().catch(() => null);
            const after = await driver.bodyText().catch(() => "");
            const clickLabel = a.target?.name ?? a.target?.text ?? a.target?.label ?? "";
            const judged = pure.judgeSubmitOutcome(probeBefore, after, probe, clickLabel);
            // 탐침마다 판단 근거를 남긴다 — 10-20 r1에서 "셋업 0"이 저장소 변화 문제인지 버튼 글자 문제인지 원자료로 가를 수 없었다.
            plog(`probe ${ac.id} #${autoProbes} click="${red(clickLabel).slice(0, 40)}" writes=${probe?.serverWrites.length ?? "?"} local=${probe?.localChanged ?? "?"} → ${judged.why}`);
            if (judged.created) {
              const facts = pure.extractBookingFacts(judged.newText || after);
              setupInfo.created = true;
              setupInfo.date = facts.date;
              setupInfo.time = facts.time;
              setupInfo.excerpt = after.slice(0, 600);
              setupInfo.serverWrites = probe.serverWrites.length;
              setupInfo.recipe = [...actions, desc];
              // (§8 a-1) 브라우저에만 저장하는 앱도 상태를 남긴다 — "새로고침해도 남는다"류가 그 브라우저에서 시작할 수 있게.
              if (driver.captureState) setupInfo.storageState = await driver.captureState().catch(() => null);
            }
            // 기록이 확인된 클릭에서만 알린다 — 시간 고르기 창을 연 클릭에 "서버에 안 갔다"를 알리면 오도한다.
            if (probe && judged.created && ac.id === pure.CORE_OUTCOME_AC_ID) {
              const line = pure.describeStorageProbe(probe);
              corpus += `\n${line}`;
              history.push(`(automatic check after your submit: ${line}${probe.serverWrites.length === 0 ? " — nothing reached a server; verify with new_session whether another visitor / the owner can see it" : ""})`);
            }
          }
        }
        // (2) 새로고침만으로는 "남는다"를 증명하지 않는다 — 만든 기록을 다른 곳(새 방문자·다른 화면·다른 역할)에서 다시 찾아야.
        else if (stateChange && (a.type === "new_session" || a.type === "goto" || a.type === "login")) verified = true;
      }
      if (a.type === "goto") {
        // 짐작한 주소 + 그 화면이 "없음"일 때만 — 링크는 없어도 실제로 있는 화면(/admin 등)은 정상 근거로 쓴다.
        const status = /HTTP (\d{3})/.exec(res.note ?? "")?.[1];
        const screen = pure.classifyScreen({ status: status ? Number(status) : null, bodyText: await driver.bodyText(), newCrashes: 0 });
        onGuessedAddress = !known.has(normUrl(a.path)) && !screen.ok && (screen.problem === "http_error" || screen.problem === "error_text" || screen.problem === "blank");
        if (onGuessedAddress) res = { ...res, note: `${res.note ?? ""} (this address is not linked from the app — a 'not found' here is not a defect)` };
      } else if (a.type === "click" || a.type === "back" || a.type === "new_session" || a.type === "login") {
        onGuessedAddress = false;
      }
      // (F5) 2026-10-06 진단(Bolt·Claude·Gemini): 같은 단추를 3~9번 눌러도 화면이 그대로인데 계속 눌렀다(필수 선택을 빠뜨린 채).
      //  누르기·키·고르기 뒤 화면·주소·상태 속성이 그대로면 그렇다고 알리고, 두 번째부터는 강한 모델이 다음 수를 고른다.
      if (sigBefore !== null && (a.type === "click" || a.type === "press" || a.type === "select")) {
        const sigAfter = await driver.signature().catch(() => null);
        if (sigAfter === sigBefore) {
          stuck += 1;
          // (2026-10-21 §8 후속) 앱이 팝업(alert)으로 답했으면 "변화 없음"이 아니다 — 그 글자가 다음 수의 단서다(gemini: 시술 미선택).
          res = res.dialog?.length
            ? { ...res, note: `${res.note ?? ""} — THE APP ANSWERED WITH A POPUP (read it: it usually names the missing choice or the input it rejected; fix that, then retry)` }
            : { ...res, ok: res.ok, note: `${res.note ?? ""} — NO VISIBLE CHANGE (look for a required choice above, a validation message, or a disabled button; do not repeat the same action)` };
          if ((stuck >= 2 || desc === lastDesc) && escalations < MAX_ESCALATIONS_PER_AC) {
            escalate = true;
            escalations += 1;
          }
        } else {
          stuck = 0;
        }
      }
      if (cleanupMode && a.acceptDialog === true && res.ok) cleanupClicks.allowedOk += 1;
      lastDesc = desc;
      actions.push(desc);
      history.push(`${desc} → ${res.ok ? "ok" : "failed"}: ${red(res.note ?? "")}`);
      if (!res.ok && /failed/.test(history.at(-2) ?? "") && escalations < MAX_ESCALATIONS_PER_AC && !escalate) {
        escalate = true;
        escalations += 1;
      }
      corpus += `\n${red(res.note ?? "")}`;
    }
    return finish({ status: "not_verified", reason: pure.reasonText("not_reached", locale), reasonCode: "not_reached", evidence: [] });

    async function finish(f) {
      const screenshot = await shot(`agent-${ac.id.replace(/[^A-Za-z0-9_-]/g, "_")}.png`);
      return {
        id: ac.id,
        status: f.status,
        ...(f.scope ? { scope: f.scope } : {}),
        reason: red(f.reason),
        ...(f.reasonCode ? { reasonCode: f.reasonCode } : {}),
        evidence: (f.evidence ?? []).map(red),
        steps,
        actions,
        exercised: { stateChange, verified },
        ...(screenshot ? { screenshot } : {}),
        // 실행기 내부용 — results에 넣기 전에 strip된다(리포트에는 agent.setup 요약만).
        _setup: setupInfo,
        _trace: trace,
        ...(cleanupMode ? { _cleanup: cleanupClicks } : {}),
      };
    }
  }
}

const MOBILE_CHECK_MAX = 8;
/** (H3) 기준 하나에서 강한 모델로 올리는 행동 턴 상한. */
const MAX_ESCALATIONS_PER_AC = 3;
/** (2026-10-20 §8 b-3) 기준 하나에서 입력 뒤 클릭의 저장 자동 탐침 상한(기록이 확인되면 멈춘다). */
const MAX_AUTO_PROBES = 5;

function normUrl(u) {
  try {
    const x = new URL(u);
    x.hash = "";
    return x.toString().replace(/\/$/, "");
  } catch {
    return String(u);
  }
}

/** 화면·버튼 점검 — 같은 출처 화면을 너비 우선으로 열고, 화면마다 안전한 버튼을 한 번씩 눌러 본다. */
export async function runSweep({ driver, pure, startUrl, until, shot, plog = () => {}, maxScreens = pure.SWEEP_MAX_SCREENS, maxButtons = pure.SWEEP_MAX_BUTTONS }) {
  const isSafeText = (t) => classifyActionSafety(t).safe;
  const screens = [];
  const buttons = [];
  const truncated = { screens: false, buttons: false, time: false };
  const clicked = new Set();
  const seen = new Set();
  const queue = [];
  const enqueue = (links) => {
    const { targets, truncated: t } = pure.discoverSweepTargets(startUrl, links, maxScreens, isSafeText);
    if (t) truncated.screens = true;
    for (const u of targets) {
      if (seen.has(u)) continue;
      if (seen.size >= maxScreens) {
        truncated.screens = true;
        break;
      }
      seen.add(u);
      queue.push(u);
    }
  };
  enqueue([{ href: startUrl }]);
  let clicks = 0;
  while (queue.length > 0) {
    if (Date.now() > until) {
      truncated.time = true;
      break;
    }
    const url = queue.shift();
    const crashBefore = driver.crashCount();
    const r = await driver.goto(url);
    const body = await driver.bodyText();
    const newCrashes = driver.crashCount() - crashBefore;
    // 스크립트 오류가 났으면 그 문구를 함께 남긴다(리포트가 "오류 n개"만이 아니라 무엇이었는지 말하게).
    const errorSample = newCrashes > 0 ? String(((await driver.observe().catch(() => null))?.consoleErrors ?? []).find((e) => /^Uncaught/.test(e)) ?? "") : "";
    const cls = pure.classifyScreen({ status: r.status, bodyText: body, newCrashes, ...(errorSample ? { errorSample } : {}) });
    const entry = { url, status: r.status, ...cls };
    if (!cls.ok) {
      const name = await shot(`sweep-${screens.length + 1}.png`);
      if (name) entry.screenshot = name;
    }
    // C10: 열리는 화면은 휴대폰 폭에서 가로 넘침도 잰다(처음 MOBILE_CHECK_MAX개).
    if (cls.ok && driver.mobileCheck && screens.filter((s) => s.mobileOverflowPx !== undefined).length < MOBILE_CHECK_MAX) {
      const m = await driver.mobileCheck(url).catch(() => null);
      if (m && m.overflowPx !== null) entry.mobileOverflowPx = m.overflowPx;
    }
    screens.push(entry);
    enqueue(await driver.links());
    if (!cls.ok || clicks >= maxButtons) {
      if (clicks >= maxButtons && maxButtons > 0) truncated.buttons = true;
      continue;
    }
    const sel = pure.selectSweepButtons(await driver.buttons(), { alreadyClicked: clicked, remaining: maxButtons - clicks, isSafeText });
    for (const label of sel.skippedUnsafe) {
      if (clicked.has(label)) continue;
      clicked.add(label);
      buttons.push({ screen: url, label, outcome: "skipped_unsafe" });
    }
    for (const label of sel.click) {
      if (Date.now() > until) {
        truncated.time = true;
        break;
      }
      clicked.add(label);
      clicks += 1;
      const blockedBefore = driver.blockedWriteCount?.() ?? 0;
      const p0 = await driver.probeButton(label, url);
      // 이 단추가 보낸 쓰기 요청을 우리가 끊었으면, 반응이 없거나 오류가 난 것은 앱 탓이 아니다 — 판단하지 않는다.
      const p = (driver.blockedWriteCount?.() ?? 0) > blockedBefore ? { outcome: "inconclusive", detail: "write_blocked" } : p0;
      buttons.push({ screen: url, label, outcome: p.outcome, ...(p.detail ? { detail: String(p.detail).slice(0, 200) } : {}) });
    }
  }
  plog(`sweep:done screens=${screens.length} clicks=${clicks}`);
  return { screens, buttons, truncated };
}

/**
 * C11: 강제 시간 초과·크래시 때 지금까지 잰 것으로 부분 리포트를 만든다(빈손 실패 대신). 돌지 못한 기준은 "시간 한도"로
 * 확인 못 함 — 판정 사다리는 같다(must 실패가 이미 있으면 Needs Fix, 아니면 확인 못 함). 비밀은 똑같이 가린다.
 */
export async function partialAgentResult(progress) {
  if (!progress || !Array.isArray(progress.acs) || progress.acs.length === 0) return null;
  const pure = await importPure("agent-inspection.js");
  const input = {
    targetUrl: progress.targetUrl, intent: progress.intent, acs: progress.acs, acSource: progress.acSource,
    results: progress.results ?? [], sweep: progress.sweep ?? null, signals: progress.signals ?? {},
    loginDepth: progress.loginDepth ?? "L1", loginMethod: progress.loginMethod ?? "none", partial: true,
  };
  const report = pure.buildAgentReport(input, progress.locale);
  const s = progress.secrets ?? [];
  return {
    decision: pure.decideAgentVerdict(input).decision,
    works: report.works,
    report: pure.redactDeep(report, s),
    agentPrompt: pure.redactSecrets(pure.buildAgentAcFixPrompt(report, progress.locale), s),
    evidenceFiles: [],
  };
}
