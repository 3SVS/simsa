// form-drive.mjs — 기본 검사: 칸이 여러 개인 양식을 끝까지 채워 내 본다 (2026-12-04).
//
// 12앱 실측에서 미용실 예약 앱 6개가 전부 "직접 확인 필요"였다 — 러너가 한 칸 + Enter만 해서 제출까지 가지 못했다.
// 여기서는 (1) 시간 단추가 있으면 하나 고르고 (2) 칸마다 종류에 맞는 시험 값을 넣고 (3) 내는 단추를 누른 뒤
// (4) 무엇이 새로 보였는지, (5) 고른 시간이 이 브라우저와 **다른 브라우저**에서 막혔는지를 본다.
// 무엇을 넣고 누를지는 dist/visual-flow-plan.js가 정한다. LLM은 쓰지 않는다.
import { formDriveApplies, formFieldValue, isTimeSlotText, pickFormSubmit } from "./dist/visual-flow-plan.js";
import { addedLines, detectValidationNotice } from "./dist/nondev-report.js";

const FIELD_SELECTOR = "input, textarea, select";

async function visibleFields(page) {
  return page.$$eval(FIELD_SELECTOR, (els) =>
    els.map((el, domIndex) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.disabled && !el.readOnly;
      const id = el.getAttribute("id");
      const byFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
      const label = (byFor?.innerText || el.closest("label")?.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 60);
      return {
        domIndex,
        visible,
        tag: el.tagName.toLowerCase(),
        type: (el.getAttribute("type") || (el.tagName === "TEXTAREA" ? "textarea" : "text")).toLowerCase(),
        placeholder: (el.getAttribute("placeholder") || "").trim().slice(0, 80),
        name: (el.getAttribute("name") || id || "").slice(0, 40),
        label,
        value: typeof el.value === "string" ? el.value : "",
      };
    }).filter((f) => f.visible),
  );
}

async function visibleButtons(page) {
  return page.$$eval("button, [role=button], input[type=submit]", (els) =>
    els.map((el, domIndex) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return {
        domIndex,
        visible: r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none",
        disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
        text: (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 60),
        isSubmit: (el.getAttribute("type") || "").toLowerCase() === "submit" || (el.tagName === "BUTTON" && !!el.closest("form") && (el.getAttribute("type") || "submit").toLowerCase() === "submit"),
      };
    }).filter((b) => b.visible && b.text),
  );
}

/** 그 글자의 시간 단추가 지금 막혀 있는가. 못 찾으면 null. */
async function slotDisabled(page, slotText) {
  const buttons = await visibleButtons(page).catch(() => []);
  // 시간만으로 찾는다 — 잡힌 뒤 글자가 바뀌는 앱이 있다("18:30 가능" → "18:30 예약됨").
  const time = (slotText.match(/\d{1,2}:\d{2}/) ?? [slotText])[0];
  const hit = buttons.find((b) => b.text === slotText) ?? buttons.find((b) => (b.text.match(/\d{1,2}:\d{2}/) ?? [])[0] === time && b.text.length <= 24);
  if (!hit) return null;
  return hit.disabled || /예약됨|마감|불가|sold|booked|unavailable/i.test(hit.text);
}

const todayIso = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10); // KST 날짜

/**
 * @returns {Promise<{ applied: false, reason: string } | {
 *   applied: true, filled: number, slotText: string | null, submitText: string,
 *   outcome: "accepted" | "rejected" | "no_change", rejectSample: string | null, added: string[],
 *   slotSameBrowser: boolean | null, slotOtherBrowser: boolean | null,
 * }>}
 */
