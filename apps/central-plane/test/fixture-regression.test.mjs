/**
 * fixture-regression.test.mjs — 고정 픽스처 회귀(2026-12-28). 기본 검사 엔진(inspector-run.mjs)을 **실제 Chromium**으로
 * 우리 소유의 고정 앱 19개(F1~F14 + 과거 오판 재현 RG1~RG5)에 돌려, 반대 판정이 하나도 없는지 본다.
 *
 * 왜: 엔진 판정은 지금까지 단위 테스트(신호 함수)와 손으로 돌리는 12앱 하네스로만 지켜졌다. 12앱은 남의 라이브 앱이라
 * 상태가 변하고, CI는 엔진을 브라우저로 돌린 적이 없었다. 12-04~05에는 한 수정(#638)이 반대 판정(#643)을 만들었다.
 *
 * 정답: tools/simsa-inspection-fixtures/regression-answer-key.json.
 *   - 반대 판정 0건(작동하는 앱에 "고쳐야 해요" · 고장난 앱에 "문제를 찾지 못했어요")이 머지 조건이다.
 *   - 기록된 판정과 달라지면 실패한다 — 달라지는 것이 옳다면 같은 PR에서 정답지를 고친다(조용히 바뀌지 않게).
 *
 * 이 테스트가 재지 않는 것: 실제 사용자 앱에서의 정확도, AI 엔진(agent·v2), 수락 기준(AC) 경로, 로그인 뒤 검수.
 * Playwright가 없으면 skip(= 미측정). CI의 browser-tests 잡은 skip을 실패로 본다.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTAINER = join(here, "..", "inspector-container");
const FIXTURES = join(here, "..", "..", "..", "tools", "simsa-inspection-fixtures");
const KEY = JSON.parse(readFileSync(join(FIXTURES, "regression-answer-key.json"), "utf8"));

let hasPlaywright = true;
try {
  createRequire(join(CONTAINER, "package.json")).resolve("playwright");
} catch {
  hasPlaywright = false;
}
const skip = hasPlaywright ? false : "playwright 없음 — 미측정";

const POSITIVE = new Set(["Ready", "Conditionally Ready"]);
/** 정답과 반대인가: 작동하는 앱을 고장이라 하거나, 고장난 앱에 긍정 판정을 내는 것. */
export function isOppositeVerdict(truth, decision) {
  return truth === "working" ? decision === "Needs Fix" : POSITIVE.has(decision);
}

describe("정답지 자체(브라우저 없이)", () => {
  it("19건 · id와 경로가 겹치지 않고 · 기록된 판정이 스스로 반대 판정이 아니다", () => {
    assert.equal(KEY.cases.length, 19);
    assert.equal(new Set(KEY.cases.map((c) => c.id)).size, 19);
    assert.equal(new Set(KEY.cases.map((c) => c.path)).size, 19);
    for (const c of KEY.cases) {
      assert.ok(["working", "broken"].includes(c.truth), c.id);
      assert.equal(isOppositeVerdict(c.truth, c.decision), false, `${c.id}: 정답지에 적힌 판정이 반대 판정이다`);
    }
    assert.equal(isOppositeVerdict("working", "Needs Fix"), true);
    assert.equal(isOppositeVerdict("broken", "Conditionally Ready"), true);
    assert.equal(isOppositeVerdict("broken", "User Acceptance Required"), false);
  });
});

describe("고정 픽스처 회귀 — 기본 검사 엔진 · 실제 브라우저", { skip }, () => {
  let server;
  let base;
  let runInspection;
  let regressionState;
  const outDirs = [];
  const opposite = [];

  before(async () => {
    // 엔진은 컴파일된 판정 코드를 ./dist에서 읽는다(이미지에서는 Dockerfile이 만든다). 로컬·CI에서는 빌드 산출물을 옮긴다.
    const built = join(here, "..", "dist");
    for (const f of ["visual-flow-plan.js", "nondev-report.js", "signup-plan.js"]) {
      assert.ok(existsSync(join(built, f)), `apps/central-plane/dist/${f} 없음 — 먼저 pnpm build`);
      mkdirSync(join(CONTAINER, "dist"), { recursive: true });
      cpSync(join(built, f), join(CONTAINER, "dist", f));
    }
    const fx = (await import("../../../tools/simsa-inspection-fixtures/src/index.mjs")).default;
    ({ regressionState } = await import("../../../tools/simsa-inspection-fixtures/src/regressions.mjs"));
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const r = await fx.fetch(
        new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) }),
      );
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
    ({ runInspection } = await import("../inspector-container/inspector-run.mjs"));
  });

  after(() => {
    server?.close();
    for (const d of outDirs) rmSync(d, { recursive: true, force: true });
  });

  for (const c of KEY.cases) {
    it(`${c.id} ${c.path} — 정답 ${c.truth} · 기록된 판정 "${c.decision}"`, async () => {
      regressionState.bookings.length = 0;
      const outDir = mkdtempSync(join(tmpdir(), "fxreg-"));
      outDirs.push(outDir);
      const log = console.log;
      console.log = () => {}; // 엔진의 단계 로그는 실패 원인이 아니다 — 판정만 남긴다.
      let r;
      try {
        r = await runInspection({ targetUrl: base + c.path, intent: c.intent, outDir, locale: "ko", budgetMs: 200000, runId: `fxreg-${c.id}`, readOnly: false });
      } finally {
        console.log = log;
      }
      const codes = (r.report?.findings ?? []).map((f) => f.code);
      const seen = `판정 "${r.decision}" · 발견 [${codes.join(", ")}]`;
      if (isOppositeVerdict(c.truth, r.decision)) opposite.push(c.id);
      assert.equal(isOppositeVerdict(c.truth, r.decision), false, `${c.id} 반대 판정 — 정답은 ${c.truth}인데 ${seen}`);
      assert.equal(r.decision, c.decision, `${c.id} 기록된 판정과 다름 — ${seen}. 바뀐 것이 옳다면 regression-answer-key.json을 같은 PR에서 고친다`);
      if (c.finding) assert.ok(codes.includes(c.finding), `${c.id}: ${c.finding} 발견이 있어야 한다 — ${seen}`);
      if (c.mustNotFinding) assert.ok(!codes.includes(c.mustNotFinding), `${c.id}: ${c.mustNotFinding} 발견이 없어야 한다 — ${seen}`);
    });
  }

  it("반대 판정 0건", () => {
    assert.deepEqual(opposite, []);
  });
});
