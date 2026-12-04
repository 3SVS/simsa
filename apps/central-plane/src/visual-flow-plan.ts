/**
 * visual-flow-plan.ts — Stage 260A. Pure, deterministic planner for a DEEP user flow.
 *
 * Stage 258A's spike only clicked at most one homepage CTA. A non-developer's "does it actually
 * work?" needs the real journey exercised — including TYPING into the primary search/input and
 * observing the result, not just detecting a button. This module turns detected elements + the
 * intent into an ordered, safe FlowStep list. No browser here; the tool executes the plan.
 *
 * Safety: forbidden/destructive actions are never planned (they're filtered out). Typing uses a
 * benign sample query only.
 */

export interface DetectedCta {
  text: string;
  selector: string;
}
export interface DetectedInput {
  placeholder: string;
  type: string;
  selector: string;
}

export type FlowStep =
  | { action: "click"; label: string; selector: string; targetText: string }
  | { action: "type"; label: string; selector: string; value: string; placeholder: string }
  | { action: "observe"; label: string };

export interface FlowPlanInput {
  intentAnchor: string;
  ctas: DetectedCta[];
  inputs: DetectedInput[];
  /** Forbidden action words; any CTA whose text matches is never planned. */
  forbidden?: string[];
  /** Benign value typed into a search/text input. Deterministic; default a common region term. */
  sampleQuery?: string;
  /**
   * Language for the step LABELS. These are Simsa's own prose and they are
   * quoted verbatim into the report ("The '…' step didn't complete"), so a
   * Korean label lands untranslated in the middle of an English sentence.
   * Default "ko" — the report builder's default, kept in step.
   */
  locale?: "ko" | "en";
}

/** Step labels. Keep every entry in both locales — see FlowPlanInput.locale. */
const FLOW_LABELS = {
  ko: {
    clickCta: (text: string) => `핵심 버튼 '${text}' 누르기`,
    observeAfterClick: "버튼을 누른 뒤 화면 확인",
    typeQuery: (q: string) => `검색창에 '${q}' 입력하기`,
    typeField: (q: string) => `입력창에 '${q}' 입력하기`,
    observeResults: "검색 결과 화면 확인",
    observeFirstScreen: "첫 화면 확인 (안전하게 실행할 동작을 못 찾음)",
  },
  en: {
    clickCta: (text: string) => `Press the main button '${text}'`,
    observeAfterClick: "Check the screen after pressing the button",
    typeQuery: (q: string) => `Type '${q}' into the search box`,
    typeField: (q: string) => `Type '${q}' into the input field`,
    observeResults: "Check the search results screen",
    observeFirstScreen: "Check the first screen (no action was safe to run)",
  },
} as const;

/**
 * The query typed into a search box. It goes into the TARGET app, so it has to
 * suit the app's audience rather than the report's reader — but with nothing
 * better to go on, the reader's language is the best available signal, and a
 * Korean term in an English app returns nothing (making the flow look broken
 * when it isn't).
 */
const DEFAULT_SAMPLE_QUERY = { ko: "서울", en: "Seoul" } as const;
/** 주소 칸에 넣는 값 — 누구나 열 수 있는 안정된 공개 주소(IANA 예시 도메인). */
export const URL_SAMPLE_VALUE = "https://example.com/";

const DEFAULT_FORBIDDEN = [
  "pay",
  "payment",
  "checkout",
  "subscribe",
  "buy",
  "purchase",
  "delete",
  "remove",
  "destroy",
  "send",
  "invite",
  "publish",
  "deploy",
  "logout",
  "sign out",
  "로그아웃",
  "삭제",
  "결제",
  "구매",
  "발행",
  "배포",
];

const INTENT_CTA_PRIORITY = [
  /get started|getting started/i,
  /check|conditions|playab|플레이|컨디션|확인/i,
  /find|search|browse|explore|검색|찾기|둘러보기/i,
  /start|시작/i,
  /sign ?up|signup|register|가입|등록/i,
  /begin|try|continue|join|다음|계속/i,
  // D5② (2026-07-17 accuracy eval): the common single-purpose vibe-app verbs.
  // Before this tier, "추가/저장/계산하기…" scored 0 and the app's ONE button was
  // never clicked — every input+button app collapsed into "확인 필요".
  /추가|저장|기록|계산|변환|만들|생성|올리기|업로드|입력|조회|add|save|create|submit|calculate|convert|upload|record/i,
];

/** D5③: with at most this many safe CTAs, the page is single-purpose-shaped
 *  and the first safe CTA is the flow even when no vocabulary tier matches.
 *  A parameter, not a principle. */
