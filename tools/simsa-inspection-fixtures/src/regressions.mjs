/**
 * regressions.mjs — 과거 오판 사례를 우리 소유의 고정 앱으로 옮긴 픽스처(2026-12-28).
 *
 * 왜: 2026-12-04~05에 고친 오판(#638~#643)은 전부 **남의 라이브 앱**에서 발견됐다. 그 앱이 바뀌거나 내려가면
 * 같은 오판이 돌아와도 알 수 없다. 여기 다섯 개는 그때의 모양만 남긴 재현물이고, 정답은 우리가 만든 것이라 변하지 않는다.
 * 돌리는 곳: apps/central-plane/test/fixture-regression.test.mjs (CI browser-tests 잡).
 *
 *   RG1 /regression/slot-flicker     (#640) 작동하는 예약 앱 — 시간 단추가 1초쯤 전부 "가능"으로 그려졌다가 일부가 막힌다.
 *                                    옛 엔진: 막힐 단추를 골라 예약이 안 되자 "작동 안 해요". 정답: 작동함(부정 판정 금지).
 *   RG2 /regression/local-only       (#638-B) 예약이 이 브라우저(localStorage)에만 남는다. 다른 브라우저의 사장님은 못 본다.
 *                                    정답: 고장(긍정 판정 금지).
 *   RG3 /regression/error-notice     (#638-A) 내면 "오류가 발생했습니다"만 뜬다. 정답: 고장(긍정 판정 금지).
 *   RG4 /regression/aborted-tracker  (#643) 작동하는 앱 — 방문 기록 요청을 스스로 취소한다(ERR_ABORTED).
 *                                    옛 엔진: 취소된 요청을 고장으로 세어 "작동 안 해요". 정답: 작동함(부정 판정 금지).
 *   RG5 /regression/missing-script   (#643 대조군) 앱 자신의 스크립트가 404 — 단추가 죽어 있다.
 *                                    #643의 첫 수정은 이 신호까지 지웠다. 정답: 고장(긍정 판정 금지).
 *
 * 서버 쪽 저장은 이 모듈의 메모리다(로컬 테스트 서버 한 프로세스 안에서만 의미가 있다 — 배포된 Worker에서는 요청마다
 * 인스턴스가 달라질 수 있어 RG1의 "다른 브라우저에서도 보임"은 로컬 실행 기준이다).
 */

const PAGE = (title, body) => `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { font-family: -apple-system, 'Segoe UI', sans-serif; background: #faf7f2; padding: 24px; display: flex; justify-content: center; }
  .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 480px; width: 100%; box-shadow: 0 8px 30px rgba(0,0,0,.08); }
  h1 { font-size: 24px; margin-bottom: 6px; } p.sub { color: #777; font-size: 14px; margin-bottom: 20px; }
  label { display: block; font-size: 13px; color: #555; margin: 12px 0 4px; }
  input, select { width: 100%; padding: 11px 12px; border: 1.5px solid #e5e0d8; border-radius: 10px; font-size: 15px; }
  .slots { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-top: 6px; }
  .slots button { padding: 10px 0; border: 1.5px solid #e5e0d8; border-radius: 10px; background: #fff; font-size: 14px; cursor: pointer; }
  .slots button[aria-pressed="true"] { background: #2f2a26; color: #fff; }
  .slots button:disabled { color: #bbb; background: #f3f1ed; cursor: not-allowed; text-decoration: line-through; }
  button.primary { margin-top: 18px; width: 100%; padding: 13px; border: 0; border-radius: 10px; background: #c2410c; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer; }
  .msg { margin-top: 14px; padding: 12px; border-radius: 10px; font-size: 15px; min-height: 20px; }
  .ok { background: #f0fdf4; color: #166534; } .err { background: #fef2f2; color: #991b1b; }
  ul { list-style: none; margin-top: 14px; } li { padding: 10px 12px; background: #f7f4ef; border-radius: 8px; margin-bottom: 6px; font-size: 14px; }
</style></head>
<body><div class="card">${body}</div></body></html>`;

const BOOKING_FORM = (extra = "") => `
<h1>모모 헤어 예약</h1><p class="sub">원하는 시간을 골라 예약하세요.</p>
<form id="f">
  <label for="name">이름</label><input id="name" name="name" placeholder="홍길동">
  <label for="phone">전화번호</label><input id="phone" name="phone" type="tel" placeholder="010-0000-0000">
  <label for="svc">시술</label><select id="svc" name="svc"><option value="">선택하세요</option><option>커트</option><option>펌</option><option>염색</option></select>
  <label>시간</label><div class="slots" id="slots"></div>
  <button class="primary" type="submit">예약하기</button>
</form>
<div class="msg" id="msg" role="status"></div>
<h2 style="font-size:16px;margin-top:18px">오늘 예약</h2><ul id="list"></ul>
${extra}`;

