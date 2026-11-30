/**
 * 2026-11-30 라이브 실측: 프로젝트 화면을 열 때마다 React #418(서버가 그린 것과 브라우저가 그린 것이 다름).
 * 원인은 화면들이 그리는 도중 localStorage를 읽는 것 — 프로젝트 레이아웃 한 곳에서 "올라온 뒤에 그리기"로 막는다.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(here, "..", ...p), "utf8");

describe("프로젝트 화면 — 서버와 브라우저의 첫 그리기가 같다", () => {
  it("프로젝트 레이아웃이 자식(화면 + 다음 걸음 바)을 ClientOnly로 감싼다", () => {
    const layout = read("src", "app", "projects", "[id]", "layout.tsx");
    assert.match(layout, /<ClientOnly>\s*\{children\}\s*<StepNextButton \/>\s*<\/ClientOnly>/);
  });
  it("ClientOnly는 올라오기 전에는 '불러오는 중'만 그리고, 저장소를 읽지 않는다", () => {
    const c = read("src", "components", "ClientOnly.tsx");
    assert.match(c, /const \[mounted, setMounted\] = useState\(false\);/);
    assert.match(c, /if \(!mounted\) \{/);
    assert.match(c, /aria-busy="true"/);
    const code = c.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(code, /localStorage|window\./);
  });
});

describe("결과 배지 — '못 찾은 것'을 '없다'로 말하지 않는다 (2026-11-30)", () => {
  it("KO 배지는 '문제 못 찾음'(판정 문구 '문제를 찾지 못했어요'와 같은 뜻), EN은 'No problems found'", async () => {
    const { DICTIONARIES } = await import("../src/i18n/dictionary.mjs");
    assert.equal(DICTIONARIES.ko.visualChecks.worksNoProblems, "문제 못 찾음");
    assert.equal(DICTIONARIES.en.visualChecks.worksNoProblems, "No problems found");
  });
});
