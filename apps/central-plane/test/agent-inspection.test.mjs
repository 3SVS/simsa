import { describe, it } from "node:test";
import assert from "node:assert/strict";

// 2026-10-05 agent 엔진(수용 기준 실행기)의 순수 규칙: 행동 검증 · 증거 접지 · 로그인 벽 · 판정 사다리 ·
// 리포트(AC 표·화면·버튼 점검) · 고침 지시는 실제 실패만 · 비밀 가림 · 점검 상한·안전 스킵 · 재검수 같은 기준.

const P = await import("../dist/agent-inspection.js");
const { agentAcsFromDevSpec, devSpecAcSource } = await import("../dist/acceptance-plan.js");
const { salonSpec } = await import("./_salon-spec.mjs");

const ORIGIN = "https://salon.example";
const ac = (id, priority = "must", confirmed = true) => ({ id, title: `기준 ${id}`, given: "g", when: "w", then: `${id} 결과가 보인다`, priority, confirmed });

describe("parseAgentAction — LLM 출력은 검증된 행동만", () => {
  it("코드펜스·설명 섞인 답에서 행동을 꺼낸다", () => {
    const r = P.parseAgentAction('생각: 눌러야 함\n```json\n{"thought":"x","action":{"type":"click","target":{"role":"button","name":"예약하기"}}}\n```', ORIGIN);
    assert.equal(r.ok, true);
    assert.deepEqual(r.action, { type: "click", target: { role: "button", name: "예약하기" } });
  });
  it("(12-03 p-bolt I3) 한도를 넘는 긴 대상 이름은 버리지 않고 앞부분만 남긴다 — 부분 일치로 같은 것을 가리킨다", () => {
    const long = "검토중 12월 3일 심사테스트둘 " + "할 일을 추가하면 목록에 보이고 새로고침해도 남아야 한다 ".repeat(8);
    const r = P.parseAgentAction({ action: { type: "click", target: { role: "button", name: long } } }, ORIGIN);
    assert.equal(r.ok, true);
    assert.equal(r.action.target.name.length <= 120, true);
    assert.equal(long.startsWith(r.action.target.name), true);
    assert.equal(P.parseAgentAction({ action: { type: "click", target: { role: "button", name: "   " } } }, ORIGIN).ok, false, "빈 이름은 여전히 거절");
  });

  it("다른 출처 goto · 허용 밖 키 · 긴 대기 · 대상 없는 클릭은 거절", () => {
    assert.equal(P.parseAgentAction({ type: "goto", path: "https://evil.example/x" }, ORIGIN).ok, false);
    assert.equal(P.parseAgentAction({ type: "goto", path: "javascript:alert(1)" }, ORIGIN).ok, false);
    assert.equal(P.parseAgentAction({ type: "press", key: "Control+A" }, ORIGIN).ok, false);
    assert.equal(P.parseAgentAction({ type: "wait", ms: 60000 }, ORIGIN).ok, false);
    assert.equal(P.parseAgentAction({ type: "click", target: { role: "button" } }, ORIGIN).ok, false);
    assert.equal(P.parseAgentAction({ type: "rm_rf" }, ORIGIN).ok, false);
  });
  it("같은 출처 상대 경로는 절대 주소로", () => {
    const r = P.parseAgentAction({ type: "goto", path: "/admin" }, ORIGIN + "/booking");
    assert.equal(r.ok && r.action.path, "https://salon.example/admin");
  });
  it("new_session · set_clock · login · judge", () => {
    assert.equal(P.parseAgentAction({ type: "new_session" }, ORIGIN).ok, true);
    const c = P.parseAgentAction({ type: "set_clock", iso: "2026-10-06T01:00:00+09:00" }, ORIGIN);
    assert.equal(c.ok && c.action.iso, "2026-10-05T16:00:00.000Z");
    assert.equal(P.parseAgentAction({ type: "login" }, ORIGIN).ok, true);
    const j = P.parseAgentAction({ type: "judge", verdict: "fail", reason: "다른 손님 화면에 예약이 없음", evidenceQuote: "예약 가능", reasonCode: "nope" }, ORIGIN);
    assert.equal(j.ok, true);
    assert.equal(j.action.reasonCode, undefined, "모르는 사유 코드는 버린다");
  });
});