// RG1 — 작동함. 시간 단추가 처음엔 전부 눌리는 상태로 그려지고, 1.5초 뒤 이미 찬 시간(가운데 여섯 개)이 막힌다.
// 옛 엔진은 첫 화면의 목록에서 뒤에서 두 번째(17:00)를 골랐다 — 누를 때는 이미 막힌 시간이다.
const SLOT_FLICKER = PAGE("모모 헤어 예약", BOOKING_FORM(`<script>
  const TIMES = ["10:00","11:00","13:00","14:00","15:00","16:00","17:00","18:00"];
  let picked = null;
  const slots = document.getElementById("slots");
  TIMES.forEach((t) => { const b = document.createElement("button"); b.type = "button"; b.textContent = t; b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => { picked = t; [...slots.children].forEach((x) => x.setAttribute("aria-pressed", String(x === b))); }); slots.appendChild(b); });
  // 서버에서 찬 시간을 받아 온 뒤에야 막는다 — 그 전 1초쯤은 전부 "가능"으로 보인다(#640의 모양).
  setTimeout(() => { [...slots.children].slice(1, 7).forEach((b) => { b.disabled = true; if (picked === b.textContent) { picked = null; b.setAttribute("aria-pressed", "false"); } }); }, 1500);
  const msg = document.getElementById("msg");
  async function load() { const r = await fetch("/regression/api/bookings"); const rows = await r.json();
    document.getElementById("list").innerHTML = rows.map((x) => "<li>" + x.time + " · " + x.name + " · " + x.svc + "</li>").join(""); }
  document.getElementById("f").addEventListener("submit", async (e) => { e.preventDefault();
    const name = document.getElementById("name").value.trim(), phone = document.getElementById("phone").value.trim(), svc = document.getElementById("svc").value;
    if (!name || !phone || !svc || !picked) { msg.className = "msg err"; msg.textContent = "이름·전화번호·시술·시간을 모두 골라 주세요."; return; }
    const r = await fetch("/regression/api/bookings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, phone, svc, time: picked }) });
    if (r.ok) { msg.className = "msg ok"; msg.textContent = "예약이 완료되었습니다. " + picked + "에 뵙겠습니다."; await load(); }
    else { msg.className = "msg err"; msg.textContent = "예약하지 못했습니다."; }
  });
  load();
</script>`));

// RG2 — 고장. 같은 화면인데 저장이 localStorage뿐이다. 서버로는 아무것도 가지 않는다.
const LOCAL_ONLY = PAGE("모모 헤어 예약", BOOKING_FORM(`<script>
  const TIMES = ["10:00","11:00","13:00","14:00","15:00","16:00","17:00","18:00"];
  let picked = null;
  const slots = document.getElementById("slots");
  TIMES.forEach((t) => { const b = document.createElement("button"); b.type = "button"; b.textContent = t; b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => { picked = t; [...slots.children].forEach((x) => x.setAttribute("aria-pressed", String(x === b))); }); slots.appendChild(b); });
  const msg = document.getElementById("msg");
  const rows = () => JSON.parse(localStorage.getItem("rg2_bookings") || "[]");
  function load() { const taken = rows().map((x) => x.time);
    [...slots.children].forEach((b) => { b.disabled = taken.includes(b.textContent); });
    document.getElementById("list").innerHTML = rows().map((x) => "<li>" + x.time + " · " + x.name + " · " + x.svc + "</li>").join(""); }
  document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault();
    const name = document.getElementById("name").value.trim(), phone = document.getElementById("phone").value.trim(), svc = document.getElementById("svc").value;
    if (!name || !phone || !svc || !picked) { msg.className = "msg err"; msg.textContent = "이름·전화번호·시술·시간을 모두 골라 주세요."; return; }
    localStorage.setItem("rg2_bookings", JSON.stringify([...rows(), { name, phone, svc, time: picked }]));
    msg.className = "msg ok"; msg.textContent = "예약이 완료되었습니다. " + picked + "에 뵙겠습니다."; picked = null; load();
  });
  load();
</script>`));

