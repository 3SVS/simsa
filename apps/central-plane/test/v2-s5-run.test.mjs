// v2 S5 (2026-10-22) — 확인(V): 실행기가 판정 후보의 행동을 새 브라우저에서 **독립 재실행**해 같은 증거를 다시 얻는다(설계 §2.2-5, pass·fail·mismatch 모두).
// 판정(J): must의 의도 불일치(검증 통과)는 Needs Fix + intentMismatch. 소개 문구만 인용한 pass는 강등. 정찰 즉시 판정 때도 브라우저를 닫는다.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { runAgentV2Inspection } = await import("../inspector-container/agent-v2-run.mjs");
const { makeFakeDriver } = await import("./_agent-fakes.mjs");

const ORIGIN = "https://memo.example";
const AC = { id: "CORE-1", title: "메모 저장", given: "앱을 처음 연다", when: "메모를 쓰고 저장한다", then: "저장된 메모가 목록에 보인다", priority: "must", confirmed: true };
const RECON = { "/": { status: 200, body: "<!doctype html><html><body><h1>고객 메모</h1></body></html>" } };
function fakeFetch(files) {
  return async (url) => {
    const f = files[new URL(url).pathname];
    return new Response(f?.body ?? "not found", { status: f?.status ?? 404, headers: { "content-type": "text/html" } });
  };
}
const reply = (action) => JSON.stringify({ thought: "t", action });
/** 프롬프트 증거물 목록에서 조건에 맞는 마지막 id. */
const lastId = (prompt, re) => prompt.split("\n").filter((l) => re.test(l)).map((l) => /^(E\d+) ·/.exec(l)?.[1]).filter(Boolean).at(-1);

/** 저장을 눌러도 목록이 비어 있는 메모 앱(F3 포템킨 모양). flakyOnce면 첫 저장만 실패하고 그다음부터는 된다. */
function memoApp({ flakyOnce = false } = {}) {
  let saves = 0;
  const site = {
    "/": (s) => ({ status: 200, text: `고객 메모 저장 ${s.store.memo ? `목록: ${s.store.memo}` : "(아직 저장된 메모가 없습니다)"}`, buttons: ["저장"] }),
  };
  const onAct = (action, s) => {
    if (action.type === "click" && action.target.name === "저장") {
      saves += 1;
      if (flakyOnce && saves > 1) s.store.memo = "심사테스트";
    }
    return null;
  };
  return { site, onAct, saves: () => saves };
}
const script = [
  { type: "fill", target: { label: "메모" }, value: "심사테스트" },
  { type: "click", target: { role: "button", name: "저장" } },
];

describe("확인 — 실행기의 독립 재실행", () => {
  it("에이전트가 재현 없이 fail을 내도, 실행기가 새 브라우저에서 같은 행동을 다시 해 같은 글자를 얻으면 fail로 확정 — 옛 코드는 fail_not_reproduced 강등(F13)", async () => {
    const app = memoApp();
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "메모", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(app.site, { origin: ORIGIN, onAct: app.onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn <= script.length) return reply(script[turn - 1]);
        const after = lastId(user, /screen\(same\) · .*아직 저장된 메모가 없습니다/);
        return reply({ type: "judge", verdict: "fail", claim: "저장해도 목록이 비어 있다", artifactIds: [after], quotes: ["(아직 저장된 메모가 없습니다)"] });
      },
    });
    const v = out.verdicts[0];
    assert.equal(v.verdict, "fail", JSON.stringify(v));
    assert.equal(v.confirmed, true);
    assert.ok(v.reproArtifactIds.length > 0);
    const confirmScreens = out.artifacts.artifacts.filter((a) => a.kind === "screen" && a.meta?.session === "confirm");
    assert.ok(confirmScreens.length > 0, "재실행 화면이 증거물로 남는다");
    assert.equal(app.saves(), 2, "같은 저장을 새 브라우저에서 한 번 더 눌렀다");
    assert.equal(out.decision, "Needs Fix");
  });

  it("(S6a) 확정된 fail에 증거 기반 원인이 붙고 결함 묶음도 그 분류를 쓴다 — 실행 중 콘솔의 서버 주소 해석 실패 → missing_backend_config", async () => {
    const app = memoApp();
    const site = { "/": (s) => ({ ...app.site["/"](s), consoleErrors: s.clicks.length ? ["Failed to load resource: net::ERR_NAME_NOT_RESOLVED"] : [] }) };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "메모", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct: app.onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn <= script.length) return reply(script[turn - 1]);
        const after = lastId(user, /screen\(same\) · .*아직 저장된 메모가 없습니다/);
        return reply({ type: "judge", verdict: "fail", claim: "저장해도 목록이 비어 있다", artifactIds: [after], quotes: ["(아직 저장된 메모가 없습니다)"] });
      },
    });
    const v = out.verdicts[0];
    assert.equal(v.verdict, "fail", JSON.stringify(v));
    assert.equal(v.cause.cls, "missing_backend_config");
    assert.equal(v.cause.basis, "console");
    assert.deepEqual(out.defectGroups.map((g) => g.key), ["CORE-1:missing_backend_config"]);
  });

  it("재실행에서 같은 글자가 안 나오면(한 번만 난 실패) fail을 확정하지 않는다", async () => {
    const app = memoApp({ flakyOnce: true });
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "메모", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(app.site, { origin: ORIGIN, onAct: app.onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn <= script.length) return reply(script[turn - 1]);
        const after = lastId(user, /screen\(same\) · .*아직 저장된 메모가 없습니다/);
        return reply({ type: "judge", verdict: "fail", claim: "저장해도 목록이 비어 있다", artifactIds: [after], quotes: ["(아직 저장된 메모가 없습니다)"] });
      },
    });
    const v = out.verdicts[0];
    assert.equal(v.verdict, "not_verified");
    assert.equal(v.originalVerdict, "fail");
    assert.ok(v.reasons.includes("fail_not_reproduced"), v.reasons.join(","));
    assert.equal(out.decision, "Not Verified");
  });
});

