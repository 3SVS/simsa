/**
 * 2026-10-06 Bae 결정 "기본 체크 해제" — "맞나요?" 카드의 추론 항목은 체크 해제로 시작한다. 사용자가 직접 체크한 것과
 * "빠진 것"에 적은 것만 확인 목록(→ 지시서 must)이 된다. 카피는 체크한 것만 '안 되면 고쳐야 해요'로 판단한다고 말한다.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(here, "..", ...p), "utf8");

describe("맞나요? 카드 — 기본 체크 해제", () => {
  it("불러온 추론 항목 전부를 체크 해제(dropped)로 시작한다", () => {
    const card = read("src", "components", "IntentConfirmCard.tsx");
    assert.ok(card.includes("setDropped(new Set(loaded.map((i) => i.id)));"));
    // 확인 목록 = 체크 유지(= dropped 아님) + 직접 적은 것
    assert.ok(card.includes("const kept = [...items.filter((i) => !dropped.has(i.id)), ...added];"));
  });
  it("카피: 꼭 되어야 하는 것에 체크 — 체크한 것만 '안 되면 고쳐야 해요'로 판단(KO/EN)", () => {
    const dict = read("src", "i18n", "dictionary.mjs");
    assert.ok(dict.includes("꼭 되어야 하는 것에 체크해 주세요 — 체크한 것만 '안 되면 고쳐야 해요'로 판단해요."));
    assert.ok(dict.includes("Check the things that must work — only checked items are judged as 'needs a fix if it doesn't work'."));
    assert.ok(!dict.includes("이 앱과 상관없는 항목은 체크를 풀어 주세요."), "옛 '체크를 풀어 주세요' 안내는 없다");
  });
});

/**
 * 2026-11-29 라이브 실측(app.trysimsa.com, 한국어 브라우저 첫 방문): infer-intent가 en·ko로 두 번 나갔고,
 * 두 번째 응답이 방금 누른 "네, 맞아요"를 되돌려 카드가 다른 항목으로 다시 떴다.
 */
describe("맞나요? 카드 — 읽기 한 번 · 늦은 응답이 확정을 못 되돌림", () => {
  const card = read("src", "components", "IntentConfirmCard.tsx");
  it("늦게 온 옛 응답은 버린다(순번 가드) — 성공·실패 응답 모두", () => {
    assert.ok(card.includes("const seq = ++inferSeq.current;"));
    assert.equal(card.split("if (stale()) return;").length - 1, 2);
  });
  it("확정하면 오고 있는 읽기 응답을 무효로 만든다", () => {
    const confirmBody = card.slice(card.indexOf("function confirm() {"), card.indexOf("saveProject({"));
    assert.ok(confirmBody.includes("inferSeq.current++;"));
  });
  it("화면 언어가 정해지기 전에는 읽지 않는다(기본 en으로 한 번 더 읽지 않음)", () => {
    assert.ok(card.includes(") === locale;"));
    assert.ok(card.includes("if (settled) {"));
    assert.ok(card.includes("return () => clearTimeout(timer);"));
  });
});

describe("맞나요? 카드 — 읽어 낸 초안을 저장해 방문마다 목록이 바뀌지 않는다 (2026-11-29 라이브 실측)", () => {
  const card = read("src", "components", "IntentConfirmCard.tsx");
  it("같은 언어의 저장된 초안이 있으면 서버를 다시 부르지 않는다", () => {
    assert.ok(card.includes("const saved = loadExtendedProjectData(projectId)?.intentDraft;"));
    assert.ok(card.includes("saved && saved.locale === locale"));
    assert.ok(card.includes("savedData?.ok && savedData.inferred ? null : await fetch("));
  });
  it("새로 읽은 것 중 읽기에 성공한 것만 저장한다(못 읽음·용량 초과는 다음에 다시 읽는다)", () => {
    assert.ok(card.includes("if (resp && data?.ok && data.inferred) {"));
    assert.ok(card.includes("intentDraft: { locale:"));
  });
  it("저장 자리는 프로젝트 확장 데이터(intentDraft)", () => {
    assert.ok(read("src", "lib", "workflow-store.ts").includes("intentDraft?: { locale: \"ko\" | \"en\"; savedAt: string; data: unknown };"));
  });
});
