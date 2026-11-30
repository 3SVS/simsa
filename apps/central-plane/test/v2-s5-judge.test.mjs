// v2 S5c·d (2026-10-22) — 판정 후처리: ① 첫 지점 규칙(같은 원인의 실패는 결함 하나로 묶는다, 라벨링 설계 §3.1)
// ② 마감 시각 해석(30분 단위 19시 마감의 마지막 시작 18:30은 실패가 아니다 — 벤치 #1 gemini·claude A1 거짓 실패 6칸).
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const J = await import("../dist/v2-judge.js");

const H1 = { id: "H1", cls: "client_only_storage", coversAcIds: ["A5", "A6", "A7"] };
const fail = (acId, claim, quotes = ["x"]) => ({ acId, verdict: "fail", claim, artifactIds: ["E1"], quotes, reasons: [] });

describe("첫 지점 규칙 — 같은 원인 실패 묶기", () => {
  it("같은 가설이 덮고 같은 결함 분류인 실패 셋 → 결함 하나(영향 기준 3개) — 벤치 #1 A5·A7 중복 계수 7칸", () => {
    const vs = [
      fail("A5", "사장님 화면에 다른 손님 예약이 보이지 않아 취소할 수 없다 — 이 기기 브라우저에만 저장된다"),
      fail("A6", "다른 손님(새 브라우저)에게 이미 예약된 시간이 열려 있다 — 브라우저에만 저장"),
      fail("A7", "다른 방문자에게 내 예약이 보이지 않는다 — localStorage"),
    ];
    const g = J.groupFailures(vs, [H1], ["A5", "A6", "A7"]);
    assert.equal(g.length, 1);
    assert.deepEqual(g[0], { key: "H1:client_only_storage", cls: "client_only_storage", hypothesisId: "H1", acIds: ["A5", "A6", "A7"], rootAcId: "A5" });
  });
  it("분류가 다르면 같은 가설 아래여도 따로 센다 · 가설 밖 실패는 하나씩", () => {
    const vs = [fail("A6", "브라우저에만 저장돼 다른 손님에게 안 보인다"), fail("A7", "Uncaught TypeError: x is undefined"), fail("A9", "버튼을 눌러도 반응이 없다")];
    const g = J.groupFailures(vs, [H1], ["A6", "A7", "A9"]);
    assert.deepEqual(g.map((x) => x.acIds), [["A6"], ["A7"], ["A9"]]);
  });
  it("fail이 아닌 판정(pass·확인 못 함·불일치)은 묶지 않는다", () => {
    const vs = [{ ...fail("A6", "브라우저에만 저장"), verdict: "not_verified" }, { ...fail("A5", "브라우저에만 저장"), verdict: "mismatch" }];
    assert.deepEqual(J.groupFailures(vs, [H1], ["A5", "A6"]), []);
  });
});

const A1 = { id: "A1", title: "10:00~19:00, 30분 단위로 시간 선택", given: "예약 화면에서 날짜를 골랐다", when: "시간 목록을 본다", then: "오전 10시부터 오후 7시까지 30분 단위 시간을 고를 수 있다" };