describe("finalizeJudge — 증거 접지와 로그인 벽", () => {
  const corpus = "예약이 완료되었어요 10:30 김서연";
  it("관찰 기록에 있는 인용만 pass/fail로 인정", () => {
    assert.equal(P.finalizeJudge({ type: "judge", verdict: "pass", reason: "r", evidenceQuote: "예약이  완료되었어요" }, { corpus, loginGate: null, hasCredentials: false, locale: "ko" }).status, "pass");
    const fake = P.finalizeJudge({ type: "judge", verdict: "pass", reason: "r", evidenceQuote: "저장 성공" }, { corpus, loginGate: null, hasCredentials: false, locale: "ko" });
    assert.equal(fake.status, "not_verified");
    assert.equal(fake.reasonCode, "evidence_missing");
    const fakeFail = P.finalizeJudge({ type: "judge", verdict: "fail", reason: "r", evidenceQuote: "" }, { corpus, loginGate: null, hasCredentials: false, locale: "ko" });
    assert.equal(fakeFail.status, "not_verified", "지어낸 고장도 막는다");
  });
  it("로그인 벽 앞의 fail은 not_verified — 계정 없음/소셜/문자 인증 사유별", () => {
    const j = { type: "judge", verdict: "fail", reason: "관리 화면이 안 보임", evidenceQuote: "비밀번호" };
    const a = P.finalizeJudge(j, { corpus: "비밀번호", loginGate: "password", hasCredentials: false, locale: "ko" });
    assert.equal(a.status, "not_verified");
    assert.equal(a.reason, "로그인 필요 — 시험 계정을 주시면 들어가서 확인해요");
    assert.equal(P.finalizeJudge(j, { corpus: "x", loginGate: "oauth", hasCredentials: true, locale: "ko" }).reasonCode, "oauth_unsupported");
    assert.equal(P.finalizeJudge(j, { corpus: "x", loginGate: "sms", hasCredentials: true, locale: "ko" }).reasonCode, "sms_unsupported");
  });
  it("짐작한 주소의 '없음'은 고장 근거가 아니다(벤치마크 #1 로컬 실측)", () => {
    const f = P.finalizeJudge({ type: "judge", verdict: "fail", reason: "결과 화면 없음", evidenceQuote: "Page not found" }, { corpus: "Page not found", loginGate: null, hasCredentials: false, locale: "ko", onGuessedAddress: true });
    assert.equal(f.status, "not_verified");
    assert.equal(f.reasonCode, "guessed_address");
  });
  it("확인받지 않은 should 기준의 실패는 고칠 것·고침 지시에 넣지 않고 노트로", () => {
    const acs = [ac("AC-001"), ac("R-2", "should", false)];
    const results = [
      { id: "AC-001", status: "pass", reason: "ok", evidence: ["예약 완료"], steps: 3 },
      { id: "R-2", status: "fail", reason: "로딩 표시 없음", evidence: ["예약하기"], steps: 2 },
    ];
    const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs, acSource: "inferred_at_run", results, sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.equal(rep.findings.length, 0);
    assert.equal(P.buildAgentAcFixPrompt(rep, "ko"), "");
    assert.ok(rep.notes.some((n) => n.includes("고칠 것에 넣지 않음")));
  });
  it("detectLoginGate", () => {
    assert.equal(P.detectLoginGate({ hasPasswordField: true, text: "로그인" }), "password");
    assert.equal(P.detectLoginGate({ hasPasswordField: false, text: "카카오로 로그인" }), "oauth");
    assert.equal(P.detectLoginGate({ hasPasswordField: false, text: "Continue with Google" }), "oauth");
    assert.equal(P.detectLoginGate({ hasPasswordField: false, text: "인증번호를 입력하세요" }), "sms");
    assert.equal(P.detectLoginGate({ hasPasswordField: false, text: "예약하기" }), null);
  });
});

describe("decideAgentVerdict — 판정 사다리", () => {
  const acs = [ac("AC-001"), ac("AC-002"), ac("AC-003", "should")];
  const r = (id, status) => ({ id, status, reason: "r", evidence: [], steps: 1 });
  /** 핵심 일을 상태 변화로 해 보고(입력→제출) 그 뒤 결과를 확인한 기록. */
  const ex = (x) => ({ ...x, exercised: { stateChange: true, verified: true } });
  it("must 실패 하나 → Needs Fix", () => {
    assert.equal(P.decideAgentVerdict({ acs, results: [r("AC-001", "pass"), r("AC-002", "fail")] }).decision, "Needs Fix");
  });
  it("must 전부 통과(확인된 기준) → Ready / 추정 기준 → Conditionally Ready", () => {
    assert.equal(P.decideAgentVerdict({ acs, results: [ex(r("AC-001", "pass")), r("AC-002", "pass"), r("AC-003", "fail")] }).decision, "Ready");
    const inferred = [ac("R-1", "must", false)];
    assert.equal(P.decideAgentVerdict({ acs: inferred, results: [ex(r("R-1", "pass"))] }).decision, "Conditionally Ready");
  });
  it("must 확인 못 함 → Not Verified (\"문제를 찾지 못했어요\" 금지)", () => {
    const v = P.decideAgentVerdict({ acs, results: [r("AC-001", "pass"), r("AC-002", "not_verified")] });
    assert.equal(v.decision, "Not Verified");
    const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs, acSource: "confirmed_inferred", results: [r("AC-001", "pass"), r("AC-002", "not_verified")], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.notEqual(rep.verdict, "문제를 찾지 못했어요");
    assert.equal(rep.works, null);
  });
  it("must가 화면 표시만 확인했으면(핵심 일을 상태 변화로 해 보고 검증한 must 없음) Ready 금지 → Not Verified", () => {
    // 벤치마크 #1 로컬 실측 run-1: "30분 단위 시간이 보인다"·"입력칸이 보인다" 셋만 통과하고 "정상 작동해요"(반대 판정).
    const displayOnly = [r("AC-001", "pass"), r("AC-002", "pass")];
    const v = P.decideAgentVerdict({ acs, results: displayOnly });
    assert.equal(v.decision, "Not Verified");
    assert.equal(v.basis, "core_goal_not_exercised");
    const exercised = [{ ...r("AC-001", "pass"), exercised: { stateChange: true, verified: true } }, r("AC-002", "pass")];
    assert.equal(P.decideAgentVerdict({ acs, results: exercised }).decision, "Ready");
    const notVerifiedAfter = [{ ...r("AC-001", "pass"), exercised: { stateChange: true, verified: false } }, r("AC-002", "pass")];
    assert.equal(P.decideAgentVerdict({ acs, results: notVerifiedAfter }).decision, "Not Verified", "상태를 바꿨어도 남는지·보이는지 확인 안 했으면 아님");
  });
  it("must 없음 → Not Verified", () => {
    assert.equal(P.decideAgentVerdict({ acs: [ac("A", "should")], results: [r("A", "pass")] }).decision, "Not Verified");
  });
  it("화면 고장·버튼 오류 → Needs Fix(반응 없는 버튼은 판정 무영향)", () => {
    const ok = [ex(r("AC-001", "pass")), r("AC-002", "pass")];
    const broken = { screens: [{ url: "/x", status: 500, ok: false, problem: "http_error" }], buttons: [], truncated: { screens: false, buttons: false, time: false } };
    assert.equal(P.decideAgentVerdict({ acs, results: ok, sweep: broken }).decision, "Needs Fix");
    const quiet = { screens: [{ url: "/", status: 200, ok: true }], buttons: [{ screen: "/", label: "장식", outcome: "no_reaction" }], truncated: { screens: false, buttons: false, time: false } };
    assert.equal(P.decideAgentVerdict({ acs, results: ok, sweep: quiet }).decision, "Ready");
  });
  it("없는 앱(404) → Needs Fix, AC는 app_missing", () => {
    const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs, acSource: "interview", results: [], sweep: null, signals: { pageNotFound: true, loadStatus: 404 }, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.equal(rep.works, false);
    assert.ok(rep.acTable.every((x) => x.reasonCode === "app_missing"));
    assert.ok(rep.findings.some((f) => f.code === "page_not_found"), "#594 신호 유지");
  });
});