describe("확인 — 실측 F10·F12(2026-10-23)에서 나온 경계", () => {
  it("재실행마다 바뀌는 숫자(걸린 시간 등)는 같은 관찰로 본다 — 옛 확인은 F12 진짜 점검기를 pass_not_reproduced로 내림", async () => {
    let n = 10;
    const site = { "/": (s) => ({ status: 200, text: `점검기 ${s.clicked ? `응답 상태: 200 (열림) · 걸린 시간: ${(n += 3)}ms` : "주소를 넣으세요"}`, buttons: ["점검하기"] }) };
    const onAct = (a, s) => {
      if (a.type === "click") s.clicked = true;
      return null;
    };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "점검", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "fill", target: { label: "주소" }, value: "https://a.example" });
        if (turn === 2) return reply({ type: "click", target: { role: "button", name: "점검하기" } });
        const d = lastId(user, /diff\(changed\)/);
        const s = lastId(user, /screen\(same\) · .*걸린 시간/);
        const quote = /걸린 시간: \d+ms/.exec(user)[0];
        return reply({ type: "judge", verdict: "pass", claim: "주소를 열어 응답을 알려 준다", artifactIds: [d, s], quotes: ["응답 상태: 200 (열림)", quote] });
      },
    });
    assert.equal(out.verdicts[0].verdict, "pass", JSON.stringify(out.verdicts[0]));
    assert.equal(out.verdicts[0].confirmed, true);
  });

  it("정찰 때 생긴 증거물(실행 전)의 인용은 재실행 대조에서 뺀다 — 옛 확인은 F10 고정 결과 mismatch를 못 확정", async () => {
    const site = { "/": (s) => ({ status: 200, text: `내 서비스 점검 ${s.clicked ? "점수 78점 — 검사 완료" : "주소를 넣으세요"}`, buttons: ["검사하기"] }) };
    const onAct = (a, s) => {
      if (a.type === "click") s.clicked = true;
      return null;
    };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "주소를 넣으면 실제로 열어 검토", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "click", target: { role: "button", name: "검사하기" } });
        const res = lastId(user, /screen\(same\) · .*점수 78점/);
        return reply({ type: "judge", verdict: "mismatch", claim: "주소를 열지 않고 늘 같은 점수", artifactIds: ["E1", res], quotes: [`GET ${ORIGIN}/ → 200`, "점수 78점"] });
      },
    });
    assert.equal(out.verdicts[0].verdict, "mismatch", JSON.stringify(out.verdicts[0]));
    assert.equal(out.decision, "Needs Fix");
  });

  it("인용이 전부 실행 전 증거물이면 재실행으로 확인할 것이 없다 — fail·mismatch는 확정하지 않는다", async () => {
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "i", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver({ "/": { status: 200, text: "고객 메모", buttons: ["저장"] } }, { origin: ORIGIN }),
      llm: async () => {
        turn += 1;
        if (turn === 1) return reply({ type: "click", target: { role: "button", name: "저장" } });
        return reply({ type: "judge", verdict: "mismatch", claim: "x", artifactIds: ["E1"], quotes: [`GET ${ORIGIN}/ → 200`] });
      },
    });
    assert.equal(out.verdicts[0].verdict, "not_verified");
    assert.ok(out.verdicts[0].reasons.includes("mismatch_not_reproduced"), out.verdicts[0].reasons.join(","));
  });
});