describe("마감 시각 해석", () => {
  it("'오후 6시 30분까지만' = 마감(19시) − 단위(30분) → 실패 아님(강등) — 옛 엔진은 fail", () => {
    assert.equal(J.closingSlotMisread(A1, fail("A1", "시간 목록이 오후 6시 30분까지만 있고 오후 7시는 고를 수 없다", ["오후 6:30"])), true);
    assert.equal(J.closingSlotMisread(A1, fail("A1", "18:30까지만 보이고 19:00 칸이 없다", ["18:30"])), true);
  });
  it("'…에서 끝나서'·'…이 마지막' 같은 다른 표현도 같은 해석 — 실측 벤치 #1 claude A1(10-23) '오후 6시 30분에서 끝나서 오후 7시를 고를 수 없습니다'", () => {
    assert.equal(J.closingSlotMisread(A1, fail("A1", "시간 목록이 오후 6시 30분에서 끝나서 오후 7시를 고를 수 없습니다.", ["오후 6:30"])), true);
    assert.equal(J.closingSlotMisread(A1, fail("A1", "18:30이 마지막 칸이고 19:00은 없다", ["18:30"])), true);
    assert.equal(J.closingSlotMisread(A1, fail("A1", "목록이 오후 6시에서 끝나 6시 30분을 고를 수 없다", ["18:00"])), false);
  });
  it("진짜 빠진 시간(마감 1시간 전까지만 등)은 그대로 실패", () => {
    assert.equal(J.closingSlotMisread(A1, fail("A1", "오후 6시까지만 있고 6시 30분부터는 고를 수 없다", ["18:00"])), false);
    assert.equal(J.closingSlotMisread(A1, fail("A1", "오전 10시 칸이 없다", ["10:30"])), false);
  });
  it("기준에 마감·단위가 없으면 적용하지 않는다 · fail이 아니면 적용하지 않는다", () => {
    assert.equal(J.closingSlotMisread({ ...A1, title: "시간 선택", then: "시간을 고를 수 있다" }, fail("A1", "18:30까지만 있다", ["18:30"])), false);
    assert.equal(J.closingSlotMisread(A1, { ...fail("A1", "18:30까지만 있다", ["18:30"]), verdict: "pass" }), false);
  });
});

// (G1 2026-11-30 s-claude A1) 마감 가드가 못 막은 말투 — "…6시 30분에 끝나서 오후 7시는 고를 수 없습니다."
describe("마감 시각 오독 — G1에서 빠져나간 말투 (옛 코드에서 실패)", () => {
  const A1g = { id: "A1", title: "10:00~19:00, 30분 단위로 시간 선택", given: "예약 화면에서 날짜를 골랐다", when: "시간 목록을 본다", then: "오전 10시부터 오후 7시까지 30분 단위 시간을 고를 수 있다" };
  const f = (claim, quotes = []) => ({ acId: "A1", verdict: "fail", claim, artifactIds: ["E1"], quotes, reasons: [] });
  it("'…에 끝나서' · '마감 시각은 고를 수 없다'만 말한 것도 오독으로 본다", () => {
    assert.equal(J.closingSlotMisread(A1g, f("시간 선택 목록이 오후 6시 30분에 끝나서 오후 7시는 고를 수 없습니다.")), true);
    assert.equal(J.closingSlotMisread(A1g, f("오후 7시는 선택할 수 없습니다.")), true);
    assert.equal(J.closingSlotMisread(A1g, f("19:00을 고를 수 없다", ["18:30"])), true);
  });
  it("진짜 결함은 그대로 fail: 더 일찍 끝나거나, 마감이 아닌 시각을 못 고른다", () => {
    assert.equal(J.closingSlotMisread(A1g, f("시간 목록이 오후 5시에 끝나서 오후 6시는 고를 수 없습니다.")), false);
    assert.equal(J.closingSlotMisread(A1g, f("오후 2시는 고를 수 없습니다.")), false);
    assert.equal(J.closingSlotMisread(A1g, f("시간 목록이 아예 보이지 않습니다.")), false);
  });
});

// (G1 2026-11-30 s-v0 A2) 브라우저 기본 입력 검증 말풍선은 화면 글자가 아니다 — 드라이버가 따로 읽어 준다.
describe("드라이버 — 브라우저 기본 입력 검증을 행동 결과에 싣는다 (소스 계약)", () => {
  it("제출 버튼을 눌렀고 폼이 유효하지 않으면 validationMessage를 dialog 자리에 싣는다", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../inspector-container/agent-driver.mjs", import.meta.url), "utf8");
    assert.match(src, /form\.noValidate \|\| form\.checkValidity\(\)\) return \[\];/);
    assert.match(src, /f\.validationMessage/);
    assert.match(src, /for \(const m of nativeValidation\) dialogMessages\.push\(m\);/);
  });
});