describe("리포트 · 고침 지시는 실제 실패에서만", () => {
  const acs = [ac("AC-001"), ac("AC-002"), ac("AC-003", "should")];
  const results = [
    { id: "AC-001", status: "pass", reason: "예약됨", evidence: ["예약 완료"], steps: 4 },
    { id: "AC-002", status: "fail", reason: "다른 손님 화면에서 10:30이 여전히 선택 가능", evidence: ["10:30 예약 가능"], steps: 7, actions: ["10:30 고르기", "다른 손님처럼 새 브라우저로 열기"] },
    { id: "AC-003", status: "not_verified", reason: P.reasonText("login_required"), reasonCode: "login_required", evidence: [], steps: 2 },
  ];
  const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "미용실 예약", acs, acSource: "document", results, sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
  it("AC 표 · 요약 · 출처 라벨 · 문서와 다름", () => {
    assert.equal(rep.engine, "agent");
    assert.deepEqual(rep.acTable.map((x) => x.status), ["pass", "fail", "not_verified"]);
    assert.equal(rep.acSummary.mustPass, 1);
    assert.equal(rep.agent.acSourceLabel, "올려 주신 기획서(문서)의 기준");
    assert.ok(rep.notes.some((n) => n.includes("생각하신 것과 달라요")));
    assert.ok(rep.notes.some((n) => n.startsWith("이렇게 이해하고 검사했어요")));
  });
  it("findings = 실패한 AC만(확인 못 한 AC는 노트)", () => {
    assert.equal(rep.findings.length, 1);
    assert.equal(rep.findings[0].code, "ac_broken");
    assert.match(rep.findings[0].what, /기준 AC-002/);
  });
  it("고침 지시: 실패 AC의 순서·기대·실제만, 실패가 없으면 빈 문자열", () => {
    const p = P.buildAgentAcFixPrompt(rep, "ko");
    assert.match(p, /AC-002/);
    assert.match(p, /다른 손님처럼 새 브라우저로 열기/);
    assert.doesNotMatch(p, /AC-001|AC-003/);
    const clean = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs: [ac("AC-001")], acSource: "interview", results: [results[0]], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.equal(P.buildAgentAcFixPrompt(clean, "ko"), "");
    assert.equal(clean.findings.length, 0);
  });
  it("B4 고침 지시: 재현 순서·근거·탐침에서만 나온 추정 원인", () => {
    const r2 = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs: [ac("CORE-1")], acSource: "interview", results: [{ id: "CORE-1", status: "fail", reason: "다른 손님 화면에 안 보임", evidence: ["storage probe: server write requests since this check started = 0; localStorage changed = yes; sessionStorage changed = no; verdict hint: saved only in this browser"], steps: 4, actions: ["예약하기 누르기"] }], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    const p = P.buildAgentAcFixPrompt(r2, "ko");
    assert.match(p, /재현 순서: 예약하기 누르기/);
    assert.match(p, /추정 원인: 데이터가 방문자 브라우저 저장소/);
    assert.equal(P.probableCause("버튼이 안 눌림", "ko"), null, "근거 없으면 원인을 지어내지 않는다");
  });
  it("EN 리포트에 한글 없음(기준 문장 제외)", () => {
    const en = P.buildAgentReport({ targetUrl: ORIGIN, intent: "booking", acs: [{ ...ac("AC-001"), title: "Booking", then: "booking shows" }], acSource: "interview", results: [{ id: "AC-001", status: "pass", reason: "seen", evidence: ["Booked"], steps: 2 }], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "en");
    assert.doesNotMatch(JSON.stringify({ v: en.verdict, o: en.oneLine, n: en.notes, s: en.nextSteps }), /[가-힣]/);
  });
});

describe("비밀 가림", () => {
  it("원문·URL 인코딩·JSON 이스케이프 변형까지, 깊은 객체 전부", () => {
    const secrets = ["owner@salon.kr", "p@ss \"word\"1"];
    const obj = { a: "로그인 owner@salon.kr 으로", b: ["?u=owner%40salon.kr"], c: { d: 'pw "p@ss \\"word\\"1"' } };
    const out = JSON.stringify(P.redactDeep(obj, secrets));
    assert.doesNotMatch(out, /owner@salon\.kr|owner%40salon|p@ss/);
    assert.ok(out.includes(P.REDACTED));
  });
  it("너무 짧은 값은 가림 기준으로 쓰지 않는다(본문 전체 파괴 방지)", () => {
    assert.equal(P.redactSecrets("abc def", ["a"]), "abc def");
  });
});

describe("화면·버튼 점검 — 상한과 안전", () => {
  const safe = (t) => !/삭제|결제|logout/i.test(t);
  it("같은 출처만 · 해시 무시 · 파일 제외 · 로그아웃 경로 제외 · 25개 상한", () => {
    const links = [
      { href: "/a#x" }, { href: "/a" }, { href: "https://other.example/" }, { href: "mailto:x@y" }, { href: "/file.pdf" }, { href: "/logout" },
      ...Array.from({ length: 40 }, (_, i) => ({ href: `/p${i}` })),
    ];
    const r = P.discoverSweepTargets(ORIGIN + "/", links, P.SWEEP_MAX_SCREENS, safe);
    assert.equal(r.targets.length, 25);
    assert.equal(r.truncated, true);
    assert.ok(r.targets.every((u) => u.startsWith(ORIGIN)));
    assert.ok(!r.targets.some((u) => /logout|pdf|#/.test(u)));
    assert.equal(r.targets.filter((u) => u.endsWith("/a")).length, 1);
  });
  it("버튼: 위험한 이름은 누르지 않고 기록, 화면당 8·남은 몫 상한, 이미 누른 이름 제외", () => {
    const labels = ["예약하기", "예약 삭제", "결제하기", "예약하기", ...Array.from({ length: 20 }, (_, i) => `버튼${i}`)];
    const r = P.selectSweepButtons(labels, { alreadyClicked: new Set(["버튼0"]), remaining: 60, isSafeText: safe });
    assert.deepEqual(r.skippedUnsafe, ["예약 삭제", "결제하기"]);
    assert.equal(r.click.length, P.SWEEP_MAX_BUTTONS_PER_SCREEN);
    assert.ok(!r.click.includes("버튼0"));
    assert.equal(P.selectSweepButtons(labels, { alreadyClicked: new Set(), remaining: 3, isSafeText: safe }).click.length, 3);
  });
  it("classifyScreen", () => {
    assert.equal(P.classifyScreen({ status: 500, bodyText: "x", newCrashes: 0 }).problem, "http_error");
    assert.equal(P.classifyScreen({ status: 401, bodyText: "로그인해 주세요", newCrashes: 0 }).ok, true);
    assert.equal(P.classifyScreen({ status: 200, bodyText: "", newCrashes: 0 }).problem, "blank");
    assert.equal(P.classifyScreen({ status: 200, bodyText: "Application error: a client-side exception", newCrashes: 0 }).problem, "error_text");
    assert.equal(P.classifyScreen({ status: 200, bodyText: "예약", newCrashes: 1 }).problem, "crash");
    // (2026-12-05 Tribo) 내용이 보이는 화면의 스크립트 오류는 "열리지 않는 화면"이 아니다 — ok는 true, 오류는 따로 적는다.
    const page = "TORRIDEN Dive-In Low Molecule Hyaluronic Acid Serum Authentic K-Beauty ₱1,099 Quantity: 1 Add to Cart Buy Now Description A lightweight serum";
    const se = P.classifyScreen({ status: 200, bodyText: page, newCrashes: 3, errorSample: "Uncaught Error: Minified React error #418" });
    assert.deepEqual([se.ok, se.problem], [true, "script_error"]);
    assert.match(se.detail, /3 uncaught error\(s\): Uncaught Error: Minified React error #418/);
    assert.equal(P.classifyScreen({ status: 200, bodyText: "Application error: a client-side exception " + page, newCrashes: 2 }).problem, "error_text", "오류 문구가 보이면 여전히 고장 화면");
    const sweep = { screens: [{ url: "https://x/p/1", status: 200, ...se }, { url: "https://x/p/2", status: 200, ...se }, { url: "https://x/ok", status: 200, ok: true }], buttons: [], truncated: { screens: false, buttons: false, time: false } };
    const br = P.sweepBreakage(sweep);
    assert.equal(br.screens.length, 0, "판정을 뒤집는 목록에는 없다");
    assert.equal(br.scriptErrors.length, 2);
    assert.notEqual(P.decideAgentVerdict({ acs: [], results: [], sweep }).basis, "sweep_broken", "스크립트 오류만으로 '작동 안 해요'가 되지 않는다");
    const crashed = { ...sweep, screens: [{ url: "https://x/dead", status: 200, ok: false, problem: "crash" }] };
    assert.equal(P.decideAgentVerdict({ acs: [], results: [], sweep: crashed }).basis, "sweep_broken", "내용이 없는 크래시는 그대로 고장");
  });
});

describe("(1) 시각 경계 도우미", () => {
  it("한국 새벽 00:30 — 한국 날짜 기준(UTC 날짜가 하루 앞서 갈리는 경우 포함)", () => {
    assert.equal(P.kstEarlyMorningIso(Date.parse("2026-10-05T11:00:00Z")), "2026-10-04T15:30:00.000Z"); // KST 10-05 20:00
    assert.equal(P.kstEarlyMorningIso(Date.parse("2026-10-05T16:00:00Z")), "2026-10-05T15:30:00.000Z"); // KST 10-06 01:00
  });
  it("시간 어휘가 있는 기준만", () => {
    assert.equal(P.isTimeRelated({ title: "오늘 예약 목록", given: "", when: "", then: "" }), true);
    assert.equal(P.isTimeRelated({ title: "Task list", given: "", when: "", then: "items show the due date" }), true);
    assert.equal(P.isTimeRelated({ title: "가격 표시", given: "", when: "", then: "원 단위" }), false);
  });
});

describe("C13 빌더 지문 · 결함 분류", () => {
  it("호스트·마크업으로 빌더", () => {
    assert.equal(P.detectBuilder({ url: "https://my-town-salon.lovable.app/" }), "lovable");
    assert.equal(P.detectBuilder({ url: "https://x-8vq8.bolt.host/" }), "bolt");
    assert.equal(P.detectBuilder({ url: "https://1-pi-three-qk0pjsjigw.vercel.app/" }), "v0");
    assert.equal(P.detectBuilder({ url: "https://my-site.vercel.app/", html: "<html></html>" }), "vercel_other");
    assert.equal(P.detectBuilder({ url: "https://cosmic-crostata-7c1265.netlify.app/" }), "netlify_static");
    assert.equal(P.detectBuilder({ url: "https://example.com/", html: "<script src=lovable-tagger>" }), "lovable");
    assert.equal(P.detectBuilder({ url: "not a url" }), "unknown");
  });
  it("관찰 신호로 결함 분류(주제 단어 아님)", () => {
    const f = (reason, evidence = [], status = "fail", reasonCode) => P.classifyDefect({ status, reason, evidence, reasonCode });
    assert.equal(f("공유 안 됨", ["storage probe: ...; verdict hint: saved only in this browser"]), "client_only_storage");
    assert.equal(f("새 브라우저에서 다른 손님에게 보이지 않아요"), "not_shared_across_users");
    assert.equal(f("'오늘'이 UTC 날짜로 보여요"), "timezone_date");
    assert.equal(f("새로고침하니 사라졌어요"), "data_not_persisted");
    assert.equal(f("사이트 연결 설정이 필요하다고 나와요"), "missing_backend_config");
    assert.equal(f("x", ["Uncaught Error: Minified React error #418"]), "runtime_error");
    assert.equal(f("r", [], "not_verified", "login_required"), "auth_gate");
    assert.equal(f("r", [], "not_verified", "budget"), "other");
  });
  it("리포트에 builder·defects가 실린다(시간·근거 부족으로 못 본 것은 결함 아님)", () => {
    const rep = P.buildAgentReport({
      targetUrl: "https://a.lovable.app/", intent: "i", acs: [ac("A"), ac("B"), ac("C")], acSource: "interview",
      results: [
        { id: "A", status: "fail", reason: "새로고침하니 사라졌어요", evidence: ["x"], steps: 3 },
        { id: "B", status: "not_verified", reason: "r", reasonCode: "budget", evidence: [], steps: 0 },
        { id: "C", status: "not_verified", reason: "r", reasonCode: "login_required", evidence: [], steps: 1 },
      ],
      sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none",
    }, "ko");
    assert.equal(rep.agent.builder, "lovable");
    assert.deepEqual(rep.agent.defects.map((d) => [d.acId, d.defectClass]), [["A", "data_not_persisted"], ["C", "auth_gate"]]);
  });
});

describe("재검수는 같은 기준 · 지시서 AC 출처", () => {
  it("B6 비교: 고쳐진 것·새로 깨진 것·그대로 안 되는 것", () => {
    const prev = JSON.stringify({ engine: "agent", acTable: [{ id: "A", status: "fail" }, { id: "B", status: "pass" }, { id: "C", status: "fail" }] });
    const cmp = P.compareAgentRuns(prev, { acTable: [{ id: "A", status: "pass" }, { id: "B", status: "fail" }, { id: "C", status: "fail" }] });
    assert.deepEqual(cmp, { fixed: ["A"], newlyBroken: ["B"], stillBroken: ["C"] });
    assert.equal(P.compareAgentRuns('{"engine":"classic"}', { acTable: [] }), null);
  });
  it("리포트에 남긴 AC 정의를 그대로 꺼낸다", () => {
    const acs = [ac("AC-001"), { ...ac("AC-002", "should", false), steps: ["예약 화면 열기"] }];
    const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs, acSource: "confirmed_inferred", results: [], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.deepEqual(P.acsFromAgentReport(JSON.stringify(rep)), acs);
    assert.equal(P.acsFromAgentReport('{"engine":"classic"}'), null);
    assert.equal(P.acsFromAgentReport("not json"), null);
  });
  it("G2 (Bae 결정 '기본 체크 해제') must = 사용자가 직접 체크한 것 + 직접 적은 것 · 체크 안 한 추론은 should — 그 실패가 '고쳐야 해요'를 만들지 않는다", () => {
    // 카드에서 AC-001은 체크, AC-002는 "빠진 것"에 직접 적음, FR-003(AC-003)은 체크 안 함 → 생성기가 should로 낸다.
    const spec = salonSpec({ source: "inferred", confirmed: ["AC-001", "AC-002"] });
    spec.features[2].priority = "should";
    spec.meta.provenance.userTextAcIds = ["AC-002"];
    const acs = agentAcsFromDevSpec(spec);
    // 2026-10-18(격차 §1-2): 상한에 잘릴 때 직접 적은 것이 먼저 남도록 user_text가 user_checked 앞에 선다 — 우선순위·출처 자체는 그대로.
    assert.deepEqual(acs.map((a) => [a.id, a.priority, a.origin]), [["AC-002", "must", "user_text"], ["AC-001", "must", "user_checked"], ["AC-003", "should", "inferred"]]);
    const r = (id, status) => ({ id, status, reason: "r", evidence: ["x"], steps: 3 });
    assert.notEqual(P.decideAgentVerdict({ acs, results: [r("AC-001", "pass"), r("AC-002", "not_verified"), r("AC-003", "fail")] }).decision, "Needs Fix", "체크 안 한 기준의 실패");
    assert.equal(P.decideAgentVerdict({ acs, results: [r("AC-001", "fail")] }).decision, "Needs Fix", "체크한 기준의 실패");
  });
  it("G2 런에서 추정한 기준은 사용자가 고른 게 아니다 — 항상 should", () => {
    const acs = P.parseInferredAcs(JSON.stringify({ acs: [{ title: "예약", then: "완료", priority: "must" }] }));
    assert.equal(acs[0].priority, "should");
    // 사용자 must가 없으면 기본 기준(CORE-1)도 must가 아니다
    assert.equal(P.withCoreOutcomeAc(acs, "i", false)[0].priority, "should");
    assert.equal(P.withCoreOutcomeAc([{ ...acs[0], priority: "must", confirmed: true }], "i", true)[0].priority, "must");
  });
  it("H1 실패 이유는 '얻을 수 없는 결과'여야 한다 — run 3의 거짓 실패 문장 3개는 구조 해석", () => {
    for (const ui of [
      "시간을 고르지 않아도 예약자 정보 입력 단계가 이미 보여서 시간 선택이 필요하다는 상태가 유지되지 않았습니다.",
      "시간을 고르지 않아도 연락처 입력 단계로 이미 진행되어 있어요.",
      "오후 7시 이후 시간이 없어야 하는데 19:00이 예약 가능한 버튼으로 보입니다.",
    ]) assert.equal(P.failReasonIsOutcome(ui), false, ui);
    for (const real of [
      "필수 정보를 넣고 예약하기를 눌렀지만 예약이 접수되거나 완료 화면으로 이동하지 않았습니다.",
      "예약 확인 화면은 보였지만 서버 저장이 없어서 다른 손님이나 사장님 화면에 공유되는 핵심 흐름이 끝까지 된다고 볼 수 없어요.",
      "같은 시간에 두 번째 손님의 예약도 접수되어 중복 예약이 생겼어요.",
      "The booking disappeared after reload.",
    ]) assert.equal(P.failReasonIsOutcome(real), true, real);
  });
  it("G3 막힌 이유 정리: app_missing은 에이전트가 못 쓴다, 로그인 이유는 벽이 보일 때만", () => {
    assert.equal(P.sanitizeAgentReasonCode("app_missing", { loginGate: null, readOnly: false }), undefined);
    assert.equal(P.sanitizeAgentReasonCode("login_required", { loginGate: null, readOnly: false }), undefined);
    assert.equal(P.sanitizeAgentReasonCode("login_required", { loginGate: "password", readOnly: false }), "login_required");
    assert.equal(P.sanitizeAgentReasonCode("write_not_allowed", { loginGate: null, readOnly: false }), undefined);
    assert.equal(P.sanitizeAgentReasonCode("api_key_required", { loginGate: null, readOnly: false }), "api_key_required");
    assert.equal(P.looksLikeInputValidation("휴대폰 번호 형식이 올바르지 않습니다"), true);
    assert.equal(P.looksLikeInputValidation("예약이 저장되지 않았어요"), false);
  });
  it("지시서 → AC: human 제외 · 기능 우선순위 · 역추론은 확인된 것만 confirmed", () => {
    // 역추론 지시서는 must AC가 전부 확인돼야 유효하다(D-2 amend) — 그래서 must 셋 모두 확인, should는 없음.
    const spec = salonSpec({ source: "inferred", confirmed: ["AC-001", "AC-002", "AC-003"] });
    const acs = agentAcsFromDevSpec(spec);
    assert.deepEqual(acs.map((a) => [a.id, a.priority, a.confirmed]), [["AC-001", "must", true], ["AC-002", "must", true], ["AC-003", "must", true]]);
    assert.deepEqual(acs[0].steps, ["/ 열기", "10:30 고르기", "예약하기 누름"]);
    assert.ok(!acs.some((a) => a.id === "AC-004"), "human 기준은 실행기가 하지 않는다");
    assert.equal(devSpecAcSource(spec, "code"), "confirmed_inferred");
    assert.equal(devSpecAcSource(salonSpec(), "spec"), "document");
    assert.equal(devSpecAcSource(salonSpec(), "idea"), "interview");
    assert.deepEqual(agentAcsFromDevSpec({ broken: true }), []);
  });
});

describe("2026-10-18 재검수는 11번째 AC를 잃지 않는다(옛 코드: acsFromAgentReport가 10개로 잘라 CORE-1 포함 11개 런의 마지막 기준이 재검수에서 빠짐)", () => {
  it("리포트에 11개 → 11개 그대로", () => {
    const acs = Array.from({ length: 11 }, (_, i) => ac(`AC-${String(i + 1).padStart(3, "0")}`, i < 7 ? "must" : "should"));
    const rep = P.buildAgentReport({ targetUrl: ORIGIN, intent: "i", acs, acSource: "confirmed_inferred", results: [], sweep: null, signals: {}, loginDepth: "L1", loginMethod: "none" }, "ko");
    assert.equal(P.acsFromAgentReport(JSON.stringify(rep)).length, 11);
  });
});

describe("2026-10-19 given 셋업 — 순수 함수(옛 코드에는 없다)", () => {
  const ac = (id, given, when, then = "t") => ({ id, title: id, given, when, then, priority: "must", confirmed: true });
  it("classifyPrecondition: A3(기록+새 브라우저) · A6(관리·오늘) · A7(취소) · A5(새로고침=같은 브라우저) · CORE-1은 셋업 대상 아님", () => {
    assert.deepEqual(P.classifyPrecondition(ac("A3", "어떤 날짜·시간에 예약이 하나 있다", "다른 손님(새 브라우저)이 같은 날짜·시간을 고르려 한다")), { needsRecord: true, otherSession: true, adminScreen: false, cancels: false, needsToday: false, sameSession: false });
    const a6 = P.classifyPrecondition(ac("A6", "오늘 날짜에 예약이 1건 이상 있다", "사장님이 관리 화면을 연다", "오늘 예약 목록이 시간순으로 보인다"));
    assert.equal(a6.needsRecord, true);
    assert.equal(a6.adminScreen, true);
    assert.equal(a6.needsToday, true);
    assert.equal(P.classifyPrecondition(ac("A7", "관리 화면에 예약이 1건 보인다", "그 예약을 취소한다")).cancels, true);
    const a5 = P.classifyPrecondition(ac("A5", "예약을 마쳤다", "새로고침하거나 새 브라우저로 다시 연다"));
    assert.equal(a5.needsRecord, true);
    // (§8 a-1) 새로고침이 있으면 기록을 만든 브라우저에서 시작한다 — 새 브라우저 확인은 에이전트가 new_session으로. 옛 스펙
    //  ("새 브라우저가 이긴다")은 브라우저에만 저장하는 앱의 A5를 기록 없는 빈 브라우저에서 시작시켜 6/6 확인 못 함을 만들었다.
    assert.equal(a5.sameSession, true);
    assert.equal(a5.otherSession, true);
    assert.equal(P.classifyPrecondition(ac("A5b", "예약을 마쳤다", "새로고침한다")).sameSession, true);
    assert.equal(P.classifyPrecondition(ac("A1", "예약 화면에서 날짜를 골랐다", "시간 목록을 본다")).needsRecord, false);
    assert.equal(P.classifyPrecondition(ac("CORE-1", "예약이 있다", "w")).needsRecord, false);
    assert.equal(P.classifyPrecondition(ac("B1", "A booking has been made for today", "another customer opens the site")).needsRecord, true);
  });
  it("orderAcsByPrecondition: CORE-1 → must(기록 불필요) → must(기록 필요) → should, 안정", () => {
    const acs = [ac("A3", "예약이 하나 있다", "w"), { ...ac("CORE-1", "", "w") }, ac("A1", "예약 화면", "w"), { ...ac("A9", "", "w"), priority: "should" }, ac("A2", "", "w")];
    assert.deepEqual(P.orderAcsByPrecondition(acs).map((a) => a.id), ["CORE-1", "A1", "A2", "A3", "A9"]);
  });
  it("extractBookingFacts: ISO·한국식 날짜와 시각", () => {
    assert.deepEqual(P.extractBookingFacts("예약이 완료되었어요 2026-10-19 오전 10:30 심사테스트"), { date: "2026-10-19", time: "10:30" });
    assert.deepEqual(P.extractBookingFacts("10월 19일 14:00 예약 완료", new Date("2026-10-19T03:00:00Z")), { date: "2026-10-19", time: "14:00" });
    assert.deepEqual(P.extractBookingFacts("예약되었습니다"), { date: null, time: null });
  });
  it("koreanTestData(seed, runTag): 같은 seed = 같은 번호, 메모에 표지 · stableSeed는 결정론", () => {
    assert.equal(P.koreanTestData(4242, "r1").phone, P.koreanTestData(4242, "r2").phone);
    assert.match(P.koreanTestData(4242, "r3k9").memo, /테스트 r3k9\)/);
    assert.equal(P.stableSeed("vc_abc"), P.stableSeed("vc_abc"));
    assert.notEqual(P.stableSeed("vc_abc"), P.stableSeed("vc_abd"));
  });
  it("셋업 사유 코드는 에이전트가 고르면 지워지고(실행기 전용), 결함 목록에서 빠진다", () => {
    for (const c of ["precondition_not_met", "setup_not_consented", "setup_skipped_budget"]) {
      assert.equal(P.sanitizeAgentReasonCode(c, { loginGate: null, readOnly: false }), undefined, c);
      assert.deepEqual(P.defectsOf([{ id: "A3", priority: "must", status: "not_verified", reasonCode: c, reason: "r", evidence: [] }]), [], c);
      assert.match(P.reasonText(c, "ko"), /.+/);
      assert.match(P.reasonText(c, "en"), /.+/);
    }
    assert.match(P.reasonText("setup_not_consented", "ko"), /테스트 데이터 생성 미동의/);
  });
  it("setupContextLines는 프롬프트와 관찰 기록에 같은 문장으로 — 인용 접지", () => {
    const td = P.koreanTestData(1, "t");
    const lines = P.setupContextLines({ byAc: "CORE-1", date: "2026-10-19", time: "10:30", excerpt: "", serverWrites: 2, recipe: ["이름 입력", "예약하기 클릭"] }, td);
    assert.match(lines[0], /Setup done earlier in this run \(by CORE-1\)/);
    assert.match(lines[0], /date=2026-10-19, time=10:30 \(server write requests = 2\)/);
    assert.match(lines[1], /Known path to the booking form.*이름 입력 → 예약하기 클릭/);
  });
});

describe("2026-12-05 실앱 실측 — 보기만 모드에서 확정 기준이 전부 통과하면 '확인 못 했어요'가 아니다", () => {
  const acs = [ac("CORE-1"), ac("T1"), ac("T2")];
  const res = (id, status, reasonCode) => ({ id, status, reason: "r", evidence: [], steps: 1, ...(reasonCode ? { reasonCode } : {}) });
  it("확정 기준 전부 pass + CORE-1은 동의 없어 못 봄 → 문제를 찾지 못했어요(works는 null)", () => {
    const v = P.decideAgentVerdict({ acs, results: [res("CORE-1", "not_verified", "write_not_allowed"), res("T1", "pass"), res("T2", "pass")] });
    assert.deepEqual([v.decision, v.works, v.basis], ["Conditionally Ready", null, "confirmed_passed_view_only"]);
  });
  it("확정 기준 하나라도 못 봤거나, CORE-1을 다른 이유로 못 봤으면 종전대로 확인 못 함", () => {
    assert.equal(P.decideAgentVerdict({ acs, results: [res("CORE-1", "not_verified", "write_not_allowed"), res("T1", "pass"), res("T2", "not_verified")] }).decision, "Not Verified");
    assert.equal(P.decideAgentVerdict({ acs, results: [res("CORE-1", "not_verified", "login_required"), res("T1", "pass"), res("T2", "pass")] }).decision, "Not Verified");
  });
  it("실패가 있으면 여전히 고쳐야 해요 · 확정 기준이 없으면(기본 기준뿐) 긍정하지 않는다", () => {
    assert.equal(P.decideAgentVerdict({ acs, results: [res("CORE-1", "not_verified", "write_not_allowed"), res("T1", "fail"), res("T2", "pass")] }).decision, "Needs Fix");
    assert.equal(P.decideAgentVerdict({ acs: [ac("CORE-1")], results: [res("CORE-1", "not_verified", "write_not_allowed")] }).decision, "Not Verified");
  });
  it("판단할 수 없는 버튼(inconclusive)은 고장 목록에 없다", () => {
    const sweep = { screens: [], buttons: [{ screen: "u", label: "Sign in", outcome: "inconclusive", detail: "empty_form_submit" }, { screen: "u", label: "죽은 버튼", outcome: "no_reaction" }], truncated: { screens: false, buttons: false, time: false } };
    const br = P.sweepBreakage(sweep);
    assert.deepEqual(br.noReaction.map((b) => b.label), ["죽은 버튼"]);
  });
});

describe("2026-12-05 코스나우 실측 — 보기만 모드로 로그인하면 화면 점검이 단추를 누르지 않는다", async () => {
  const { runSweep } = await import("../inspector-container/agent-run.mjs");
  const fake = (pressed) => ({
    crashCount: () => 0,
    goto: async () => ({ status: 200 }),
    bodyText: async () => "리포트 목록 " + "내용 ".repeat(60),
    observe: async () => ({ consoleErrors: [] }),
    links: async () => [],
    buttons: async () => ["도움돼요", "즐겨찾기 추가"],
    probeButton: async (label) => { pressed.push(label); return { outcome: "ok" }; },
  });
  it("maxButtons 0 → 화면은 열어 보고 단추는 하나도 누르지 않는다(잘림 표시도 없다)", async () => {
    const pressed = [];
    const r = await runSweep({ driver: fake(pressed), pure: P, startUrl: "https://x.example/", until: Date.now() + 5000, shot: async () => null, maxScreens: 3, maxButtons: 0 });
    assert.equal(r.screens.length, 1);
    assert.deepEqual(pressed, []);
    assert.equal(r.truncated.buttons, false);
  });
  it("대조: 한도가 있으면 누른다", async () => {
    const pressed = [];
    await runSweep({ driver: fake(pressed), pure: P, startUrl: "https://x.example/", until: Date.now() + 5000, shot: async () => null, maxScreens: 3, maxButtons: 5 });
    assert.equal(pressed.length > 0, true);
  });
  it("러너 배선: 보기만 + 로그인(L1 아님)일 때 한도를 0으로 넘긴다", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../inspector-container/agent-run.mjs", import.meta.url), "utf8");
    assert.match(src, /const viewOnlyLoggedIn = o\.readOnly === true && loginDepth !== "L1";/);
    // 2026-12-07: 드라이버가 쓰기 막기를 지원하면 단추를 다시 누른다(서버의 기록은 바뀌지 않는다). 지원하지 않으면 종전대로 0.
    assert.match(src, /maxButtons: viewOnlyLoggedIn && !writeBlocked \? 0 : /);
    assert.match(src, /if \(o\.readOnly === true && loginDepth !== "L1" && typeof driver\.setWriteBlock === "function"\) \{\s*driver\.setWriteBlock\(true\);/);
  });
});

describe("2026-12-07 쓰기 막기 — 끊은 요청이 있었던 판정은 앱의 동작이 아니다", async () => {
  const { runSweep } = await import("../inspector-container/agent-run.mjs");
  it("화면 점검: 단추가 보낸 쓰기 요청을 끊었으면 그 단추는 판단하지 않는다(inconclusive)", async () => {
    let blocked = 0;
    const driver = {
      crashCount: () => 0, goto: async () => ({ status: 200 }), bodyText: async () => "목록 " + "내용 ".repeat(60), observe: async () => ({ consoleErrors: [] }), links: async () => [],
      buttons: async () => ["도움돼요", "펼치기"],
      probeButton: async (label) => { if (label === "도움돼요") blocked += 1; return { outcome: label === "도움돼요" ? "no_reaction" : "ok" }; },
      blockedWriteCount: () => blocked,
    };
    const r = await runSweep({ driver, pure: P, startUrl: "https://x.example/", until: Date.now() + 5000, shot: async () => null, maxScreens: 2, maxButtons: 5 });
    assert.deepEqual(r.buttons.map((b) => [b.label, b.outcome, b.detail ?? null]), [["도움돼요", "inconclusive", "write_blocked"], ["펼치기", "ok", null]]);
    assert.equal(P.sweepBreakage(r).noReaction.length, 0);
  });
  it("러너 배선: 기준을 확인하는 동안 끊은 요청이 있으면 통과·실패를 '동의가 없어 확인 못 함'으로 낮춘다 · 로그인은 막지 않는다", async () => {
    const { readFileSync } = await import("node:fs");
    const run = readFileSync(new URL("../inspector-container/agent-run.mjs", import.meta.url), "utf8");
    assert.match(run, /const blockedAtAcStart = driver\.blockedWriteCount\?\.\(\) \?\? 0;/);
    assert.match(run, /if \(blockedDuringAc > 0 && r\.status !== "not_verified"\) \{[\s\S]{0,260}reasonCode: "write_not_allowed"/);
    const drv = readFileSync(new URL("../inspector-container/agent-driver.mjs", import.meta.url), "utf8");
    assert.match(drv, /if \(!writeBlock \|\| m === "GET" \|\| m === "HEAD" \|\| m === "OPTIONS"\) return route\.fallback\(\);/);
    assert.match(drv, /const wasBlocking = writeBlock;\s*writeBlock = false;\s*try \{\s*return await this\.loginInner\(/);
    assert.match(drv, /ERR_BLOCKED_BY_CLIENT/);
  });
});

describe("2026-12-07 프로덕션 Tribo — 추정 기준이 통과했으면 본 것을 말한다(판정은 그대로)", () => {
  const should = (id) => ({ ...ac(id, "should", false) });
  const res = (id, status, reasonCode) => ({ id, status, reason: "r", evidence: [], steps: 1, ...(reasonCode ? { reasonCode } : {}) });
  it("판정은 그대로 확인 못 함이다 — 추정 기준의 통과로 긍정 판정을 내지 않는다(벤치마크 #1 규칙 유지)", () => {
    const acs = [should("CORE-1"), should("R-1"), should("R-2")];
    const v = P.decideAgentVerdict({ acs, results: [res("CORE-1", "not_verified", "write_not_allowed"), res("R-1", "pass"), res("R-2", "pass")] });
    assert.deepEqual([v.decision, v.works, v.basis], ["Not Verified", null, "no_must_criteria"]);
  });
  it("리포트 한 줄이 '추정한 기준 n개'와 확정 권유를 말한다(KO/EN)", () => {
    const acs = [should("R-1"), should("R-2")];
    const input = { targetUrl: "https://x.example/", intent: "관리 화면", acs, acSource: "inferred_at_run", results: [res("R-1", "pass"), res("R-2", "pass")], sweep: null, signals: {}, loginDepth: "L3", loginMethod: "credentials" };
    assert.match(P.buildAgentReport(input, "ko").oneLine, /추정한 기준 2개는 확인해 보니 문제가 없었어요.*판정하지 않았어요.*'맞나요\?'에서 체크/);
    assert.match(P.buildAgentReport(input, "en").oneLine, /The 2 criteria we inferred from your app showed no problem/);
    // 통과가 없거나 실패가 섞이면 종전 문장.
    const none = { ...input, results: [res("R-1", "not_verified"), res("R-2", "not_verified")] };
    assert.match(P.buildAgentReport(none, "ko").oneLine, /체크하신 항목이 없어서/);
  });
  it("보기만 확인의 안내: 한 일을 그대로 말한다 — '시험 기록을 남겼을 수 있어요'가 아니다", async () => {
    assert.match(P.viewOnlyNote(true, "ko"), /아무것도 입력·제출하지 않았고.*바꾸는 요청은 막아/);
    assert.match(P.viewOnlyNote(false, "ko"), /아무것도 입력·제출하지 않았어요/);
    assert.doesNotMatch(P.viewOnlyNote(true, "ko") + P.viewOnlyNote(false, "en"), /남겼을 수|may have created/);
    const { readFileSync } = await import("node:fs");
    const run = readFileSync(new URL("../inspector-container/agent-run.mjs", import.meta.url), "utf8");
    assert.match(run, /else if \(o\.readOnly === true\) report\.notes\.push\(pure\.viewOnlyNote\(writeBlockOn, locale\)\);/);
  });
});