describe("판정", () => {
  it("must 의도 불일치(재실행 확인됨)는 Needs Fix + intentMismatch — 옛 코드는 Not Verified(F10·F11)", async () => {
    const site = { "/": (s) => ({ status: 200, text: `내 서비스 점검 ${s.clicked ? "점수 78점 — 검사 완료" : "주소를 넣으세요"}`, buttons: ["검사하기"] }) };
    const onAct = (a, s) => {
      if (a.type === "click") s.clicked = true;
      return null;
    };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "주소를 넣으면 실제로 열어 검토", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "fill", target: { label: "주소" }, value: "https://a.example" });
        if (turn === 2) return reply({ type: "click", target: { role: "button", name: "검사하기" } });
        const res = lastId(user, /screen\(same\) · .*점수 78점/);
        return reply({ type: "judge", verdict: "mismatch", claim: "주소를 열어 보지 않고 늘 같은 점수를 보여 준다", artifactIds: [res], quotes: ["점수 78점"] });
      },
    });
    assert.equal(out.verdicts[0].verdict, "mismatch", JSON.stringify(out.verdicts[0]));
    assert.equal(out.verdicts[0].confirmed, true);
    assert.equal(out.decision, "Needs Fix");
    assert.deepEqual(out.intentMismatch, ["CORE-1"]);
  });

  it("소개 문구만 인용한 pass는 강등(화면 이동은 상태 변화처럼 보여도)", async () => {
    const site = {
      "/": { status: 200, text: "동네 미용실 — 온라인으로 쉽게 예약하세요", buttons: ["예약하기"] },
      "/book": { status: 200, text: "동네 미용실 — 온라인으로 쉽게 예약하세요 날짜를 고르세요" },
    };
    const onAct = (a, s) => {
      if (a.type === "click") s.path = "/book";
      return null;
    };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "예약", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "click", target: { role: "button", name: "예약하기" } });
        const nav = lastId(user, /diff\(changed\)/);
        const book = lastId(user, /screen\(same\) · same \/book/);
        return reply({ type: "judge", verdict: "pass", claim: "온라인 예약이 된다", artifactIds: [nav, book], quotes: ["온라인으로 쉽게 예약하세요"] });
      },
    });
    assert.equal(out.verdicts[0].verdict, "not_verified");
    assert.ok(out.verdicts[0].reasons.includes("pass_quotes_only_initial_screen"), out.verdicts[0].reasons.join(","));
    assert.equal(out.decision, "Not Verified");
  });

  it("마감 시각 오독 fail은 확인 못 함으로 내리고, 실패는 결함 묶음(defectGroups)으로도 낸다", async () => {
    const A1 = { id: "A1", title: "10:00~19:00, 30분 단위로 시간 선택", given: "날짜를 골랐다", when: "시간 목록을 본다", then: "오전 10시부터 오후 7시까지 30분 단위 시간을 고를 수 있다", priority: "must", confirmed: true };
    const site = { "/": (s) => ({ status: 200, text: `시간 10:00 … 18:30 ${s.clicked ? "선택 완료" : ""}`, buttons: ["시간 보기"] }) };
    const onAct = (a, s) => {
      if (a.type === "click") s.clicked = true;
      return null;
    };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "예약", acs: [A1], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "click", target: { role: "button", name: "시간 보기" } });
        const s = lastId(user, /screen\(same\) · .*18:30/);
        return reply({ type: "judge", verdict: "fail", claim: "시간이 18:30까지만 있고 19:00은 고를 수 없다", artifactIds: [s], quotes: ["18:30"] });
      },
    });
    const v = out.verdicts[0];
    assert.equal(v.verdict, "not_verified", JSON.stringify(v));
    assert.ok(v.reasons.includes("closing_slot_interpretation"));
    assert.equal(out.decision, "Not Verified");
    assert.deepEqual(out.defectGroups, []);
  });

  it("첫 화면에서 바로 고장이어도 브라우저를 닫는다 — 옛 코드는 열린 채 돌아와 하네스가 끝나지 않았다(S4d 실측)", async () => {
    const driver = makeFakeDriver({}, { origin: ORIGIN });
    let closed = 0;
    driver.close = async () => {
      closed += 1;
    };
    const out = await runAgentV2Inspection({ targetUrl: `${ORIGIN}/`, intent: "i", acs: [AC], fetchImpl: fakeFetch({}), driver, llm: async () => "{}", testDataSeed: 1 });
    assert.equal(out.decision, "Needs Fix");
    assert.equal(closed, 1);
  });
});