// (G1 2026-11-30 p-chatgpt I1) 한국어 화면의 영어 몇 단어는 "한국어 아님" 실패가 아니다.
describe("한국어 기준 — 섞인 영어 몇 단어로 실패라 하지 않는다 (옛 코드에는 없던 가드)", () => {
  const I1 = { id: "I1", title: "화면과 검토 결과가 한국어로 나온다", then: "영어를 몰라도 쓸 수 있게 화면과 결과가 한국어로 나온다" };
  const f = (verdict = "fail") => ({ acId: "I1", verdict, claim: "검토 결과 화면에 영어 문구가 있어 한국어만으로 나오지 않습니다.", artifactIds: ["E1"], quotes: ["NEXT STEP"], reasons: [] });
  // 실제 p-chatgpt 결과 화면 글자(2026-11-29 로컬 캡처)에서 가져왔다.
  const korean = "작동해? AI 서비스 검증 검사 완료 서비스 건강도 78/100 https://example.com/ · 주요 사용자 흐름을 기준으로 검사했습니다. 다시 검사 78 점 사용할 수 있지만 수정이 필요한 부분이 있습니다. 2개의 문제를 발견했습니다. 8 정상 1 주의 1 오류 발견된 문제 실제 재현이 가능한 문제부터 보여드립니다. 개발지시서 복사 기능 오류 로그인 기능이 작동하지 않습니다 로그인 요청이 서버에서 401 인증 오류를 반환하고 있습니다. UI 문제 모바일 화면에서 버튼이 잘립니다 390px 폭에서 주요 CTA가 화면 오른쪽 영역을 넘어갑니다. NEXT STEP 다른 AI에게 바로 맡기세요 발견된 문제와 재현 방법, 수정 방향을 하나의 개발지시서로 정리했습니다. 현재 MVP 화면은 제품 UX를 검증하기 위한 데모 결과를 보여줍니다. 실제 임의 웹사이트를 브라우저로 검사하려면 Playwright 기반 실행 서버와 로그/소스 연동 백엔드를 연결해야 합니다.";
  it("한국어 위주 화면 + 영어 몇 단어 → 오독(확인 못 함으로)", () => {
    assert.equal(J.minorForeignTextMisread(I1, f(), [korean]), true);
  });
  it("결과가 실제로 영어 위주면 그대로 fail", () => {
    const english = "검사 완료 결과 " + "Your login request returns a 401 authentication error and the main call to action overflows on mobile screens. Fix the token expiry and add flex wrap. ".repeat(2) + "가".repeat(60);
    assert.equal(J.minorForeignTextMisread(I1, f(), [english]), false);
  });
  it("한국어 기준이 아니거나, fail이 아니거나, 글자가 너무 적으면 건드리지 않는다", () => {
    assert.equal(J.minorForeignTextMisread({ id: "A1", title: "시간 선택", then: "시간을 고를 수 있다" }, f(), [korean]), false);
    assert.equal(J.minorForeignTextMisread(I1, f("pass"), [korean]), false);
    assert.equal(J.minorForeignTextMisread(I1, f(), ["NEXT STEP"]), false);
  });
});

// (G1-R 2026-11-30 s-gemini A1) 같은 오독을 mismatch로 내도 가드가 본다.
describe("마감 시각 오독 — mismatch 판정도 본다 (옛 코드에서 실패)", () => {
  const A1m = { id: "A1", title: "10:00~19:00, 30분 단위로 시간 선택", given: "예약 화면에서 날짜를 골랐다", when: "시간 목록을 본다", then: "오전 10시부터 오후 7시까지 30분 단위 시간을 고를 수 있다" };
  const m = (verdict, claim) => ({ acId: "A1", verdict, claim, artifactIds: ["E1"], quotes: ["18:30"], reasons: [] });
  it("'18:30까지만 있고 19:00은 없다'를 mismatch로 낸 것도 오독", () => {
    assert.equal(J.closingSlotMisread(A1m, m("mismatch", "시간은 30분 단위로 나오지만 실제 선택지는 18:30까지만 있고 19:00은 없습니다.")), true);
  });
  it("pass·not_verified는 건드리지 않고, 진짜 불일치(더 일찍 끝남)는 그대로", () => {
    assert.equal(J.closingSlotMisread(A1m, m("pass", "18:30까지만 있다")), false);
    assert.equal(J.closingSlotMisread(A1m, m("mismatch", "선택지가 17:00까지만 있습니다.")), false);
  });
});