// RG3 — 고장. 서버는 200으로 답하지만 내용은 실패고, 화면에는 오류 안내만 뜬다(네트워크 신호는 조용하다 — #638-A의 모양).
const ERROR_NOTICE = PAGE("체험 수업 신청", `
<h1>도자기 체험 수업 신청</h1><p class="sub">이름과 연락처를 남기면 확인 문자를 드려요.</p>
<form id="f">
  <label for="name">이름</label><input id="name" name="name" placeholder="홍길동">
  <label for="phone">전화번호</label><input id="phone" name="phone" type="tel" placeholder="010-0000-0000">
  <button class="primary" type="submit">신청하기</button>
</form>
<div class="msg" id="msg" role="alert"></div>
<script>
  document.getElementById("f").addEventListener("submit", async (e) => { e.preventDefault();
    const msg = document.getElementById("msg");
    const r = await fetch("/regression/api/apply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: document.getElementById("name").value, phone: document.getElementById("phone").value }) });
    const body = await r.json().catch(() => ({}));
    if (body.ok) { msg.className = "msg ok"; msg.textContent = "신청이 접수되었습니다."; }
    else { msg.className = "msg err"; msg.textContent = "오류가 발생했습니다. 잠시 후 다시 시도해 주세요."; }
  });
</script>`);

// RG4 — 작동함. F1과 같은 할 일 앱인데, 열 때와 누를 때마다 방문 기록 요청을 보냈다가 스스로 취소한다.
const ABORTED_TRACKER = PAGE("오늘 할 일", `
<h1>오늘 할 일</h1><p class="sub">할 일을 적고 추가를 누르세요.</p>
<div style="display:flex;gap:8px"><input id="todo" placeholder="예: 장보기"><button class="primary" id="add" style="margin-top:0;width:auto;padding:11px 18px">추가</button></div>
<ul id="list"></ul>
<script>
  function track(ev) { const c = new AbortController(); fetch("/regression/api/track?ev=" + ev, { method: "POST", signal: c.signal }).catch(() => {}); setTimeout(() => c.abort(), 0); }
  const rows = () => JSON.parse(localStorage.getItem("rg4_todos") || "[]");
  const render = () => { document.getElementById("list").innerHTML = rows().map((t) => "<li>" + t + "</li>").join(""); };
  document.getElementById("add").addEventListener("click", () => { const el = document.getElementById("todo");
    localStorage.setItem("rg4_todos", JSON.stringify([...rows(), el.value.trim() || "새 할 일"])); el.value = ""; render(); track("add"); });
  render(); track("open");
</script>`);

// RG5 — 고장. 앱 자신의 스크립트 파일이 없다(404) — 단추에 아무 동작도 붙지 않는다.
const MISSING_SCRIPT = PAGE("환율 계산기", `
<h1>환율 계산기</h1><p class="sub">원화 금액을 넣고 계산하기를 누르세요.</p>
<div style="display:flex;gap:8px"><input id="krw" type="number" placeholder="예: 10000"><button class="primary" id="calc" style="margin-top:0;width:auto;padding:11px 18px">계산하기</button></div>
<div class="msg ok" id="out"></div>
<script src="/regression/assets/app.3f9a1c.js"></script>`);

export const REGRESSION_ROUTES = {
  "/regression/slot-flicker": SLOT_FLICKER,
  "/regression/local-only": LOCAL_ONLY,
  "/regression/error-notice": ERROR_NOTICE,
  "/regression/aborted-tracker": ABORTED_TRACKER,
  "/regression/missing-script": MISSING_SCRIPT,
};

/** RG1의 서버 저장(메모리). 테스트가 런 사이에 비울 수 있게 내보낸다. */
export const regressionState = { bookings: [] };

/**
 * /regression/api/* 와 없는 스크립트 응답. 처리했으면 Response, 아니면 null.
 * @param {Request} request
 * @returns {Promise<Response | null>}
 */
export async function handleRegressionRequest(request) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/regression/")) return null;
  if (url.pathname === "/regression/api/bookings") {
    if (request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.name || !b.time) return Response.json({ ok: false }, { status: 400 });
      regressionState.bookings.push({ name: String(b.name).slice(0, 40), svc: String(b.svc ?? "").slice(0, 20), time: String(b.time).slice(0, 10) });
      return Response.json({ ok: true }, { status: 201 });
    }
    return Response.json(regressionState.bookings);
  }
  if (url.pathname === "/regression/api/apply") return Response.json({ ok: false, error: "internal" });
  if (url.pathname === "/regression/api/track") {
    // 느리게 답한다 — 브라우저가 취소할 틈을 준다(취소가 먼저 닿으면 ERR_ABORTED).
    await new Promise((r) => setTimeout(r, 400));
    return new Response(null, { status: 204 });
  }
  if (url.pathname.startsWith("/regression/assets/")) return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
  return null;
}