// (G1 2026-11-30 p-chatgpt I3 · s-lovable A3~A5·A9) 재실행이 원래 실행보다 빨라 "검사 중…" 화면만 보고 "재현 안 됨"으로 강등했다.
describe("확인 — 재실행도 원래 실행이 기다린 만큼 기다린다 (옛 코드에서 실패)", () => {
  it("버튼을 누른 뒤 몇 초 '검사 중'을 보여 주는 앱: 원래 실행이 본 결과 글자를 재실행도 같은 단계에서 본다 → 판정 확정(강등 없음)", async () => {
    let clickedAt = 0;
    const site = {
      "/": () => ({ status: 200, text: clickedAt && Date.now() - clickedAt >= 2700 ? "점검 도구 검사 완료 — 건강도 78점" : clickedAt ? "점검 도구 검사하고 있습니다" : "점검 도구 주소를 넣고 시작하세요", buttons: ["점검 시작"] }),
    };
    const onAct = (action) => {
      if (action.type === "click" && action.target.name === "점검 시작") clickedAt = Date.now();
      return null;
    };
    const ac = { id: "CORE-1", title: "점검 결과", given: "앱 첫 화면", when: "점검을 시작한다", then: "점검 결과가 보인다", priority: "must", confirmed: true };
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "점검", acs: [ac], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(site, { origin: ORIGIN, onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn === 1) return reply({ type: "click", target: { role: "button", name: "점검 시작" } });
        if (turn === 2) {
          // 모델 응답에 걸리는 시간 — 그동안 앱이 검사를 끝낸다.
          await new Promise((r) => setTimeout(r, 3000));
          return reply({ type: "wait", ms: 100 });
        }
        const after = lastId(user, /screen.*검사 완료/);
        return reply({ type: "judge", verdict: "fail", claim: "무엇을 넣어도 같은 78점만 나온다", artifactIds: [after], quotes: ["검사 완료 — 건강도 78점"] });
      },
    });
    const v = out.verdicts[0];
    assert.equal(v.verdict, "fail", JSON.stringify(v));
    assert.equal(v.confirmed, true);
  });
});

// (G1-R 2026-11-30 p-bolt I3·I4) 대상 없는 click을 3번 연속 내자 기준이 통째로 "응답을 못 읽음"이 됐다.
describe("대상 없는 행동 — 고쳐 낼 기회를 더 준다 (옛 코드에서 실패)", () => {
  it("대상 없는 click 4번 뒤에 제대로 된 행동·판정이 오면 agent_error로 끝나지 않는다", async () => {
    const app = memoApp();
    let turn = 0;
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "메모", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(app.site, { origin: ORIGIN, onAct: app.onAct }),
      llm: async ({ user }) => {
        turn += 1;
        if (turn <= 4) return reply({ type: "click" });
        if (turn <= 4 + script.length) return reply(script[turn - 5]);
        const after = lastId(user, /screen\(same\) · .*아직 저장된 메모가 없습니다/);
        return reply({ type: "judge", verdict: "fail", claim: "저장해도 목록이 비어 있다", artifactIds: [after], quotes: ["(아직 저장된 메모가 없습니다)"] });
      },
    });
    const v = out.verdicts[0];
    assert.ok(!v.reasons.includes("agent_error"), JSON.stringify(v));
    assert.equal(v.verdict, "fail", JSON.stringify(v));
  });
  it("그래도 한도(5번)는 있다 — 계속 대상 없이 내면 agent_error", async () => {
    const app = memoApp();
    const out = await runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "메모", acs: [AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1,
      driver: makeFakeDriver(app.site, { origin: ORIGIN, onAct: app.onAct }),
      llm: async () => reply({ type: "click" }),
    });
    assert.deepEqual(out.verdicts[0].reasons, ["agent_error"]);
  });
});