export async function driveForm(page, { browser, targetUrl, forbidden, classifyActionSafety, settleBody, deadline, plog, snap }) {
  const fields = await visibleFields(page);
  if (!formDriveApplies(fields)) return { applied: false, reason: `fields=${fields.length}` };
  const buttons0 = await visibleButtons(page);
  const submitText0 = pickFormSubmit(buttons0, forbidden);
  if (!submitText0 || !classifyActionSafety(submitText0).safe) return { applied: false, reason: "no_safe_submit" };

  const body = async () => (await page.locator("body").innerText().catch(() => "")).replace(/[ \t]+/g, " ").trim();
  const all = page.locator(FIELD_SELECTOR);

  // (1) 시간 단추 — 고를 수 있는 것 중 뒤쪽 하나(이른 시간은 이미 지났거나 남이 잡았을 가능성이 높다).
  // (2026-12-05 프로덕션 s-lovable, 녹화로 확인) 그 앱은 처음 1초 동안 모든 시간을 "가능"으로 그렸다가 예약 데이터를 받은 뒤
  // 지난 시간·잡힌 시간을 막는다. 첫 화면의 목록으로 고르면 누르는 순간에는 이미 막힌 시간이다(클릭이 먹지 않았다).
  // → 화면이 잠잠해진 뒤 목록을 **다시** 읽어 고르고, 누른 것이 실패하면 다른 시간을 고른다.
  const BUTTONS = "button, [role=button], input[type=submit]";
  const pickSlot = async (avoid = new Set()) => {
    const open = (await visibleButtons(page)).filter((b) => isTimeSlotText(b.text) && !b.disabled && !avoid.has(b.text));
    // 뒤에서 두 번째부터 앞으로 — 맨 끝은 마감 시각이라 못 고르는 앱이 있다.
    const order = [...open.slice(0, -1).reverse(), ...open.slice(-1)];
    for (const cand of order.slice(0, 4)) {
      try {
        await page.locator(BUTTONS).nth(cand.domIndex).click({ timeout: 3000 });
        await page.waitForTimeout(400);
        return cand.text;
      } catch {
        plog(`form:slot click failed ${cand.text}`);
      }
    }
    return null;
  };
  let slotText = null;
  if (buttons0.some((b) => isTimeSlotText(b.text))) {
    await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(800);
    slotText = await pickSlot();
    plog(`form:slot ${slotText}`);
  }

  // (2) 칸 채우기 — 시간 단추를 누른 뒤 칸이 새로 보일 수 있어 다시 읽는다.
  let filled = 0;
  for (const f of await visibleFields(page)) {
    const v = formFieldValue(f, todayIso());
    if (!v) continue;
    const el = all.nth(f.domIndex);
    try {
      if (v.kind === "select") {
        const idx = await el.evaluate((s) => [...s.options].findIndex((o) => !o.disabled && o.value !== ""));
        if (idx > 0 || (idx === 0 && !(await el.inputValue()))) await el.selectOption({ index: idx });
        else continue;
      } else {
        await el.fill(v.value, { timeout: 5000 });
      }
      filled += 1;
    } catch (err) {
      plog(`form:fill failed ${f.type}/${v.kind}: ${String(err?.message ?? err).slice(0, 60)}`);
    }
  }
  // 꼭 체크해야 내지는 동의 칸(required)만 체크한다.
  for (const box of await page.locator("input[type=checkbox][required]:visible").all().catch(() => [])) {
    await box.check({ timeout: 3000 }).catch(() => {});
  }
  plog(`form:filled ${filled}`);
  if (filled === 0) return { applied: false, reason: "nothing_filled" };

  // (3) 내기 — 칸을 채우면서 단추가 바뀌었을 수 있어 다시 고른다. (4) 무엇이 새로 보였나.
  const submitOnce = async () => {
    const before = await body();
    const buttons1 = await visibleButtons(page);
    const text = pickFormSubmit(buttons1, forbidden) ?? submitText0;
    if (!classifyActionSafety(text).safe) return { skip: "no_safe_submit" };
    const hit = buttons1.filter((b) => b.text === text && !b.disabled).pop();
    if (!hit) return { skip: "submit_disabled" };
    const urlBefore = page.url();
    await page.locator("button, [role=button], input[type=submit]").nth(hit.domIndex).click({ timeout: 8000 });
    plog(`form:submit "${text}"`);
    await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
    await settleBody(page, deadline);
    const added = addedLines(before, await body());
    const reject = detectValidationNotice(added);
    const outcome = reject ? "rejected" : added.length === 0 && page.url() === urlBefore ? "no_change" : "accepted";
    plog(`form:outcome ${outcome} added=${added.length}${reject ? ` reject="${reject.sample.slice(0, 60)}"` : ""}`);
    return { text, added, reject, outcome };
  };
  let res = await submitOnce();
  if (res.skip) return { applied: false, reason: res.skip };
  // 고르는 칸(시술 종류 등)을 하나도 안 골라서 막혔을 수 있다 — 묶음마다 첫 번째를 고르고 한 번만 다시 낸다.
  if (res.outcome !== "accepted") {
    const picked = await page.evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      let n = 0;
      const radios = [...document.querySelectorAll("input[type=radio]")].filter((e) => !e.disabled);
      for (const name of new Set(radios.map((r) => r.name))) {
        const group = radios.filter((r) => r.name === name);
        if (!group.some((r) => r.checked)) { (group.find(vis) ?? group[0]).click(); n += 1; }
      }
      // 체크 칸이 여럿인데 하나도 안 골랐으면 첫 번째 하나만 고른다(시술·종류 고르기). 하나라도 골라져 있으면 건드리지 않는다.
      const boxes = [...document.querySelectorAll("input[type=checkbox]")].filter((e) => !e.disabled);
      if (boxes.length >= 2 && !boxes.some((b) => b.checked)) { (boxes.find(vis) ?? boxes[0]).click(); n += 1; }
      return n;
    }).catch(() => 0);
    plog(`form:choices picked=${picked}`);
    // (2026-12-05 프로덕션 s-lovable) 시간 단추를 눌렀는데도 "시간을 골라주세요"로 되돌려졌다 — 화면이 준비되기 전에 누른
    // 클릭이 먹지 않은 것으로 보인다(로컬에서는 재현되지 않음). 막혔으면 시간을 한 번 더 누르고 다시 낸다.
    let reslotted = false;
    if (slotText) {
      // 같은 시간이 아직 열려 있으면 그것을, 아니면(그새 막혔으면) 다른 시간을 고른다.
      const again = await pickSlot();
      if (again) {
        slotText = again;
        reslotted = true;
        plog(`form:slot again ${again}`);
      }
    }
    if (picked > 0 || reslotted) {
      await page.waitForTimeout(400);
      const again = await submitOnce();
      if (!again.skip) res = again;
    }
  }
  await snap("form-submitted.png");
  const { text: submitText, added, reject, outcome } = res;

  // (5) 고른 시간이 막혔는가 — 이 브라우저(다시 열기)와 다른 브라우저(새 창, 저장소 없음).
  let slotSameBrowser = null;
  let slotOtherBrowser = null;
  if (outcome === "accepted" && slotText && Date.now() < deadline - 25_000) {
    try {
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForTimeout(2500);
      slotSameBrowser = await slotDisabled(page, slotText);
      if (slotSameBrowser === null) {
        // 다시 열어도 완료 화면이 그대로면(시간 단추가 안 보임) 그것이 "이 브라우저에는 남았다"는 증거다.
        const again = await body();
        const kept = added.filter((l) => l.length >= 4 && again.includes(l)).length;
        if (added.length >= 2 && kept / added.length >= 0.5) slotSameBrowser = true;
        plog(`form:same-browser confirmation kept ${kept}/${added.length}`);
      }
      const other = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        const p2 = await other.newPage();
        await p2.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
        await p2.waitForTimeout(3500);
        slotOtherBrowser = await slotDisabled(p2, slotText);
      } finally {
        await other.close().catch(() => {});
      }
      plog(`form:slot-after same=${slotSameBrowser} other=${slotOtherBrowser}`);
    } catch (err) {
      plog(`form:slot-after failed: ${String(err?.message ?? err).slice(0, 80)}`);
    }
  }
  return { applied: true, filled, slotText, submitText, outcome, rejectSample: reject ? reject.sample : null, added: added.slice(0, 12), slotSameBrowser, slotOtherBrowser };
}