const FEW_CTA_MAX = 4;

function isForbidden(text: string, forbidden: string[]): boolean {
  const t = (text || "").toLowerCase();
  return forbidden.some((f) => t.includes(f.toLowerCase()));
}

function ctaScore(text: string): number {
  for (let i = 0; i < INTENT_CTA_PRIORITY.length; i++) {
    const re = INTENT_CTA_PRIORITY[i];
    if (re && re.test(text)) return INTENT_CTA_PRIORITY.length - i;
  }
  return 0;
}

/**
 * Pick the best safe CTA, or null. Pure & deterministic. Three tiers (D5,
 * 2026-07-17 accuracy eval — docs/simsa-inspection-accuracy-eval-2026-07-17.md):
 *   ① a CTA the intent NAMES verbatim ("추가 버튼을 누르면…" → the '추가' button)
 *   ② the action-vocabulary priority match (existing behavior, vocab broadened)
 *   ③ few-CTA fallback: on a single-purpose-shaped page (≤ FEW_CTA_MAX safe
 *      CTAs) the first safe CTA is the flow.
 * The forbidden filter applies to every tier.
 */
export function pickSafeCta(
  ctas: DetectedCta[],
  forbidden: string[],
  intentAnchor = "",
): DetectedCta | null {
  const safe = ctas.filter((c) => (c.text || "").trim().length > 0 && !isForbidden(c.text, forbidden));

  // ① intent-named CTA — the user's own words pick the button (longest match wins).
  let named: DetectedCta | null = null;
  for (const c of safe) {
    const t = c.text.trim();
    if (t.length >= 2 && intentAnchor.includes(t) && (!named || t.length > named.text.trim().length)) {
      named = c;
    }
  }
  if (named) return named;

  // ② vocabulary tiers.
  let best: DetectedCta | null = null;
  let bestScore = 0;
  for (const c of safe) {
    const score = ctaScore(c.text);
    if (score <= 0) continue;
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  if (best) return best;

  // ③ single-purpose-shaped page.
  if (safe.length > 0 && safe.length <= FEW_CTA_MAX) return safe[0]!;
  return null;
}

/** Pick the primary search/text input (prefers a search-like placeholder). */
export function pickPrimaryInput(inputs: DetectedInput[]): DetectedInput | null {
  const searchy = inputs.find((i) => /search|검색|찾기|이름|지역|course|course|q\b/i.test(i.placeholder) || i.type === "search");
  return searchy ?? inputs[0] ?? null;
}

/** True when the INTENT itself is about checking/searching/finding (not signing up / onboarding). */
export function intentIsSearchOriented(intent: string): boolean {
  // 2026-11-30 로컬 실측(미용실 벤치 6앱): 의도를 안 준 첫 검수의 기본 문장 "…핵심 기능이 실제로 작동하는지
  // 눈으로 확인할 수 있어야 한다"의 '확인'이 여기 걸려, 모든 첫 검수가 "검색하려는 의도"로 읽혔다. 그래서 버튼을
  // 누르지 않고 첫 입력 칸에 글자만 넣고 Enter를 쳤고, 예약 앱 6개 중 4개가 "아무 변화 없음"으로 끝났다.
  // "(사용자가) 확인할 수 있어야 한다"는 앱이 하는 일이 아니라 검수하는 사람의 말이다 — 빼고 본다.
  const appAction = (intent || "").replace(/(눈으로\s*)?확인할\s*수\s*있(어야|게|도록|다)[^.。]*/g, " ");
  return /확인|검색|찾|조건|컨디션|둘러|playab|conditions?|check|find|search|browse|explore/i.test(appAction);
}

/** True when a CTA's own text is a search/check/find action (so clicking it *is* the intent action). */
export function ctaIsSearchLike(text: string): boolean {
  return /검색|찾|확인|조건|컨디션|둘러|check|find|search|browse|explore|conditions?/i.test(text || "");
}

/**
 * Build the deep flow plan (D6, 2026-07-17 accuracy eval):
 *   - Input AND a safe CTA → type, then CLICK the CTA (the form journey — this
 *     is what actually fires a button-submitted app's action, e.g. a Potemkin
 *     app's backend call), then observe.
 *     Exception: a search-oriented intent with a non-search, un-named CTA keeps
 *     the type→Enter path (golf-now case: don't click "보험 가입하기" after
 *     typing a search).
 *   - Only a CTA → click it, then observe.
 *   - Only an input → type (Enter submits), then observe.
 * If neither exists, the plan is just a single observe (nothing safe to drive).
 */
export function planVisualFlow(input: FlowPlanInput): FlowStep[] {
  const forbidden = input.forbidden && input.forbidden.length ? input.forbidden : DEFAULT_FORBIDDEN;
  const locale = input.locale === "en" ? "en" : "ko";
  const L = FLOW_LABELS[locale];
  const sampleQuery =
    input.sampleQuery && input.sampleQuery.trim() ? input.sampleQuery.trim() : DEFAULT_SAMPLE_QUERY[locale];
  const steps: FlowStep[] = [];

  const cta = pickSafeCta(input.ctas ?? [], forbidden, input.intentAnchor ?? "");
  const input0 = pickPrimaryInput(input.inputs ?? []);
  const searchOriented = intentIsSearchOriented(input.intentAnchor);

  // Intent alignment: when the goal is to CHECK/SEARCH something and a search box exists, prefer
  // typing into it over clicking a non-search CTA (e.g. don't click "보험 가입하기" for a
  // "check course conditions" intent). A CTA that is itself a search/check action still wins.
  const ctaNamedByIntent = !!cta && (input.intentAnchor ?? "").includes(cta.text.trim());
  const preferInput = searchOriented && input0 && (!cta || !(ctaIsSearchLike(cta.text) || ctaNamedByIntent));

  // D8: a benign value the input actually accepts — "서울" in a number field
  // throws at fill time and poisoned the whole run as "couldn't interact".
  // 2026-10-04 파일럿: 주소를 받는 칸(type=url·https 예시 문구)에 "서울"을 넣으면 점검기 앱은 형식 오류로 멈추거나
  // 엉뚱한 결과를 낸다 — 실제 공개 주소를 넣어야 앱이 진짜 일을 하는지 볼 수 있다.
  const typeValue =
    input0 && input0.type === "number"
      ? "5"
      : input0 && (input0.type === "url" || /^https?:\/\/|\.com\b|\.app\b|주소|url/i.test(input0.placeholder))
        ? URL_SAMPLE_VALUE
        : sampleQuery;
  const typeLabel =
    input0 && (input0.type === "search" || /search|검색|찾기/i.test(input0.placeholder))
      ? L.typeQuery(typeValue)
      : L.typeField(typeValue);

  const pushType = (i: DetectedInput) =>
    steps.push({ action: "type", label: typeLabel, selector: i.selector, value: typeValue, placeholder: i.placeholder });
  const pushClick = (c: DetectedCta) =>
    steps.push({ action: "click", label: L.clickCta(c.text), selector: c.selector, targetText: c.text });

  if (input0 && cta && !preferInput) {
    pushType(input0);
    pushClick(cta);
    steps.push({ action: "observe", label: L.observeAfterClick });
    return steps;
  }

  if (cta && !preferInput) {
    pushClick(cta);
    steps.push({ action: "observe", label: L.observeAfterClick });
    return steps;
  }

  if (input0) {
    pushType(input0);
    steps.push({ action: "observe", label: L.observeResults });
    return steps;
  }

  steps.push({ action: "observe", label: L.observeFirstScreen });
  return steps;
}

// ─── 2026-12-04 양식 끝까지 채우기 (기본 검사) ─────────────────────────────────────────
// 12앱 실측: 미용실 예약 앱 6개가 전부 "직접 확인 필요"였다 — 칸이 여러 개인 양식(이름·전화·시간)을 한 칸 + Enter로만
// 건드려서 제출까지 가 보지 못했기 때문이다(H6은 "그러면 통과라 하지 말 것"이었지 채우는 능력이 아니었다).
// 여기는 판단만 한다(무엇을 넣을지 · 무엇이 시간 칸인지 · 무엇을 누를지). 브라우저 조작은 form-drive.mjs.

export interface FormField {
  tag: "input" | "textarea" | "select";
  type: string;
  placeholder: string;
  label: string;
  name: string;
  /** 이미 들어 있는 값(날짜 기본값 등) — 있으면 건드리지 않는다. */
  value: string;
}

export const FORM_TEST_NAME = "심사테스트";
export const FORM_TEST_PHONE = "010-1234-5678";
export const FORM_TEST_EMAIL = "simsa-test@example.com";

/** 이 칸에 넣을 값. null = 건드리지 않는다(이미 값이 있음 · 넣을 수 없는 종류). `today`는 YYYY-MM-DD. */
export function formFieldValue(f: FormField, today: string): { kind: string; value: string } | null {
  const type = (f.type || "text").toLowerCase();
  const hint = `${f.label} ${f.placeholder} ${f.name}`.toLowerCase();
  if (f.tag === "select") return { kind: "select", value: "" }; // 실행기가 첫 번째 고를 수 있는 항목을 고른다
  if (["hidden", "file", "checkbox", "radio", "submit", "button", "image", "reset", "range", "color", "password"].includes(type)) return null;
  if (type === "date") return f.value ? null : { kind: "date", value: today };
  if (type === "time") return f.value ? null : { kind: "time", value: "15:00" };
  if (f.value.trim()) return null;
  if (type === "tel" || /전화|휴대폰|핸드폰|연락처|phone|mobile|tel\b|010-/.test(hint)) return { kind: "phone", value: FORM_TEST_PHONE };
  if (type === "email" || /이메일|메일|e-?mail|@/.test(hint)) return { kind: "email", value: FORM_TEST_EMAIL };
  if (type === "url" || /^https?:\/\/|주소\s*\(?url|url\b|https?:/.test(hint)) return { kind: "url", value: URL_SAMPLE_VALUE };
  if (type === "number" || /인원|수량|명\s*수|개수|quantity|count|people/.test(hint)) return { kind: "number", value: "1" };
  if (/이름|성함|예약자|닉네임|name|홍길동|김\S{1,2}\b/.test(hint)) return { kind: "name", value: FORM_TEST_NAME };
  return { kind: f.tag === "textarea" ? "memo" : "text", value: f.tag === "textarea" ? "심사 테스트 메모" : FORM_TEST_NAME };
}

/** 양식 채우기를 시도할 화면인가: 값을 넣을 칸이 둘 이상이고 비밀번호 칸이 없다(로그인·가입은 따로 다룬다). */
export function formDriveApplies(fields: FormField[]): boolean {
  if (fields.some((f) => (f.type || "").toLowerCase() === "password")) return false;
  const typable = fields.filter((f) => f.tag !== "select" && !["hidden", "file", "checkbox", "radio", "submit", "button", "image", "reset", "range", "color", "date", "time"].includes((f.type || "text").toLowerCase()));
  return typable.length >= 2;
}

/** "10:30" · "오후 5:00" 같은 시간 고르기 단추인가. */
export function isTimeSlotText(text: string): boolean {
  return /^(오전|오후|am|pm)?\s*\d{1,2}:\d{2}\s*(am|pm)?(\s*(가능|선택|available))?$/i.test((text ?? "").trim());
}

// 기록을 **내는** 말만 — "시작/검사/확인/다음"은 뺀다(점검기 앱의 "진단 시작"은 종전 흐름이 입력을 바꿔 두 번 돌려
// 껍데기를 잡는다 · "다음"은 아직 양식의 중간이다).
const FORM_SUBMIT_RE = /예약|신청|등록|저장(?!소)|제출|접수|추가|완료하기|작성\s*완료|submit|book|reserve|save|add|create|register/i;

/**
 * 양식을 낼 단추를 고른다. 글자가 "내는 말"이어야 한다(type=submit만으로는 고르지 않는다 — 양식 안의 탭·예시 단추도
 * 기본이 submit이라, 12-04 실측에서 "GitHub 저장소" 탭과 예시 칩을 눌렀다). 그중 submit인 것, 아래쪽 것이 먼저.
 * 금지어(결제·삭제·보내기 등)와 시간 단추는 고르지 않는다. 없으면 null — 양식 채우기를 하지 않는다.
 */
export function pickFormSubmit(buttons: { text: string; isSubmit: boolean }[], forbidden: string[] = DEFAULT_FORBIDDEN): string | null {
  const ok = buttons.filter((b) => b.text && !isTimeSlotText(b.text) && !isForbidden(b.text, forbidden));
  const named = ok.filter((b) => FORM_SUBMIT_RE.test(b.text) && b.text.length <= 40);
  const submit = named.filter((b) => b.isSubmit);
  const pick = submit[submit.length - 1] ?? named[named.length - 1] ?? null;
  return pick ? pick.text : null;
}

/** 기준 문장이 "남과 함께 쓰는 기록"을 말하는가(예약·신청·주문…) — 그렇다면 이 브라우저에만 남는 저장은 고장이다. */
export function intentNeedsSharing(intent: string): boolean {
  return /예약|신청|접수|주문|문의\s*접수|게시|공유|다른\s*(사람|손님|사용자|기기)|사장님|관리자|booking|reserv|order|shared|other (users|people|devices)/i.test(intent ?? "");
}