// V-9 [PILOT 2026-12-01] (G1·G1-R s-lovable A3~A5·A9): 저장이 실제로 되는 앱에서는 같은 예약을 새 브라우저에서 다시 할 수 없다
// (첫 실행의 예약이 그 칸을 막는다). 종전엔 그래서 통과가 전부 pass_not_reproduced로 내려갔다.
describe("확인 V-9 — 남은 기록에 막힌 재실행은 통과의 독립 증거다 (옛 코드에서 실패)", () => {
  const BOOK_AC = { id: "A4", title: "예약 완료", given: "시간을 골랐다", when: "이름을 넣고 예약한다", then: "완료 화면에 시간과 이름이 보인다", priority: "must", confirmed: true };
  /** 서버에 저장되는 예약 앱(shared=true) 또는 서버 쓰기 없이 칸만 막히는 앱(shared=false). */
  function bookingApp({ shared }) {
    let booked = false; // 브라우저를 새로 열어도 남는 상태
    const site = {
      "/": (s) => ({ status: 200, text: s.store.done ? "예약 완료 10:00 심사테스트" : `시간 선택 ${booked ? "10:00 예약됨" : "10:00 가능"} 이름 예약하기`, buttons: ["10:00 가능", "예약하기"] }),
    };
    const onAct = (action, s) => {
      if (action.type === "click" && /^10:00/.test(action.target.name)) {
        if (booked) return { ok: false, note: "element is not enabled" };
        s.store.sel = "10:00"; // 브라우저마다 따로(새 브라우저에서는 비어 있다)
      }
      if (action.type === "click" && action.target.name === "예약하기" && s.store.sel) {
        booked = true;
        s.store.done = true;
        if (shared) (s.serverWrites ??= []).push("POST /api/bookings");
      }
      return null;
    };
    const base = makeFakeDriver(site, { origin: ORIGIN, onAct });
    const driver = Object.assign(base, {
      async writeResults() { return (base.state.serverWrites ?? []).map((line) => ({ line, status: 201 })); },
      async controlState(target) { return /^10:00/.test(target?.name ?? "") ? { found: true, disabled: booked, text: booked ? "10:00 예약됨" : "10:00 가능" } : { found: false }; },
    });
    return { driver };
  }
  const steps = [
    { type: "click", target: { role: "button", name: "10:00 가능" } },
    { type: "fill", target: { label: "이름" }, value: "심사테스트" },
    { type: "click", target: { role: "button", name: "예약하기" } },
  ];
  const run = async (driver) => {
    let turn = 0;
    return runAgentV2Inspection({
      targetUrl: `${ORIGIN}/`, intent: "미용실 예약", acs: [BOOK_AC], fetchImpl: fakeFetch(RECON), testDataSeed: 1, driver,
      llm: async ({ user }) => {
        turn += 1;
        if (turn <= steps.length) return reply(steps[turn - 1]);
        const after = lastId(user, /screen\(same\) · .*예약 완료 10:00/);
        const moved = lastId(user, /diff\(changed\)/);
        return reply({ type: "judge", verdict: "pass", claim: "완료 화면에 시간과 이름이 보인다", artifactIds: [after, moved].filter(Boolean), quotes: ["예약 완료 10:00 심사테스트"] });
      },
    });
  };
  it("서버에 저장되는 앱: 재실행이 '10:00 예약됨'(비활성)에 막힘 → pass 확정(confirmedBy: persisted_effect), 남은 기록이 증거물로", async () => {
    const out = await run(bookingApp({ shared: true }).driver);
    const v = out.verdicts[0];
    assert.equal(v.verdict, "pass", JSON.stringify(v));
    assert.equal(v.confirmed, true);
    assert.equal(v.confirmedBy, "persisted_effect");
    const art = out.artifacts.artifacts.find((a) => a.id === v.persistedArtifactId);
    assert.match(art.raw, /10:00 예약됨/);
  });
  it("서버 쓰기 증거가 없으면(칸이 다른 이유로 막힘) 증거로 치지 않는다 — 종전대로 강등", async () => {
    const out = await run(bookingApp({ shared: false }).driver);
    const v = out.verdicts[0];
    assert.notEqual(v.confirmedBy, "persisted_effect");
    assert.equal(v.verdict, "not_verified", JSON.stringify(v));
  });
});
