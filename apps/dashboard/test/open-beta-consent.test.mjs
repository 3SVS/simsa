/**
 * 오픈 베타 S2-min · S5-min (2026-10-05) — 화면 문장이 서버 문장과 같고, 동의는 기본 꺼짐이며, 일반 사용자에게 보인다.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(here, "..", ...p), "utf8");

describe("시험 데이터 동의", () => {
  it("문장이 서버(WRITE_CONSENT_COPY)와 글자 그대로 같다", () => {
    const ui = read("src", "components", "WriteConsentCheckbox.tsx");
    const server = read("..", "central-plane", "src", "routes", "workspace-visual-check-runs.ts");
    for (const s of ["이 앱은 제 것이고, 확인을 위해 시험 데이터(이름 '심사테스트')를 만들어도 괜찮아요 — 확인이 끝나면 그 기록을 취소해 지우려 해요", "This app is mine, and it's OK to create test data (name '심사테스트') to check it — we'll try to cancel and remove it when the check is done"]) {
      assert.ok(ui.includes(s), `UI: ${s}`);
      assert.ok(server.includes(s), `server: ${s}`);
    }
  });
  it("기본 꺼짐, 스태프가 아닐 때 보이고, 켰을 때만 writeConsent를 보낸다", () => {
    const page = read("src", "app", "projects", "[id]", "visual-checks", "page.tsx");
    assert.match(page, /useState\(false\);\n  const \[engineNotice/);
    assert.match(page, /\{!isStaff && <WriteConsentCheckbox/);
    assert.match(page, /!isStaff && writeConsent \? \{ writeConsent: true as const \}/);
    assert.match(page, /setEngineNotice\(res\.engineFallbackNote/);
  });
});

describe("실패 패턴 익명 수집 안내", () => {
  it("운영 정보 기록 선택 아래에 KO/EN 문장", () => {
    const dict = read("src", "i18n", "dictionary.mjs");
    assert.match(dict, /실패 패턴을 익명으로 모아 다른 사용자에게 도움이 되도록 써도 괜찮아요/);
    assert.match(dict, /collect non-identifying failure patterns/);
    assert.match(read("src", "components", "PrivacySettingsSection.tsx"), /p\.opsFailurePatterns/);
  });
});

describe("첫 자동 검사에도 동의 · 읽기 전용 결과에서 한 번 누르기", () => {
  it("주소 입력(새 프로젝트 · 주소 상자) 둘 다 체크박스(기본 꺼짐)를 두고 첫 런에 넘긴다", () => {
    const np = read("src", "app", "projects", "new", "page.tsx");
    assert.match(np, /const \[writeConsent, setWriteConsent\] = useState\(false\);/);
    // 2026-12-07: 로그인 질문의 답(loginIntakeBody)이 뒤에 붙는다 — 동의는 여전히 체크했을 때만 간다.
    assert.ok(np.includes("runVisualCheck(id, { userKey, locale, ...(writeConsent ? { writeConsent: true as const } : {}), ...loginIntakeBody(loginIntake) })"));
    assert.ok(np.includes("<WriteConsentCheckbox checked={writeConsent}"));
    const box = read("src", "components", "AppAddressStart.tsx");
    assert.match(box, /const \[writeConsent, setWriteConsent\] = useState\(false\);/);
    assert.ok(box.includes("runVisualCheck(projectId, { userKey, locale, sourceId, ...(writeConsent ? { writeConsent: true as const } : {}), ...loginIntakeBody(loginIntake) })"));
  });
  it("읽기 전용 결과를 알아보고, 같은 기준으로 동의해서 다시", async () => {
    const { reportNeedsWriteConsent, RECHECK_WITH_CONSENT } = await import("../src/lib/write-consent.mjs");
    assert.equal(reportNeedsWriteConsent({ engine: "agent", acTable: [{ status: "not_verified", reasonCode: "write_not_allowed" }] }), true);
    assert.equal(reportNeedsWriteConsent({ engine: "agent", acTable: [{ status: "fail" }] }), false);
    assert.equal(reportNeedsWriteConsent({ engine: "classic" }), false);
    assert.equal(RECHECK_WITH_CONSENT.ko.button, "시험 데이터 허용하고 다시 확인");
    const detail = read("src", "app", "projects", "[id]", "visual-checks", "[runId]", "page.tsx");
    assert.ok(detail.includes("recheck.run({ writeConsent: true })"));
    assert.ok(detail.includes("...buildRecheckBody(check, userKey, locale"));
  });
});

describe("2026-10-19 given 셋업 미동의도 같은 버튼으로 푼다", () => {
  it("(12-04) 기본 검사가 동의 없이 돌아 입력을 건너뛴 결과(read_only_run)도 다시 확인 버튼을 보여 준다", async () => {
    const { reportNeedsWriteConsent } = await import("../src/lib/write-consent.mjs");
    assert.equal(reportNeedsWriteConsent({ engine: "classic", findings: [{ code: "read_only_run" }] }), true);
    assert.equal(reportNeedsWriteConsent({ findings: [{ code: "canned_result" }] }), false);
    assert.equal(reportNeedsWriteConsent({ findings: [null] }), false);
  });
  it("(12-04) 프로젝트에 남긴 동의: 저장 조각과 읽기", async () => {
    const { hasStoredWriteConsent, writeConsentPatch } = await import("../src/lib/write-consent.mjs");
    const on = writeConsentPatch(true, "2026-12-04T00:00:00.000Z");
    assert.deepEqual(on, { writeConsent: { given: true, at: "2026-12-04T00:00:00.000Z" } });
    assert.equal(hasStoredWriteConsent(on), true);
    const off = JSON.parse(JSON.stringify({ ...on, ...writeConsentPatch(false, "x") }));
    assert.equal(hasStoredWriteConsent(off), false, "체크를 풀고 돌리면 지워진다");
    assert.equal(hasStoredWriteConsent(null), false);
    assert.equal(hasStoredWriteConsent({ writeConsent: { given: "yes" } }), false);
  });
  it("(12-04) 다시 확인 경로가 동의를 싣는다 — 기준 확정 카드 · 결과 화면의 다시 확인", async () => {
    const { readFileSync } = await import("node:fs");
    const card = readFileSync(new URL("../src/components/IntentConfirmCard.tsx", import.meta.url), "utf8");
    assert.match(card, /<WriteConsentCheckbox checked=\{writeConsent\}/);
    assert.ok(card.includes("intentRecheckBody(oneLine, getUserKey(), locale, { writeConsent })"));
    const { intentRecheckBody } = await import("../src/lib/visual-check-recheck.mjs");
    assert.deepEqual(intentRecheckBody("앱", "uk", "ko", { writeConsent: true }), { userKey: "uk", locale: "ko", intent: "앱", writeConsent: true });
    assert.deepEqual(intentRecheckBody("앱", "uk", "ko", { writeConsent: false }), { userKey: "uk", locale: "ko", intent: "앱" });
    const run = readFileSync(new URL("../src/app/projects/[id]/visual-checks/[runId]/page.tsx", import.meta.url), "utf8");
    assert.match(run, /extra\.writeConsent \|\| hasStoredWriteConsent\(ext\)/);
  });
  it("reportNeedsWriteConsent: setup_not_consented → true", async () => {
    const { reportNeedsWriteConsent } = await import("../src/lib/write-consent.mjs");
    assert.equal(reportNeedsWriteConsent({ engine: "agent", acTable: [{ id: "A3", status: "not_verified", reasonCode: "setup_not_consented" }] }), true);
    assert.equal(reportNeedsWriteConsent({ engine: "agent", acTable: [{ id: "A3", status: "not_verified", reasonCode: "precondition_not_met" }] }), false);
  });
});

describe("2026-12-07 배포 교체로 끊긴 검수 — 안내로 보여 준다", () => {
  it("서버가 남긴 머리말로 알아본다", async () => {
    const { isInterruptedCheck } = await import("../src/lib/visual-check-view.mjs");
    assert.equal(isInterruptedCheck({ error: "[interrupted] inspector container was killed by SIGTERM mid-run (deploy rollout or sleepAfter)" }), true);
    assert.equal(isInterruptedCheck({ error: "inspection failed" }), false);
    assert.equal(isInterruptedCheck({}), false);
    assert.equal(isInterruptedCheck(null), false);
  });
  it("화면: 끊긴 검수는 오류가 아니라 안내(횟수를 빼지 않았다고 말한다) · KO/EN 문구가 있다", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/projects/[id]/visual-checks/[runId]/page.tsx", import.meta.url), "utf8");
    assert.match(page, /isInterruptedCheck\(check\.report\) \? \(\s*<div className="callout callout-info" data-testid="check-interrupted">/);
    const { dictionary } = await import("../src/i18n/dictionary.mjs").then((m) => ({ dictionary: m.dictionary ?? m.default ?? m }));
    const src = readFileSync(new URL("../src/i18n/dictionary.mjs", import.meta.url), "utf8");
    assert.match(src, /interruptedBody: "검사 서버를 업데이트하는 중이라[^"]*오늘 횟수에서는 빼지 않았어요/);
    assert.match(src, /interruptedBody: "Our inspection server was being updated[^"]*did not count against today's checks/);
    assert.ok(dictionary);
  });
});

describe("2026-12-07 다시 확인을 누른 뒤의 기다림 — 무엇을 하는지 보여 준다", () => {
  it("기준 정리 중 표시 · 누른 뒤에는 몇 초째인지 · 상한을 넘기면 더 기다리지 않는다", async () => {
    const { readFileSync } = await import("node:fs");
    const card = readFileSync(new URL("../src/components/IntentConfirmCard.tsx", import.meta.url), "utf8");
    assert.match(card, /const RULER_WAIT_MAX_MS = 150_000;/);
    assert.match(card, /await Promise\.race\(\[rulerRef\.current, new Promise\(\(resolve\) => setTimeout\(resolve, RULER_WAIT_MAX_MS\)\)\]\);/);
    assert.match(card, /data-testid="ruler-waiting" role="status"/);
    assert.match(card, /c\.rulerWaiting\.replace\("\{seconds\}", String\(waitSeconds\)\)/);
    const dict = readFileSync(new URL("../src/i18n/dictionary.mjs", import.meta.url), "utf8");
    assert.match(dict, /rulerWaiting: "확정하신 기준을 검수용으로 정리하고 있어요[^"]*자동으로 시작돼요\. \(\{seconds\}초째\)"/);
    assert.match(dict, /rulerWaiting: "Getting your criteria ready[^"]*\(\{seconds\}s so far\)"/);
  });
});

describe("2026-12-07 시작할 때 묻는다 — 로그인해야 쓰는 앱인가", () => {
  const opts = (o = {}) => ({ loginMode: "none", username: "", password: "", loginUrl: "", consent: false, ...o });
  it("로그인이 없거나 '지금은 공개 화면만'이면 요청에 아무것도 싣지 않는다(종전 검수 그대로)", async () => {
    const { loginIntakeBody, loginIntakeReady, DEFAULT_LOGIN_INTAKE } = await import("../src/lib/login-intake.mjs");
    assert.deepEqual(loginIntakeBody(DEFAULT_LOGIN_INTAKE), {});
    assert.deepEqual(loginIntakeBody({ hasLogin: "admin", opts: opts() }), {});
    assert.equal(loginIntakeReady(DEFAULT_LOGIN_INTAKE), true);
    assert.equal(loginIntakeReady({ hasLogin: "admin", opts: opts() }), true, "공개 화면만 고른 것은 시작할 수 있다");
  });
  it("시험 계정: 동의와 값이 있어야 실리고, 없으면 시작 버튼이 꺼진다", async () => {
    const { loginIntakeBody, loginIntakeReady } = await import("../src/lib/login-intake.mjs");
    const noConsent = { hasLogin: "admin", opts: opts({ loginMode: "credentials", username: "tester@example.com", password: "pw-1234" }) };
    assert.deepEqual(loginIntakeBody(noConsent), {});
    assert.equal(loginIntakeReady(noConsent), false);
    const ok = { hasLogin: "admin", opts: opts({ loginMode: "credentials", username: "tester@example.com", password: "pw-1234", consent: true }) };
    assert.deepEqual(loginIntakeBody(ok), { engine: "agent", loginMode: "credentials", testCredentials: { username: "tester@example.com", password: "pw-1234", consent: true } });
    assert.equal(loginIntakeReady(ok), true);
    // 답을 "아니요"로 바꾸면 적어 둔 계정이 있어도 싣지 않는다.
    assert.deepEqual(loginIntakeBody({ ...ok, hasLogin: "no" }), {});
  });
  it("저장하는 것은 답뿐이다 — 계정 값은 절대 저장하지 않는다", async () => {
    const { loginIntakeToStore, loginIntakeFromStore } = await import("../src/lib/login-intake.mjs");
    const stored = loginIntakeToStore({ hasLogin: "admin", opts: opts({ loginMode: "credentials", username: "tester@example.com", password: "pw-1234", consent: true }) });
    assert.deepEqual(stored, { hasLogin: "admin" });
    const back = loginIntakeFromStore(stored);
    assert.deepEqual(back, { hasLogin: "admin", opts: opts() });
    assert.equal(loginIntakeFromStore(undefined).hasLogin, "no");
    assert.equal(loginIntakeFromStore({ hasLogin: "weird" }).hasLogin, "no");
  });
  it("세 시작 화면 모두 질문을 보여 주고 요청에 싣는다 · 준비되지 않으면 시작 버튼이 꺼진다", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["../src/app/projects/new/page.tsx", "../src/components/AppAddressStart.tsx", "../src/app/projects/[id]/visual-checks/page.tsx"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      assert.match(src, /<LoginIntake value=\{loginIntake\} onChange=\{setLoginIntake\}/, f);
      assert.match(src, /loginIntakeBody\(loginIntake\)/, f);
      assert.match(src, /!loginIntakeReady\(loginIntake\)/, f);
      assert.match(src, /loginProfile: loginIntakeToStore\(loginIntake\)/, f);
    }
    const intake = readFileSync(new URL("../src/components/LoginIntake.tsx", import.meta.url), "utf8");
    assert.match(intake, /이 앱은 로그인해야 쓸 수 있나요\?/);
    assert.match(intake, /관리자·직원만 로그인해요/);
  });
});
