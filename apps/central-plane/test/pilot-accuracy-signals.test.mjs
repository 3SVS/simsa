/**
 * 2026-10-04 파일럿 사전 실측 — Simsa가 실제 앱 4개(+Gemini·Claude)에서 틀린 원인별 회귀 테스트.
 * 근거: docs/pilot-2026-10/simsa-accuracy-run-2026-10-04.md · 정답지 docs/pilot-2026-10/pilot-classes-answer-key.md
 *
 *   H1 404 미인식(v0 Vercel·Gemini Netlify) → "주소가 열리지 않아요", 안내 페이지를 누르지 않는다
 *   H2 입력 무관 고정 결과(ChatGPT 앱) → 껍데기
 *   H4 결과 언어 불일치(Lovable 중국어) → 사람 확인
 *   H5 같은 글자의 제목을 버튼 대신 누름 + API 키 요구(Claude 앱) → 진짜 버튼 · needs_user_credential
 *
 * 모든 단언은 고치기 전 코드에서 실패한다(4xx는 전부 Not Verified였고, 신호 함수·필드가 없었다).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const R = await import("../dist/nondev-report.js");
const { planVisualFlow, URL_SAMPLE_VALUE } = await import("../dist/visual-flow-plan.js");
const { clickControlByText } = await import("../inspector-container/click-target.mjs");

const base = {
  loadStatus: 200, networkFailures: [], interacted: true, routeAfterClick: null,
  primaryActionFound: true, visibleChangeAfterAction: true, consoleErrorCount: 0, persistedAfterReload: null,
};

describe("H1 — 앱이 없는 주소", () => {
  it("404·410은 Needs Fix(안 돼요), 401·403·407만 로그인 벽으로 보류", () => {
    for (const s of [404, 410, 400]) assert.equal(R.decideFromEvidence({ ...base, interacted: false, loadStatus: s }, []), "Needs Fix", String(s));
    for (const s of [401, 403, 407]) assert.equal(R.decideFromEvidence({ ...base, interacted: false, loadStatus: s }, []), "Not Verified", String(s));
    assert.equal(R.decisionToWorks("Needs Fix"), false);
  });

  it("200이어도 호스트의 '배포 없음' 페이지면 Needs Fix", () => {
    assert.equal(R.decideFromEvidence({ ...base, interacted: false, pageNotFound: true }, []), "Needs Fix");
  });

  it("v0(Vercel)·Gemini(Netlify)의 실제 안내 문구를 알아본다 — 긴 진짜 앱 화면은 아니다", () => {
    const vercel = "This page doesn’t exist It may have been moved, removed, or never existed. 404 DEPLOYMENT_NOT_FOUND icn1::h42tp-1791124002202-00b18619ea37 VIEW DOCUMENTATION COPY DEBUG PROMPT";
    const netlify = "Page not found Looks like you've followed a broken link or entered a URL that doesn't exist on this site. ← Back to our site If this is your site, and you weren't expecting a 404 for this path, please visit Netlify's \"page not found\" support guide for troubleshooting tips.";
    assert.equal(R.looksLikeHostNotFoundPage(vercel), true);
    assert.equal(R.looksLikeHostNotFoundPage(netlify), true);
    const realApp = "주소 점검기 · 배포 상태와 응답 코드를 한눈에 ".repeat(60) + " 도움말: DEPLOYMENT_NOT_FOUND 오류가 나면 다시 배포하세요";
    assert.ok(realApp.length > 1200);
    assert.equal(R.looksLikeHostNotFoundPage(realApp), false, "긴 페이지(진짜 앱)가 문구를 언급하는 것은 아니다");
    assert.equal(R.looksLikeHostNotFoundPage("오늘 할 일 ✅ 추가"), false);
  });

  it("리포트: page_not_found 하나로 말한다 — '무엇을 눌러야 할지 못 찾음'·콘솔 오류로 흐리지 않는다", () => {
    const rep = R.buildNonDevReport({
      targetUrl: "https://verifiy-sigma.vercel.app", intentAnchor: "", loadStatus: 404, primaryActionFound: false,
      interacted: false, routeAfterClick: null, routeChanged: false,
      consoleErrors: ["Failed to load resource: the server responded with a status of 404 ()"], networkFailures: [],
      decision: R.decideFromEvidence({ ...base, interacted: false, primaryActionFound: false, loadStatus: 404 }, []), steps: [],
    }, "ko");
    const codes = rep.findings.map((f) => f.code);
    assert.deepEqual(codes, ["page_not_found"]);
    assert.match(rep.findings[0].what, /주소가 열리지 않아요\(HTTP 404\)/);
    assert.equal(rep.works, false);
  });
});

describe("Gemini 원인 — 정적 호스트 맨 위 404 = 첫 화면 파일 없음 (2026-10-05)", () => {
  const netlify = "Page not found Looks like you've followed a broken link or entered a URL that doesn't exist on this site. ← Back to our site If this is your site, and you weren't expecting a 404 for this path, please visit Netlify's \"page not found\" support guide for troubleshooting tips.";
  it("Netlify 맨 위(/)·폴더(/static-site/)·/index.html 404 → 첫 화면 파일 없음", () => {
    assert.equal(R.looksLikeMissingIndexFile("https://stellar-mandazi-2a81dc.netlify.app/", 404, netlify), true);
    assert.equal(R.looksLikeMissingIndexFile("https://x.workers.dev/static-site/", 404, netlify), true);
    assert.equal(R.looksLikeMissingIndexFile("https://x.netlify.app/index.html", 404, netlify), true);
    assert.equal(R.looksLikeMissingIndexFile("https://x.github.io/", 404, "404 File not found The site configured at this address does not contain the requested file."), true);
  });
  it("하위 페이지 404·배포 자체 없음(DEPLOYMENT_NOT_FOUND)·200은 아니다", () => {
    assert.equal(R.looksLikeMissingIndexFile("https://x.netlify.app/about", 404, netlify), false);
    assert.equal(R.looksLikeMissingIndexFile("https://verifiy-sigma.vercel.app", 404, "404: NOT_FOUND Code: DEPLOYMENT_NOT_FOUND"), false);
    assert.equal(R.looksLikeMissingIndexFile("https://x.netlify.app/", 200, netlify), false);
  });
  it("리포트: page_not_found 옆에 missing_index_file — 단정하지 않고 '가장 흔한 원인'", () => {
    const rep = R.buildNonDevReport({
      targetUrl: "https://stellar-mandazi-2a81dc.netlify.app/", intentAnchor: "", loadStatus: 404, primaryActionFound: false,
      interacted: false, routeAfterClick: null, routeChanged: false, consoleErrors: [], networkFailures: [],
      decision: "Needs Fix", steps: [], missingIndexFile: true,
    }, "ko");
    assert.deepEqual(rep.findings.map((f) => f.code), ["page_not_found", "missing_index_file"]);
    const mi = rep.findings[1];
    assert.match(mi.what, /첫 화면 파일/);
    assert.match(mi.why, /index\.html/);
    assert.match(mi.why, /가장 흔한 원인/);
    assert.match(mi.how, /index\.html로 바꿔/);
    assert.ok(R.FINDING_CODES.includes("missing_index_file"));
  });
  it("러너가 맨 위 404에서 원인 신호를 리포트로 넘긴다(소스 계약)", () => {
    const runner = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
    assert.match(runner, /looksLikeMissingIndexFile\(targetUrl, evidence\.loadStatus, firstBody\)/);
    assert.match(runner, /missingIndexFile \? \{ missingIndexFile: true \}/);
  });
});

describe("H2 — 입력 무관 고정 결과(껍데기)", () => {
  const before = "✓ 작동해? AI 서비스 검증 AI로 만든 서비스, 진짜 작동하나요? 서비스 주소 서비스 설명 (선택) 내 서비스 검사하기 →";
  const canned = (u) => `${before} ✓ 검사 완료 · 서비스 건강도 78/100 ${u} · 주요 사용자 흐름을 기준으로 검사했습니다. 사용할 수 있지만 수정이 필요한 부분이 있습니다. 2개의 문제를 발견했습니다. × 기능 오류 로그인 기능이 작동하지 않습니다 △ UI 문제 모바일 화면에서 버튼이 잘립니다`;

  it("ChatGPT 앱 모양: 두 입력에 같은 결과 + 요청 0 → 껍데기", () => {
    const a1 = R.addedTokens(before, canned("https://example.com/"), "https://example.com/");
    const a2 = R.addedTokens(before, canned("https://example.org/"), "https://example.org/");
    assert.ok(a1.size >= R.CANNED_MIN_TOKENS);
    assert.equal(R.isCannedResult({ added1: a1, added2: a2, requests1: 0, requests2: 0 }), true);
    assert.equal(R.decideFromEvidence({ ...base, cannedResult: true }, [{ ok: true }]), "Needs Fix");
  });

  it("처리 요청이 하나라도 있으면 판단하지 않는다(Bolt·F11은 이 이유로 못 잡는다 — 알려진 한계)", () => {
    const a1 = R.addedTokens(before, canned("https://example.com/"), "https://example.com/");
    assert.equal(R.isCannedResult({ added1: a1, added2: a1, requests1: 1, requests2: 1 }), false);
  });

  it("진짜 점검기(F12): 결과가 입력마다 다르면 껍데기가 아니다", () => {
    const b = "🔎 주소 점검기 앱 주소를 넣으면 실제로 열어 보고 응답 상태를 알려드려요. 앱 주소 점검하기";
    const r1 = `${b} 점검 결과 주소: example.com/ 응답 상태: 200 (열림) 응답 크기: 1256바이트 · 걸린 시간: 312ms`;
    const r2 = `${b} 점검 결과 주소: example.org/ 응답 상태: 200 (열림) 응답 크기: 1102바이트 · 걸린 시간: 845ms`;
    const a1 = R.addedTokens(b, r1, "https://example.com/");
    const a2 = R.addedTokens(b, r2, "https://example.org/");
    assert.equal(R.isCannedResult({ added1: a1, added2: a2, requests1: 0, requests2: 0 }), false);
  });

  it("할 일 앱처럼 한두 단어만 붙는 흐름은 껍데기로 보지 않는다", () => {
    const b = "✅ 오늘 할 일 할 일을 적고 추가 버튼을 누르세요 추가";
    const a1 = R.addedTokens(b, `${b} 📝 서울 삭제`, "서울");
    const a2 = R.addedTokens(b, `${b} 📝 부산 삭제`, "부산");
    assert.equal(R.isCannedResult({ added1: a1, added2: a2, requests1: 0, requests2: 0 }), false);
  });

  it("두 번째 값은 같은 종류로 다르게 — 주소·숫자·글", () => {
    assert.equal(R.variantTypedValue("https://example.com/"), "https://example.org/");
    assert.equal(R.variantTypedValue("5"), "12");
    assert.equal(R.variantTypedValue("서울"), "부산");
  });

  it("문구는 의도에 맞춘다(H3): 의도가 '검토'를 말하면 '실제로 검토하지 않고'", () => {
    assert.equal(R.intentMentionsReview("만든 서비스가 실제로 작동하는지 검토와 정확한 진단"), true);
    const f = R.classifyFindings({ targetUrl: "x", intentAnchor: "", loadStatus: 200, primaryActionFound: true, interacted: true,
      routeAfterClick: null, routeChanged: false, consoleErrors: [], networkFailures: [], decision: "Needs Fix",
      cannedResult: { intentMentionsReview: true } }, "ko");
    assert.equal(f[0].code, "canned_result");
    assert.match(f[0].what, /실제로 검토하지 않고/);
  });
});

describe("H4 — 결과 언어", () => {
  const koUi = "진단사 AI 앱 건강검진 링크 한 줄만 던지면, 문제가 어디에 있는지 알려주고 고칠 코드까지 드려요. 사이트 주소 코드 업로드 진단 시작";
  it("Lovable 실제 출력(중국어)을 잡는다", () => {
    const zh = "客户メモ帳 页面能够打开，但客户备忘录的核心保存功能尚不具备可用条件。代码使用疑似占位的 Supabase 地址和密钥，而且即使保存成功也不会更新列表";
    const m = R.detectOutputLanguageMismatch(koUi, zh);
    assert.equal(m?.found, "중국어");
    assert.equal(R.decideFromEvidence({ ...base, outputLanguageMismatch: true }, [{ ok: true }]), "User Acceptance Required");
  });
  it("한국어 결과에 한자 몇 개·영어 화면은 아니다", () => {
    assert.equal(R.detectOutputLanguageMismatch(koUi, "점검 결과: 저장 기능(保存)이 정상이에요. 목록도 잘 보여요. 다음 단계로 가세요."), null);
    assert.equal(R.detectOutputLanguageMismatch("Todo app add items", "页面能够打开但是核心保存功能尚不具备可用条件代码使用疑似占位的地址"), null);
  });
});

describe("H5 — 같은 글자 제목 + API 키 요구(Claude 앱)", () => {
  it("API 키를 넣으라는 안내를 잡고, 설명 문구만으로는 잡지 않는다", () => {
    const g = R.detectCredentialGate("먼저 '연결 설정'에 Claude API 키를 넣어 주세요. 키 없이 화면만 보시려면 위의 '예시 결과 보기'를 눌러 주세요.");
    assert.ok(g);
    assert.match(g.sample, /API 키/);
    assert.equal(R.detectCredentialGate("파일을 브라우저에서 직접 열면 본인의 Claude API 키로 점검합니다. 키는 안에서만 쓰이고 저장되지 않으며, 새로고침하면 지워집니다."), null);
    assert.equal(R.decideFromEvidence({ ...base, needsUserCredential: true }, [{ ok: true }]), "User Acceptance Required");
  });

  it("리포트에 needs_user_credential — 비개발자 막힘을 말한다", () => {
    const f = R.classifyFindings({ targetUrl: "x", intentAnchor: "", loadStatus: 200, primaryActionFound: true, interacted: true,
      routeAfterClick: null, routeChanged: false, consoleErrors: [], networkFailures: [], decision: "User Acceptance Required",
      needsUserCredential: { sample: "Claude API 키를 넣어 주세요" } }, "ko");
    assert.equal(f[0].code, "needs_user_credential");
    assert.match(f[0].what, /직접 API 키를 넣어야/);
    for (const c of ["page_not_found", "canned_result", "output_language_mismatch", "needs_user_credential"]) assert.ok(R.FINDING_CODES.includes(c), c);
  });

  it("글자가 같은 제목과 버튼이 있으면 버튼을 누른다", async () => {
    const clicked = [];
    const loc = (name, visible) => ({
      count: async () => (visible === null ? 0 : 1),
      nth: () => ({ isVisible: async () => !!visible, click: async () => { clicked.push(name); } }),
      first() { return this.nth(0); },
    });
    const page = {
      getByRole: (role) => (role === "button" ? loc("button", true) : loc("link", null)),
      getByText: () => loc("heading", true),
    };
    assert.equal(await clickControlByText(page, "점검 시작"), "button");
    assert.deepEqual(clicked, ["button"]);
  });

  it("버튼·링크가 없으면 종전대로 글자로 누른다(기존 동작 보존)", async () => {
    const clicked = [];
    const none = { count: async () => 0, nth: () => ({ isVisible: async () => false }), first() { return this.nth(0); } };
    const page = { getByRole: () => none, getByText: () => ({ first: () => ({ click: async () => clicked.push("text") }) }) };
    assert.equal(await clickControlByText(page, "시작"), "text");
    assert.deepEqual(clicked, ["text"]);
  });
});

describe("러너 배선(소스 계약) — 옛 코드에서 실패", () => {
  const runner = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
  const signup = readFileSync(new URL("../inspector-container/signup-run.mjs", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("../inspector-container/Dockerfile", import.meta.url), "utf8");
  it("어떤 클릭도 글자 먼저(getByText(...).first().click)로 하지 않는다 — clickControlByText", () => {
    for (const src of [runner, signup]) {
      assert.doesNotMatch(src, /getByText\([^)]*\{ exact: true \}\)\.first\(\)\.click/);
      assert.match(src, /clickControlByText\(page,/);
    }
    assert.match(dockerfile, /click-target\.mjs/, "이미지에 새 모듈을 넣는다");
  });
  it("앱이 없으면 아무것도 누르지 않고(break drive), 신호를 리포트로 넘긴다", () => {
    assert.match(runner, /if \(appMissing\) break drive;/);
    assert.match(runner, /isCannedResult\(\{ added1, added2, requests1, requests2 \}\)/);
    assert.match(runner, /needsUserCredential: pilotSignals\.needsUserCredential/);
  });
});

describe("planner — 주소 칸에는 실제 주소를 넣는다", () => {
  it("type=url 또는 https 예시 칸 → 공개 주소, 그 밖은 종전 '서울'", () => {
    const cta = [{ text: "내 서비스 검사하기 →", selector: "x" }];
    const p1 = planVisualFlow({ intentAnchor: "", ctas: cta, inputs: [{ type: "url", placeholder: "https://내서비스.com", selector: "u" }], locale: "ko" });
    assert.equal(p1.find((s) => s.action === "type").value, URL_SAMPLE_VALUE);
    const p2 = planVisualFlow({ intentAnchor: "", ctas: [{ text: "추가", selector: "a" }], inputs: [{ type: "text", placeholder: "예: 우유 사기", selector: "t" }], locale: "ko" });
    assert.equal(p2.find((s) => s.action === "type").value, "서울");
  });
});

// ── 2026-11-29 라이브 실측(app.trysimsa.com, 익명): 파일럿 ChatGPT 앱이 "문제를 찾지 못했어요"로 나왔다 ──
describe("H2 — Enter로 내는 흐름도 껍데기를 본다 · 진행 화면을 결과로 읽지 않는다 (옛 코드에서 실패)", () => {
  const runner = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
  it("두 번째 시도는 클릭 단계가 없는 계획에서도 돈다(planHasClick 조건 없음) + 같은 방식(Enter)으로 낸다", () => {
    assert.doesNotMatch(runner, /if \(typedStep && planHasClick && !gate/);
    assert.match(runner, /if \(typedStep && !gate && networkFailures\.length === 0 && !overBudget\(\)\)/);
    assert.match(runner, /await field\.fill\(value2, \{ timeout: 8000 \}\);\s*\/\/[^\n]*\n\s*if \(!planHasClick\) await field\.press\("Enter"\)/);
  });
  it("진행 중 문구: '검사하고 있습니다'·'…하는 중'·'잠시만'도 진행 중이다. 끝난 결과 화면은 아니다", () => {
    const m = runner.match(/export const IN_PROGRESS_RE = (\/.*\/i);/);
    assert.ok(m, "IN_PROGRESS_RE를 찾는다");
    const re = new RegExp(m[1].slice(1, -2), "i");
    for (const t of ["AI 서비스를 검사하고 있습니다", "결과를 정리하는 중", "잠시만 기다려 주세요", "분석 중…", "Loading"]) assert.ok(re.test(t), t);
    for (const t of ["검사 완료 서비스 건강도 78/100", "2개의 문제를 발견했습니다", "예약이 완료되었습니다"]) assert.ok(!re.test(t), t);
  });
  it("화면이 연속 두 번 같아야 멈춘 것으로 본다", () => {
    assert.match(runner, /if \(same >= 2 && !IN_PROGRESS_RE\.test\(now\)\) return now;/);
  });
});

describe("확인한 기준이 없는 '문제 못 찾음'은 범위를 말한다 (옛 코드에서 실패)", () => {
  const input = {
    targetUrl: "https://x.example/", intentAnchor: "핵심 기능", decision: "Conditionally Ready", loadStatus: 200,
    consoleErrors: [], networkFailures: [], primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [{ label: "입력", ok: true }],
  };
  it("기준 0개: 한 줄이 '기준으로 확인한 것은 아직 없다'를 말하고, 다음 할 일은 기준 정하기(KO/EN). 판정 값은 그대로", () => {
    const ko = R.buildNonDevReport(input, "ko");
    assert.equal(ko.verdict, "문제를 찾지 못했어요");
    assert.equal(ko.works, null);
    assert.match(ko.oneLine, /꼭 되어야 하는 것.*아직 없고/);
    assert.match(ko.nextSteps.at(-1), /꼭 되어야 하는 것을 정해 주세요/);
    const en = R.buildNonDevReport(input, "en");
    assert.match(en.oneLine, /Nothing has been checked against what must work yet/);
  });
  it("기준을 확인한 런은 종전 문구 그대로", () => {
    const withAc = { ...input, acceptanceResults: [{ acceptanceId: "AC-1", featureTitle: "예약", then: "예약이 된다", status: "no_problem" }] };
    const ko = R.buildNonDevReport(withAc, "ko");
    assert.match(ko.oneLine, /핵심 흐름을 따라가 봤는데 문제를 찾지 못했어요/);
    assert.match(ko.nextSteps.at(-1), /지금 고칠 것은 없어요/);
  });
});

// ── 2026-11-30 로컬 실측(미용실 벤치 6앱 + 파일럿 6앱, 기본 엔진) ──
describe("기본 문장의 '확인할 수 있어야 한다'는 검색 의도가 아니다 (옛 코드에서 실패)", () => {
  it("의도를 안 준 첫 검수의 기본 문장은 검색 의도로 읽히지 않는다. 앱이 하는 '확인·검색'은 그대로 읽힌다", async () => {
    const { intentIsSearchOriented } = await import("../dist/visual-flow-plan.js");
    assert.equal(intentIsSearchOriented("사용자가 앱을 열어 핵심 기능이 실제로 작동하는지 눈으로 확인할 수 있어야 한다"), false);
    assert.equal(intentIsSearchOriented("골프장 컨디션을 확인한다"), true);
    assert.equal(intentIsSearchOriented("지역으로 검색하면 결과를 확인할 수 있어야 한다"), true);
    assert.equal(intentIsSearchOriented("할 일을 추가한다"), false);
  });
  it("그래서 입력 칸 + 버튼 하나인 앱은 기본 문장에서도 버튼을 누른다(입력 → 클릭 → 관찰)", () => {
    const plan = planVisualFlow({
      intentAnchor: "사용자가 앱을 열어 핵심 기능이 실제로 작동하는지 눈으로 확인할 수 있어야 한다",
      ctas: [{ text: "점검 시작", selector: "text=점검 시작" }],
      inputs: [{ type: "text", placeholder: "https://example.com", selector: "input" }],
    });
    assert.deepEqual(plan.map((s) => s.action), ["type", "click", "observe"]);
  });
});

describe("H6 — 양식의 한 칸만 채운 것은 '해 봤다'가 아니다 (옛 코드에서 실패)", () => {
  const base = { loadStatus: 200, networkFailures: [], interacted: true, routeAfterClick: null, primaryActionFound: true };
  it("변화 없음 + 콘솔 오류여도 고장으로 단정하지 않는다(낮에 작동하는 v0 미용실 앱이 '작동 안 해요'였다)", () => {
    const e = { ...base, visibleChangeAfterAction: false, consoleErrorCount: 1 };
    assert.equal(R.decideFromEvidence(e, [{ ok: true }]), "Needs Fix", "양식이 아니면 종전대로 크래시 결합");
    assert.equal(R.decideFromEvidence({ ...e, formHalfDriven: true }, [{ ok: true }]), "User Acceptance Required");
  });
  it("글자 하나 바뀐 것으로 '문제를 찾지 못했어요'를 말하지 않는다(고장 난 Claude 미용실 앱)", () => {
    const e = { ...base, visibleChangeAfterAction: true };
    assert.equal(R.decideFromEvidence(e, [{ ok: true }]), "Conditionally Ready");
    assert.equal(R.decideFromEvidence({ ...e, formHalfDriven: true }, [{ ok: true }]), "User Acceptance Required");
  });
  it("진짜 실패 신호는 그대로 고장이다(네트워크 실패)", () => {
    assert.equal(R.decideFromEvidence({ ...base, formHalfDriven: true, networkFailures: ["GET /api 500"] }, [{ ok: true }]), "Needs Fix");
  });
  it("리포트에 '끝까지 내 보지 못했다'가 쉬운 말로 오른다(KO/EN) — 고장이라고 말하지 않는다", () => {
    const input = { targetUrl: "https://x.example/", intentAnchor: "핵심 기능", decision: "User Acceptance Required", loadStatus: 200,
      consoleErrors: [], networkFailures: [], primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [], formHalfDriven: true };
    const ko = R.buildNonDevReport(input, "ko");
    const f = ko.findings.find((x) => x.code === "form_half_driven");
    assert.ok(f);
    assert.match(f.what, /끝까지 내 보지는 못했어요/);
    assert.match(f.why, /고장 났다는 뜻은 아니에요/);
    assert.ok(R.buildNonDevReport(input, "en").findings.some((x) => x.code === "form_half_driven"));
  });
  it("러너 배선: 클릭 없는 계획 + 입력 칸 2개 이상일 때만 켠다", () => {
    const runner = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
    assert.match(runner, /if \(!formDone && !planHasClick && inputs\.length >= 2 && plan\.some\(\(s\) => s\.action === "type"\)\)/);
    assert.match(runner, /evidence\.formHalfDriven \? \{ formHalfDriven: true \}/);
  });
});

// ── 2026-11-30: 시작 화면의 약속 "체크하지 않으면 보기만 하고 입력·제출은 하지 않아요"를 기본 엔진도 지킨다 ──
describe("보기 전용 런 — 입력 칸에 아무것도 넣지 않는다 (옛 코드에서 실패)", () => {
  const runner = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
  const server = readFileSync(new URL("../inspector-container/server.mjs", import.meta.url), "utf8");
  it("러너 배선: 보기 전용이면 계획에 입력 칸을 넘기지 않는다(핵심 흐름·기준 시나리오 모두), 서버가 값을 넘긴다", () => {
    assert.match(runner, /inputs: readOnly \? \[\] : inputs,/);
    assert.match(runner, /const inputs = readOnly \? \[\] : await collectInputs\(page\);/);
    assert.match(server, /readOnly: payload\.readOnly === true,/);
  });
  it("입력 칸이 없는 계획은 값을 넣는 단계가 없다(버튼만 누르거나 보기만 한다)", () => {
    const plan = planVisualFlow({ intentAnchor: "핵심 기능", ctas: [{ text: "시작하기", selector: "text=시작하기" }], inputs: [] });
    assert.ok(plan.every((s) => s.action !== "type"));
  });
  it("입력 칸을 건너뛴 런은 '문제를 찾지 못했어요'도 고장도 아니다 — 직접 확인 필요", () => {
    const base = { loadStatus: 200, networkFailures: [], interacted: true, routeAfterClick: null, primaryActionFound: true };
    assert.equal(R.decideFromEvidence({ ...base, visibleChangeAfterAction: true, readOnlySkippedInput: true }, [{ ok: true }]), "User Acceptance Required");
    assert.equal(R.decideFromEvidence({ ...base, visibleChangeAfterAction: false, consoleErrorCount: 2, readOnlySkippedInput: true }, [{ ok: true }]), "User Acceptance Required");
    assert.equal(R.decideFromEvidence({ ...base, readOnlySkippedInput: true, networkFailures: ["GET /api 500"] }, [{ ok: true }]), "Needs Fix", "진짜 실패 신호는 그대로");
  });
  it("리포트가 이유와 다음 할 일(동의에 체크하고 다시)을 쉬운 말로 말한다(KO/EN)", () => {
    const input = { targetUrl: "https://x.example/", intentAnchor: "핵심 기능", decision: "User Acceptance Required", loadStatus: 200,
      consoleErrors: [], networkFailures: [], primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [], readOnlySkippedInput: true };
    const f = R.buildNonDevReport(input, "ko").findings.find((x) => x.code === "read_only_run");
    assert.ok(f);
    assert.match(f.what, /보기만 했어요/);
    assert.match(f.how, /동의에 체크하고 다시 확인/);
    assert.ok(R.buildNonDevReport(input, "en").findings.some((x) => x.code === "read_only_run"));
  });
});

describe("H7 (2026-12-04 p-lovable) — 동작 뒤 오류 안내가 뜨면 '문제를 찾지 못했어요'로 넘기지 않는다", () => {
  const BEFORE = "진단사 AI로 만든 앱, 전문가가 진단해 드립니다. 앱 주소 진단 시작";
  it("새로 생긴 문장만 원문 그대로 고른다", () => {
    const after = `${BEFORE} AI 사용 크레딧이 부족합니다. 서비스 운영자에게 문의해 주세요. 샘플 결과`;
    assert.deepEqual(R.addedLines(BEFORE, after), ["AI 사용 크레딧이 부족합니다.", "서비스 운영자에게 문의해 주세요.", "샘플 결과"]);
    assert.deepEqual(R.addedLines(BEFORE, BEFORE), []);
  });
  it("오류 안내를 알아보고 그 문장을 인용한다", () => {
    assert.deepEqual(R.detectErrorNotice(["샘플 결과", "AI 사용 크레딧이 부족합니다."]), { sample: "AI 사용 크레딧이 부족합니다." });
    for (const line of ["오류가 발생했습니다. 잠시 후 다시 시도해 주세요.", "관리자에게 사이트 연결 설정을 먼저 요청해주세요.", "Something went wrong", "Failed to load results"]) {
      assert.ok(R.detectErrorNotice([line]), line);
    }
  });
  it("입력 검증 안내 · 정상 결과 · 긴 본문은 오류 안내가 아니다", () => {
    for (const line of ["이름을 입력해 주세요.", "휴대폰 번호를 정확히 입력해주세요.", "예약이 완료됐어요", "✓ 검사 완료", "Please enter your name", "x".repeat(150) + " 로그인 시 오류가 발생했습니다 " + "y".repeat(60)]) {
      assert.equal(R.detectErrorNotice([line]), null, line);
    }
    assert.equal(R.detectErrorNotice([]), null);
    assert.equal(R.detectErrorNotice(null), null);
  });
  it("판정: 긍정 판정 대신 직접 확인, 진짜 실패 신호는 그대로", () => {
    const base = { loadStatus: 200, networkFailures: [], interacted: true, routeAfterClick: null, primaryActionFound: true, visibleChangeAfterAction: true };
    assert.equal(R.decideFromEvidence(base, [{ ok: true }]), "Conditionally Ready");
    assert.equal(R.decideFromEvidence({ ...base, errorNoticeAfterAction: true }, [{ ok: true }]), "User Acceptance Required");
    assert.equal(R.decideFromEvidence({ ...base, errorNoticeAfterAction: true, cannedResult: true }, [{ ok: true }]), "Needs Fix");
  });
  it("리포트가 그 글을 증거로 싣는다(KO/EN)", () => {
    const input = { targetUrl: "https://x.example/", intentAnchor: "핵심 기능", decision: "User Acceptance Required", loadStatus: 200,
      consoleErrors: [], networkFailures: [], primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [], errorNoticeAfterAction: { sample: "AI 사용 크레딧이 부족합니다." } };
    const f = R.buildNonDevReport(input, "ko").findings.find((x) => x.code === "error_notice_after_action");
    assert.ok(f);
    assert.equal(f.evidence, "AI 사용 크레딧이 부족합니다.");
    assert.ok(R.buildNonDevReport(input, "en").findings.some((x) => x.code === "error_notice_after_action"));
  });
});

describe("2026-12-04 양식 끝까지 채우기 — 판단(무엇을 넣고 무엇을 누를지)", async () => {
  const F = await import("../dist/visual-flow-plan.js");
  const f = (o) => ({ tag: "input", type: "text", placeholder: "", label: "", name: "", value: "", ...o });
  it("칸 종류에 맞는 시험 값을 고른다", () => {
    assert.deepEqual(F.formFieldValue(f({ placeholder: "성함을 입력해주세요" }), "2026-12-04"), { kind: "name", value: "심사테스트" });
    assert.deepEqual(F.formFieldValue(f({ type: "tel", placeholder: "010-0000-0000" }), "2026-12-04"), { kind: "phone", value: "010-1234-5678" });
    assert.deepEqual(F.formFieldValue(f({ label: "휴대폰 번호" }), "2026-12-04"), { kind: "phone", value: "010-1234-5678" });
    assert.equal(F.formFieldValue(f({ type: "email" }), "2026-12-04").kind, "email");
    assert.deepEqual(F.formFieldValue(f({ type: "number", label: "인원" }), "2026-12-04"), { kind: "number", value: "1" });
    assert.equal(F.formFieldValue(f({ tag: "textarea", type: "textarea" }), "2026-12-04").kind, "memo");
    assert.equal(F.formFieldValue(f({ tag: "select" }), "2026-12-04").kind, "select");
  });
  it("이미 값이 있는 칸 · 넣을 수 없는 칸은 건드리지 않는다", () => {
    assert.equal(F.formFieldValue(f({ type: "date", value: "2026-12-04" }), "2026-12-04"), null);
    assert.deepEqual(F.formFieldValue(f({ type: "date" }), "2026-12-04"), { kind: "date", value: "2026-12-04" });
    assert.equal(F.formFieldValue(f({ value: "이미 있음" }), "2026-12-04"), null);
    for (const type of ["password", "file", "checkbox", "radio", "hidden"]) assert.equal(F.formFieldValue(f({ type }), "2026-12-04"), null, type);
  });
  it("양식 채우기를 하는 화면: 넣을 칸 둘 이상 · 비밀번호 칸 없음", () => {
    assert.equal(F.formDriveApplies([f({}), f({ type: "tel" })]), true);
    assert.equal(F.formDriveApplies([f({}), f({ type: "date" })]), false, "날짜는 넣을 칸으로 세지 않는다");
    assert.equal(F.formDriveApplies([f({})]), false);
    assert.equal(F.formDriveApplies([f({}), f({ type: "email" }), f({ type: "password" })]), false, "로그인·가입은 따로");
  });
  it("시간 단추를 알아본다", () => {
    for (const t of ["10:30", "오후 5:00", "6:00", "18:30 가능"]) assert.equal(F.isTimeSlotText(t), true, t);
    for (const t of ["예약하기", "12월 4일 (금) 18:30 예약하기", "10시", ""]) assert.equal(F.isTimeSlotText(t), false, t);
  });
  it("내는 단추: 글자가 '내는 말'이어야 한다 — 탭·예시 단추·시간·금지어는 고르지 않는다", () => {
    const b = (text, isSubmit = true) => ({ text, isSubmit });
    assert.equal(F.pickFormSubmit([b("손님 예약하기"), b("원장님 관리자"), b("10:00", false), b("예약 완료하기")]), "예약 완료하기");
    assert.equal(F.pickFormSubmit([b("12월 4일 (금) 18:30 예약하기")]), "12월 4일 (금) 18:30 예약하기");
    assert.equal(F.pickFormSubmit([b("사이트 주소"), b("GitHub 저장소"), b("진단 시작"), b("개발지시서")]), null, "12-04 실측: '저장소' 탭을 눌렀다");
    assert.equal(F.pickFormSubmit([b("결제하고 예약"), b("삭제")], ["결제", "삭제"]), null);
    assert.equal(F.pickFormSubmit([b("저장", false), b("다음")]), "저장");
  });
  it("기준 문장이 남과 함께 쓰는 기록을 말하는가", () => {
    assert.equal(F.intentNeedsSharing("손님이 시술과 시간을 골라 미용실 예약을 하는 앱"), true);
    assert.equal(F.intentNeedsSharing("사용자가 앱을 열어 핵심 기능이 실제로 작동하는지 눈으로 확인할 수 있어야 한다"), false);
    assert.equal(F.intentNeedsSharing("내 할 일을 적어 두는 메모 앱"), false);
  });
});

describe("2026-12-04 양식 끝까지 채우기 — 판정", () => {
  const base = { loadStatus: 200, networkFailures: [], interacted: true, routeAfterClick: null, primaryActionFound: true, visibleChangeAfterAction: true };
  it("이 브라우저에만 남는 기록: 예약류 기준이면 고장, 아니면 직접 확인", () => {
    assert.equal(R.decideFromEvidence({ ...base, storageNotShared: true, sharingExpected: true }, [{ ok: true }]), "Needs Fix");
    assert.equal(R.decideFromEvidence({ ...base, storageNotShared: true, sharingExpected: false }, [{ ok: true }]), "User Acceptance Required");
    assert.equal(R.decideFromEvidence({ ...base, storageNotShared: false }, [{ ok: true }]), "Conditionally Ready");
  });
  it("입력 안내로 되돌려진 양식은 긍정 판정을 하지 않는다 · 안내 문장을 증거로 싣는다", () => {
    assert.deepEqual(R.detectValidationNotice(["예약이 완료됐어요"]), null);
    assert.deepEqual(R.detectValidationNotice(["휴대폰 번호를 정확히 입력해주세요."]), { sample: "휴대폰 번호를 정확히 입력해주세요." });
    assert.equal(R.decideFromEvidence({ ...base, formHalfDriven: true }, [{ ok: false }]), "User Acceptance Required");
    const input = { targetUrl: "https://x.example/", intentAnchor: "예약", decision: "User Acceptance Required", loadStatus: 200, consoleErrors: [], networkFailures: [],
      primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [], formHalfDriven: true, formRejected: { sample: "휴대폰 번호를 정확히 입력해주세요." } };
    assert.equal(R.buildNonDevReport(input, "ko").findings.find((x) => x.code === "form_half_driven").evidence, "휴대폰 번호를 정확히 입력해주세요.");
  });
  it("리포트가 '이 브라우저에만 남아요'를 쉬운 말로 말한다(KO/EN)", () => {
    const input = { targetUrl: "https://x.example/", intentAnchor: "예약", decision: "Needs Fix", loadStatus: 200, consoleErrors: [], networkFailures: [],
      primaryActionFound: true, interacted: true, routeAfterClick: null, steps: [], storageNotShared: { slot: "18:00", sharingExpected: true } };
    const ko = R.buildNonDevReport(input, "ko").findings.find((x) => x.code === "not_shared_across_browsers");
    assert.match(ko.what, /이 브라우저에만 남아요/);
    assert.match(ko.why, /18:00/);
    assert.equal(ko.severity, "high");
    assert.ok(R.buildNonDevReport(input, "en").findings.some((x) => x.code === "not_shared_across_browsers"));
  });
  it("실행 모듈이 이미지에 들어간다", () => {
    assert.match(readFileSync(new URL("../inspector-container/Dockerfile", import.meta.url), "utf8"), /COPY apps\/central-plane\/inspector-container\/form-drive\.mjs \.\/form-drive\.mjs/);
  });
});

describe("2026-12-05 — 호스팅 도구 스크립트 실패는 앱의 실패가 아니다", () => {
  it("/.netlify/scripts/ 는 잡음으로 거른다 · 앱 자신의 요청은 그대로 센다", () => {
    assert.equal(R.isNoiseResource("https://dreamy-babka-5f07cd.netlify.app/.netlify/scripts/hud?variant=public"), true);
    assert.equal(R.isNoiseResource("https://dreamy-babka-5f07cd.netlify.app/api/bookings"), false);
    assert.equal(R.isNoiseResource("https://dreamy-babka-5f07cd.netlify.app/.netlify/functions/book"), false, "함수는 앱의 백엔드다");
  });
});

describe("2026-12-06 프로덕션 s-lovable — 화면 이동으로 취소된 요청은 실패가 아니다", () => {
  it("취소 오류를 알아본다 · 진짜 실패는 그대로", () => {
    for (const t of ["net::ERR_ABORTED", "NS_BINDING_ABORTED"]) assert.equal(R.isAbortedRequest(t), true, t);
    for (const t of ["net::ERR_CONNECTION_REFUSED", "net::ERR_NAME_NOT_RESOLVED", "failed", "", null]) assert.equal(R.isAbortedRequest(t), false, String(t));
  });
  it("러너 배선: 두 곳의 requestfailed 모두 취소를 거른다", () => {
    const src = readFileSync(new URL("../inspector-container/inspector-run.mjs", import.meta.url), "utf8");
    assert.equal((src.match(/isAbortedRequest\(r\.failure\(\)\?\.errorText\)/g) ?? []).length, 2);
    // 같은 오류 이름이 404로 답한 스크립트·스타일에도 붙는다(p-gemini2) — 응답이 400 이상이면 여전히 센다.
    assert.equal((src.match(/resp && resp\.status\(\) >= 400/g) ?? []).length, 2);
  });
});

describe("2026-12-06 — 검수 기록에 실행 코드의 지문을 남긴다", async () => {
  const B = await import("../inspector-container/build-fingerprint.mjs");
  const { existsSync } = await import("node:fs");
  const cp = new URL("..", import.meta.url).pathname;
  it("지문은 12자 · 내용이 바뀌면 달라지고 · 순서에는 흔들리지 않는다", () => {
    const a = B.fingerprintOf([{ name: "a.mjs", bytes: Buffer.from("1") }, { name: "b.ts", bytes: Buffer.from("2") }]);
    assert.match(a, /^[0-9a-f]{12}$/);
    assert.equal(B.fingerprintOf([{ name: "b.ts", bytes: Buffer.from("2") }, { name: "a.mjs", bytes: Buffer.from("1") }]), a);
    assert.notEqual(B.fingerprintOf([{ name: "a.mjs", bytes: Buffer.from("1!") }, { name: "b.ts", bytes: Buffer.from("2") }]), a);
  });
  it("저장소 지문: Dockerfile이 복사하는 파일을 모두 읽는다(없는 파일이면 던진다)", () => {
    assert.match(B.repoFingerprint(cp), /^[0-9a-f]{12}$/);
  });
  it("이미지에 지문 모듈이 들어가고 · 서버가 리포트에 싣는다 · 러너 스크립트는 전부 Dockerfile에 있다", () => {
    const docker = readFileSync(new URL("../inspector-container/Dockerfile", import.meta.url), "utf8");
    assert.match(docker, /COPY apps\/central-plane\/inspector-container\/build-fingerprint\.mjs \.\/build-fingerprint\.mjs/);
    const server = readFileSync(new URL("../inspector-container/server.mjs", import.meta.url), "utf8");
    assert.match(server, /result\.report\.runner = \{ build: RUNNER_BUILD \}/);
    // 서버가 불러오는 러너 모듈이 이미지에 빠지면 컨테이너가 뜨지 못한다 — 여기서 먼저 잡는다.
    for (const m of server.matchAll(/from "\.\/([\w-]+\.mjs)"/g)) assert.ok(docker.includes(`inspector-container/${m[1]} `), `Dockerfile에 ${m[1]} 없음`);
    assert.ok(existsSync(new URL("../inspector-container/build-fingerprint.mjs", import.meta.url)));
  });
});
