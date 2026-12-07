/**
 * agent-inspection.ts — 수용 기준(AC) 실행기 "agent" 엔진의 순수 로직 (2026-10-05).
 *
 * 왜: 종전 검수(visual-flow-plan + decideFromEvidence)는 결정론 플래너라 **의도에서 나온 AC를 실제로 수행하지
 * 못했다**(벤치마크 #1: 미용실 예약 앱에서 이름 칸에 "서울"을 넣고 가격 버튼을 누른 뒤 "화면이 바뀌었나"만 봤다).
 * 의도 추론 → "맞나요?" 확인 → 확인된 must AC(dev-spec source:"inferred")까지는 이미 있다. 빠진 것은
 * **그 AC를 브라우저에서 실제로 해 보고 AC마다 통과/실패/확인 못 함을 증거와 함께 내는 실행기**다.
 *
 * 이 파일은 Worker와 컨테이너가 **같이** 쓴다(Dockerfile이 nondev-report.ts처럼 dist로 컴파일).
 * 브라우저·네트워크·LLM 없음 — 행동 검증, 증거 접지(grounding), 판정 사다리, 리포트, 고침 지시, 비밀 가림.
 *
 * 정직 규칙(테스트 고정):
 *   - pass/fail은 **관찰한 글자 그대로의 증거**가 있어야 한다(LLM 판정의 evidenceQuote가 관찰 기록 안에 없으면
 *     not_verified). 지어낸 통과·지어낸 고장 둘 다 막는다.
 *   - 로그인 벽에서 막힌 AC는 fail이 아니라 not_verified("로그인 필요 — 시험 계정을 주시면 들어가서 확인해요").
 *     카카오·구글 로그인과 문자 인증은 이번 단계 범위 밖 → not_verified + 그 이유.
 *   - 판정 사다리: must 실패 하나라도 → Needs Fix. 화면 고장·버튼 오류(사이트 점검) → Needs Fix.
 *     must 전부 통과 → works(사용자가 확인한 must면 Ready, 추정 기준이면 Conditionally Ready).
 *     그 밖 → Not Verified. **must 통과 없이 "문제를 찾지 못했어요"를 말하지 않는다.**
 *   - 고침 지시(agentPrompt·builderPrompt의 재료인 findings)는 **실제로 관찰된 실패에서만** 만든다.
 */
import { classifyFindings, type NonDevFinding, type NonDevReport, type ReportLocale, type VisualCheckInput } from "./nondev-report.js";
import { classifyPrecondition, type AcPrecondition } from "./ac-semantics.js";

// ─── 타입 ─────────────────────────────────────────────────────────────────────

export type AcPriority = "must" | "should" | "could";

/** 실행기가 받는 AC 하나. 출처가 지시서면 id는 AC-xxx, 런에서 추정했으면 R-n. */
export interface AgentAc {
  id: string;
  title: string;
  given: string;
  when: string;
  then: string;
  priority: AcPriority;
  /** 사용자가 "맞나요?"에서 확인한 기준인가(지시서 source generated/정본이면 true). */
  confirmed: boolean;
  /** 지시서 테스트 계획의 단계(있으면 참고용). */
  steps?: string[];
  /** 기준의 출처: 사용자의 말(지시서·기획서·사용자가 적은 항목) / 추론만. 추론만인 기준은 must가 될 수 없다. */
  origin?: "spec" | "user_text" | "user_checked" | "inferred";
}

/**
 * 기준의 출처(리포트 "이렇게 이해하고 검사했어요"에 그대로 보인다):
 *   interview — 아이디어 문(인터뷰 → 지시서) · document — 기획서/PRD 문 · confirmed_inferred — 주소/저장소 문에서
 *   추론 + "맞나요?" 확인 · source_run — 재검수(원 런의 기준 그대로) · inferred_at_run — 지시서 없이 런에서 추정(미확인).
 */
export const AC_SOURCES = ["interview", "document", "confirmed_inferred", "source_run", "inferred_at_run"] as const;
export type AcSource = (typeof AC_SOURCES)[number];

export function acSourceLabel(source: AcSource, locale: ReportLocale = "ko"): string {
  const ko: Record<AcSource, string> = {
    interview: "아이디어 인터뷰로 만든 지시서의 기준",
    document: "올려 주신 기획서(문서)의 기준",
    confirmed_inferred: "앱을 보고 추론한 뒤 '맞나요?'에서 확인받은 기준",
    source_run: "지난 확인과 같은 기준",
    inferred_at_run: "앱 첫 화면을 보고 추정한 기준(아직 확인받지 않음)",
  };
  const en: Record<AcSource, string> = {
    interview: "criteria from the spec built in the idea interview",
    document: "criteria from the plan/PRD document you uploaded",
    confirmed_inferred: "criteria inferred from the app and confirmed by you ('Is this right?')",
    source_run: "the same criteria as the previous check",
    inferred_at_run: "criteria guessed from the app's first screen (not yet confirmed)",
  };
  return (locale === "en" ? en : ko)[source];
}

export type AcStatus = "pass" | "fail" | "not_verified";

export const AC_REASON_CODES = [
  "login_required",
  "login_failed",
  "oauth_unsupported",
  "sms_unsupported",
  "api_key_required",
  "unsafe_action",
  "budget",
  "evidence_missing",
  "app_missing",
  "not_reached",
  "agent_error",
  "guessed_address",
  "judge_disagreed",
  "write_not_allowed",
  "fail_not_reproduced",
  "input_rejected",
  "ui_interpretation",
  // 2026-10-19 given 셋업(격차 §3-10·§7): 실행기만 고른다(에이전트가 고르면 지운다).
  "precondition_not_met",
  "setup_not_consented",
  "setup_skipped_budget",
  // 2026-10-20 격차 §8 b-1: 전제를 만들려다 앱의 핵심 결함(재현된 CORE-1 실패) 때문에 못 만들었다 — 이 기준 자체의 실패라 하지 않는다.
  "precondition_blocked_by_defect",
  // 2026-10-21 거짓 pass 가드(기준 3 위반 bolt r2 A6): 실행기만 고른다.
  "clock_shifted",
  "own_record_not_seen",
] as const;
export type AcReasonCode = (typeof AC_REASON_CODES)[number];

// ─── given 셋업 (2026-10-19) ────────────────────────────────────────────────────

// (2026-10-21) 선행 조건 판단은 ac-semantics.ts가 단일 출처다(v2 계획과 공유 — 같은 정규식을 두 곳에 두지 않는다).
export { classifyPrecondition, type AcPrecondition };

/**
 * 셋업이 필요한 기준은 뒤로(같은 우선순위 안에서, 안정). 앞선 기준(CORE-1·A1·A2·A4)이 기록을 만들어 두면 뒤의 given 기준이
 * 그것을 재사용한다. CORE-1이 맨 앞인 것은 그대로다.
 */
export function orderAcsByPrecondition(acs: readonly AgentAc[]): AgentAc[] {
  const rank = { must: 0, should: 1, could: 2 } as const;
  return [...acs]
    .map((ac, i) => ({ ac, i, core: ac.id === CORE_OUTCOME_AC_ID ? 0 : 1, needs: classifyPrecondition(ac).needsRecord ? 1 : 0 }))
    .sort((a, b) => a.core - b.core || rank[a.ac.priority] - rank[b.ac.priority] || a.needs - b.needs || a.i - b.i)
    .map((x) => x.ac);
}

/** 런 안에서 만들어 둔 기록 — 뒤 기준의 given을 채운다. */
export interface SetupContext {
  /** 만든 기준 id(CORE-1·A4·SETUP-1). */
  byAc: string;
  date: string | null;
  time: string | null;
  /** 제출 직후 화면 발췌(접지 인용용). */
  excerpt: string;
  serverWrites: number;
  /** 폼까지 갔던 행동 목록(뒤 기준이 길을 다시 찾지 않게). */
  recipe: readonly string[];
}

const RE_SUBMIT_DONE = /완료|예약되|예약이 접수|확정|confirmed|booked|reserved|success/i;
const RE_SUBMIT_ERROR = /잘못|올바르지|올바른|오류|에러|실패|다시 입력|필수|입력해 ?주|invalid|error|failed|required|please (enter|fill)/i;
/** 버튼 글자처럼 보이는 짧은 줄("예약 완료하기", "예약 확정") — 완료 문구로 치지 않는다. */
const RE_BUTTON_LIKE = /(하기|확정|확인|submit|confirm|book now|reserve)$/i;
/** 제출 버튼처럼 보이는 클릭 글자 — 시간·날짜 칩("10:30", "10월 21일")과 구별한다. */
const RE_SUBMIT_LABEL = /예약|신청|완료|확정|저장|등록|보내기|제출|submit|book|reserve|confirm|save|send/i;
/** 제출처럼 보이는 클릭 글자인가 — 저장 자동 탐침 예산은 이런 클릭에만 쓴다(시간·시술 칩 제외, 2026-10-21). */
export function looksLikeSubmitLabel(label: string): boolean {
  return RE_SUBMIT_LABEL.test(label ?? "");
}

/**
 * (2026-10-20 격차 §8 a-4·c-5) 입력 뒤 클릭이 기록을 만들었는가 — 결정론. 종전엔 클릭 뒤 화면 **전체**에서 /완료|…/를 찾아
 * 버튼 글자 "예약 **완료**하기"에도 맞았고 오류 문구는 보지 않았다(bolt r2: "휴대폰 번호가 잘못" + 쓰기 0인데 created).
 * 이제 클릭 전후 글자를 비교해 **새로 나타난 줄**만 본다: 새 줄에 오류 문구가 있으면 무효, 서버 쓰기가 있거나 새 줄에 완료 문구가
 * 있으면(버튼처럼 보이는 짧은 줄 제외) 만든 것. 브라우저 저장소 변화는 **제출 버튼처럼 보이는 클릭**일 때만 만든 것으로 친다 —
 * 완료 문구 없이 저장소에만 쓰는 앱(gemini·claude)이 있고(10-20 r1: 이 조건을 빼자 셋업 0), 시간 칩 클릭도 저장소를 바꿀 수 있어서.
 */
export function judgeSubmitOutcome(
  before: string,
  after: string,
  probe: { serverWrites: readonly string[]; localChanged: boolean } | null,
  clickLabel = "",
): { created: boolean; newText: string; why: "server_write" | "confirmation" | "local_change" | "error_shown" | "no_change" | "no_probe" } {
  if (!probe) return { created: false, newText: "", why: "no_probe" };
  const seen = new Set(String(before ?? "").split("\n").map((l) => l.trim()).filter(Boolean));
  const fresh = String(after ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !seen.has(l));
  const newText = fresh.join("\n");
  if (RE_SUBMIT_ERROR.test(newText)) return { created: false, newText, why: "error_shown" };
  if (probe.serverWrites.length > 0) return { created: true, newText, why: "server_write" };
  const confirmed = fresh.some((l) => RE_SUBMIT_DONE.test(l) && !(l.length <= 12 && RE_BUTTON_LIKE.test(l)));
  if (confirmed) return { created: true, newText, why: "confirmation" };
  if (probe.localChanged && RE_SUBMIT_LABEL.test(clickLabel)) return { created: true, newText, why: "local_change" };
  return { created: false, newText, why: "no_change" };
}

/** 제출 직후 화면 글자에서 날짜·시간을 읽는다(결정론). */
export function extractBookingFacts(text: string, nowKst: Date = kstNow()): { date: string | null; time: string | null } {
  const t = text ?? "";
  let date: string | null = null;
  const iso = /(\d{4})[-./]\s?(\d{1,2})[-./]\s?(\d{1,2})/.exec(t);
  const kor = /(\d{1,2})월\s?(\d{1,2})일/.exec(t);
  if (iso) date = `${iso[1]}-${iso[2]!.padStart(2, "0")}-${iso[3]!.padStart(2, "0")}`;
  else if (kor) date = `${nowKst.getUTCFullYear()}-${kor[1]!.padStart(2, "0")}-${kor[2]!.padStart(2, "0")}`;
  const hm = /(?:오전|오후|AM|PM)?\s?(\d{1,2}):(\d{2})/i.exec(t);
  const time = hm ? `${hm[1]!.padStart(2, "0")}:${hm[2]}` : null;
  return { date, time };
}

function kstNow(now: Date = new Date()): Date {
  return new Date(now.getTime() + 9 * 3600_000);
}

/** 한국 날짜 YYYY-MM-DD. */
export function kstDateString(now: Date = new Date()): string {
  return kstNow(now).toISOString().slice(0, 10);
}

/**
 * (2026-10-20 격차 §8 d) 프롬프트의 기기 시각 — 한국 시각으로 적는다. 종전엔 UTC 'Z' 문자열이라 01:35 KST에 "10-18"로 보였고,
 * 시계 변형 런에서도 가짜 시각이 아니라 실제 시각을 보여 줘 "00:30으로 옮겼다"는 안내와 어긋났다.
 */
export function kstClockLabel(now: Date = new Date()): string {
  return `${kstNow(now).toISOString().slice(0, 16).replace("T", " ")} (Asia/Seoul, UTC+9)`;
}

/** 뒤 기준의 프롬프트와 관찰 기록(corpus)에 같은 문장으로 들어간다 — 인용 접지가 되게. */
export function setupContextLines(
  setup: SetupContext,
  testData: ReturnType<typeof koreanTestData>,
  ac?: Pick<AgentAc, "given" | "when" | "then" | "id"> | null,
): string[] {
  const where = setup.serverWrites > 0 ? `server write requests = ${setup.serverWrites}` : "saved only in that browser (no server write seen)";
  const head = `Setup done earlier in this run (by ${setup.byAc}): a booking exists — name=${testData.name}, phone=${testData.phone}${setup.date ? `, date=${setup.date}` : ""}${setup.time ? `, time=${setup.time}` : ""} (${where}).`;
  // (2026-10-20 격차 §8 a-2) "다른 손님이 같은 시간을 고른다"류에 "다시 만들지 말라"만 주면 두 번째 손님 예약 시도가 막혀 이중 예약을
  //  볼 길이 없었다(gemini·claude A3 6/6 확인 못 함). 그런 기준엔 두 번째 손님으로 같은 시간을 예약해 보라고 한다.
  const pre = ac ? classifyPrecondition(ac) : null;
  const secondCustomer = Boolean(pre?.otherSession && !pre.sameSession && !pre.adminScreen && !pre.cancels);
  const tail = secondCustomer
    ? ` You are now a DIFFERENT customer in a fresh browser. Try to book that SAME date and time as the second customer (name=${testData.altName}, phone=${testData.phone}). If the app accepts it, that is a double booking (fail); if that time is blocked or unavailable, it holds (pass).${setup.serverWrites > 0 ? "" : " The first booking was saved only in the first browser, so this browser may show the time as free — if the second booking is accepted, that IS a double booking."}`
    : pre?.adminScreen && setup.serverWrites === 0
      ? // (2026-10-21) 브라우저에만 저장하는 앱의 사장님 화면: 비어 있는 것 자체가 결함이다 — 에이전트가 "목록이 비어 시간순을
        //  확인 못 함"으로 끝냈다(gemini·claude A6 6/6, 정답지 must 실패).
        " Do NOT create it again. That booking was saved only in the first browser; this owner/admin screen is opened in a fresh browser. If the owner screen does not show that booking, the owner cannot see customers' bookings — that IS a fail of this criterion (quote what the owner screen shows)."
      : " Do NOT create it again; perform WHEN from here.";
  return [
    head + tail,
    // (§8 a-4) 경로를 8걸음에서 자르면 bolt(11~14걸음)는 폼에 못 닿았다.
    ...(setup.recipe.length ? [`Known path to the booking form (worked earlier): ${setup.recipe.slice(0, 14).join(" → ")}`] : []),
  ];
}

/** 런 끝 정리 결과의 사람 문구. */
export function testDataLeftoverNote(leftover: number, testData: ReturnType<typeof koreanTestData>, locale: ReportLocale): string {
  return locale === "en"
    ? `${leftover} test record(s) left in your app (name '${testData.name}', phone ${testData.phone}) — we could not remove them; please delete them from the admin screen.`
    : `테스트 데이터 ${leftover}건 남음(이름 '${testData.name}', 번호 ${testData.phone}) — 지우지 못했어요. 관리 화면에서 지워 주세요.`;
}

export interface AcResult {
  id: string;
  status: AcStatus;
  /** 사람이 읽는 한 줄(관찰한 것). 비밀은 가려진 뒤의 문장이다. */
  reason: string;
  reasonCode?: AcReasonCode;
  /** 관찰 기록에서 그대로 인용한 근거(접지 확인됨). */
  evidence: string[];
  /** 수행한 행동 수. */
  steps: number;
  /** 사람이 따라 할 수 있는 행동 요약(리포트·고침 지시용). */
  actions?: string[];
  /** 마지막 화면 스크린샷 증거 이름(screenshots/*.png). */
  screenshot?: string;
  /**
   * 이 기준을 확인하며 **앱의 상태를 실제로 바꿨는가**(입력 뒤 제출 같은 클릭) · 그 뒤 **결과가 남는지/다른 곳에서
   * 보이는지 확인했는가**(새로고침·새 방문자·다른 화면·다른 역할 로그인). 실행기가 행동 기록에서 잰다(LLM 말이 아님).
   */
  exercised?: { stateChange: boolean; verified: boolean };
  /** (3) 로그인 벽 앞에서 공개 범위만 통과(로그인 뒤 부분은 확인 못 함). */
  scope?: "public";
  /** (1) 시각 경계 변형: 한국 시간 새벽으로 시계를 옮겨 다시 해 본 결과. */
  clockVariant?: { iso: string; status: AcStatus };
}

export interface SweepScreen {
  url: string;
  status: number | null;
  ok: boolean;
  /** script_error = 화면은 열리고 내용도 보이지만 스크립트 오류가 났다(ok는 true — 판정을 뒤집지 않는다). */
  problem?: "http_error" | "blank" | "error_text" | "crash" | "script_error";
  detail?: string;
  screenshot?: string;
  /** C10: 390px 폭에서 가로로 넘친 px(0 = 넘침 없음). 판정은 바꾸지 않는다(should 수준 — 노트로만). */
  mobileOverflowPx?: number;
}

/** 휴대폰 폭에서 이만큼 넘치면 "가로로 밀어야 보인다"로 적는다(스크롤바·반올림 여유). */
export const MOBILE_OVERFLOW_TOLERANCE_PX = 8;

export interface SweepButton {
  screen: string;
  label: string;
  /** inconclusive = 눌러 보지 못했거나(찾지 못함·가려짐), 눌러도 변화가 없는 것이 당연한 경우(빈 양식 제출·이미 선택됨·바깥 링크) — 고장으로 세지 않는다. */
  outcome: "ok" | "no_reaction" | "error" | "skipped_unsafe" | "inconclusive";
  detail?: string;
}

export interface SweepResult {
  screens: SweepScreen[];
  buttons: SweepButton[];
  truncated: { screens: boolean; buttons: boolean; time: boolean };
}

export const SWEEP_MAX_SCREENS = 25;
export const SWEEP_MAX_BUTTONS = 60;
export const SWEEP_MAX_BUTTONS_PER_SCREEN = 8;
/**
 * 지시서에서 뽑아 **보내는** AC의 풀 상한. 실제로 돌리는 수는 티어(entitlements maxAcs: free 5 · basic 8 · pro/staff 11)가
 * 정한다 — 풀을 늘려도 런당 비용 상한은 그대로다. 2026-10-18(문 (b) 격차 §1-2): 10이던 동안 사용자가 직접 적은 기준이
 * 풀에서 잘려 나갔다(체크한 기능 6개 × AC 2 = 12). 재검수는 같은 AC(acsFromAgentReport)를 쓰므로 그 슬라이스도 이 값이다.
 */
export const AGENT_MAX_ACS = 16;
export const AGENT_MAX_STEPS_PER_AC = 14;

// ─── 행동(LLM 출력) 검증 ──────────────────────────────────────────────────────

export interface ActionTarget {
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
}

export type AgentAction =
  | { type: "click"; target: ActionTarget; ownRecord?: boolean }
  | { type: "fill"; target: ActionTarget; value: string }
  | { type: "select"; target: ActionTarget; value: string }
  | { type: "press"; key: string }
  | { type: "goto"; path: string }
  | { type: "reload" }
  | { type: "back" }
  | { type: "new_session" }
  | { type: "set_clock"; iso: string }
  | { type: "wait"; ms: number }
  | { type: "login" }
  /** 탐침: 이 기준을 시작한 뒤 앱이 **서버에 쓰기 요청**을 보냈는지 vs 브라우저 저장소(localStorage·sessionStorage)만 바뀌었는지. */
  | { type: "probe_storage" }
  | { type: "judge"; verdict: AcStatus; reason: string; evidenceQuote: string; reasonCode?: AcReasonCode; scope?: "public" | "full" };

export const ALLOWED_KEYS = ["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Space", "Backspace"] as const;
const ROLE_RE = /^[a-z]{2,20}$/;
const MAX_VALUE = 200;
const MAX_TARGET_TEXT = 120;

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
}

function parseTarget(v: unknown): ActionTarget | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const t: ActionTarget = {};
  const role = str(o["role"], 20);
  if (role && ROLE_RE.test(role)) t.role = role;
  for (const k of ["name", "text", "label", "placeholder"] as const) {
    // (2026-12-03 p-bolt I3) 카드 전체가 버튼이면 이름이 카드 글 전부라 한도를 넘는다 — 종전엔 그 대상을 통째로 버려
    // "대상 없음"으로 5번 연속 거절됐다. 실행기는 부분 일치로 찾으므로 앞부분만 남겨도 같은 것을 가리킨다.
    const raw = typeof o[k] === "string" ? (o[k] as string).trim() : "";
    const s = raw.length > MAX_TARGET_TEXT ? raw.slice(0, MAX_TARGET_TEXT).trim() : str(raw, MAX_TARGET_TEXT);
    if (s) t[k] = s;
  }
  // 무엇을 가리키는지 사람 말이 하나는 있어야 한다(역할만으로는 첫 번째 아무거나가 된다).
  return t.name || t.text || t.label || t.placeholder ? t : null;
}

/** LLM 답에서 첫 JSON 객체를 꺼낸다(앞뒤 설명·코드펜스 허용). */
export function extractJsonObject(text: string): unknown {
  if (typeof text !== "string") return null;
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * LLM 출력 → 검증된 행동. 모르는 type·빠진 필드·범위 밖 값은 거절(이유와 함께) — 실행기는 거절을 다음 턴
 * 기록에 넣어 모델이 고치게 한다. 같은 출처(goto)·키 허용 목록·대기 상한은 여기서 강제한다.
 */
export function parseAgentAction(raw: unknown, origin: string): { ok: true; action: AgentAction } | { ok: false; error: string } {
  const obj = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { ok: false, error: "no_json_object" };
  const o = obj as Record<string, unknown>;
  const a = (typeof o["action"] === "object" && o["action"] !== null ? o["action"] : o) as Record<string, unknown>;
  const type = a["type"];
  switch (type) {
    case "click": {
      const target = parseTarget(a["target"]);
      if (!target) return { ok: false, error: "click_needs_target" };
      return { ok: true, action: { type, target, ...(a["ownRecord"] === true ? { ownRecord: true } : {}) } };
    }
    case "fill":
    case "select": {
      const target = parseTarget(a["target"]);
      const value = typeof a["value"] === "string" && a["value"].length <= MAX_VALUE ? a["value"] : null;
      if (!target || value === null) return { ok: false, error: `${type}_needs_target_and_value` };
      return { ok: true, action: { type, target, value } };
    }
    case "press": {
      const key = typeof a["key"] === "string" ? a["key"] : "";
      if (!(ALLOWED_KEYS as readonly string[]).includes(key)) return { ok: false, error: "key_not_allowed" };
      return { ok: true, action: { type, key } };
    }
    case "goto": {
      const path = typeof a["path"] === "string" ? a["path"].trim() : "";
      const resolved = resolveSameOrigin(path, origin);
      if (!resolved) return { ok: false, error: "goto_must_be_same_origin" };
      return { ok: true, action: { type, path: resolved } };
    }
    case "reload":
    case "back":
    case "new_session":
    case "login":
    case "probe_storage":
      return { ok: true, action: { type } };
    case "set_clock": {
      const iso = typeof a["iso"] === "string" ? a["iso"].trim() : "";
      const ms = Date.parse(iso);
      if (!iso || !Number.isFinite(ms)) return { ok: false, error: "set_clock_needs_iso" };
      return { ok: true, action: { type, iso: new Date(ms).toISOString() } };
    }
    case "wait": {
      const ms = typeof a["ms"] === "number" && Number.isFinite(a["ms"]) ? Math.round(a["ms"]) : NaN;
      if (!(ms >= 100 && ms <= 5000)) return { ok: false, error: "wait_ms_100_to_5000" };
      return { ok: true, action: { type, ms } };
    }
    case "judge": {
      const verdict = a["verdict"];
      if (verdict !== "pass" && verdict !== "fail" && verdict !== "not_verified") return { ok: false, error: "judge_verdict_invalid" };
      const reason = str(a["reason"], 400);
      if (!reason) return { ok: false, error: "judge_needs_reason" };
      const evidenceQuote = typeof a["evidenceQuote"] === "string" ? a["evidenceQuote"].trim().slice(0, 300) : "";
      const rc = a["reasonCode"];
      const reasonCode = typeof rc === "string" && (AC_REASON_CODES as readonly string[]).includes(rc) ? (rc as AcReasonCode) : undefined;
      const scope = a["scope"] === "public" ? "public" : undefined;
      return { ok: true, action: { type, verdict, reason, evidenceQuote, ...(reasonCode ? { reasonCode } : {}), ...(scope ? { scope } : {}) } };
    }
    default:
      return { ok: false, error: "unknown_action_type" };
  }
}

/**
 * (F3, 2026-10-06 프로덕션 진단) 사유 없는 "확인 못 함"을 단계 절반도 안 써서 내면 이른 포기다. 막힌 이유(reasonCode)가
 * 있으면 포기가 아니다(로그인 벽·동의 없음·API 키 등).
 */
export function isPrematureGiveUp(a: AgentAction, stepsUsed: number, maxSteps: number): boolean {
  return a.type === "judge" && a.verdict === "not_verified" && !a.reasonCode && stepsUsed < maxSteps / 2;
}

/**
 * (G3, prod bench1 run 2) 에이전트가 고를 수 있는 "막힌 이유"는 관찰로 뒷받침될 때만 인정한다.
 * 실측: 첫 화면이 열린 뒤(행동 2~8걸음) "app_missing"을 골라 이른 포기 되돌림(F3)을 빠져나갔다 — 리포트엔 "앱 첫 화면이
 * 열리지 않아"로 거짓 표시. app_missing은 실행기가 첫 화면에서만 판정한다(에이전트는 못 쓴다). login_required는 로그인 벽이
 * 보일 때만, write_not_allowed는 읽기 전용 런일 때만. 뒷받침 없는 코드는 지운다(→ 사유 없는 확인 못 함 규칙을 탄다).
 */
export function sanitizeAgentReasonCode(
  code: AcReasonCode | undefined,
  ctx: { loginGate: LoginGate; readOnly: boolean },
): AcReasonCode | undefined {
  if (!code) return undefined;
  if (code === "app_missing" || code === "budget" || code === "evidence_missing" || code === "judge_disagreed" || code === "guessed_address") return undefined;
  // 셋업 사유는 실행기가 정한다 — 에이전트가 고르면 뒷받침이 없다.
  if (code === "precondition_not_met" || code === "setup_not_consented" || code === "setup_skipped_budget" || code === "precondition_blocked_by_defect" || code === "clock_shifted" || code === "own_record_not_seen") return undefined;
  if ((code === "login_required" || code === "login_failed") && !ctx.loginGate) return undefined;
  if ((code === "oauth_unsupported") && ctx.loginGate !== "oauth") return undefined;
  if ((code === "sms_unsupported") && ctx.loginGate !== "sms") return undefined;
  if (code === "write_not_allowed" && !ctx.readOnly) return undefined;
  return code;
}

/**
 * (H1, prod bench1 run 3) 판정 원칙: must 기준은 **사용자가 그 결과를 얻을 수 없을 때만** 실패다(완료 안 됨·저장 안 됨·
 * 보여야 할 곳에 안 보임·결과가 틀림·오류). 화면 구조 해석(입력이 한 화면에 다 있음, 단계 순서, 어떤 칸이 "너무 일찍" 보임,
 * 버튼이 "~처럼 보임")은 실패가 아니다. 실측 거짓 실패: "시간을 고르지 않아도 연락처 입력 단계가 이미 보임"(Claude·ChatGPT),
 * "19:00이 예약 가능한 버튼으로 보임"(마감 시각 해석). 결정론적 과해석은 재현 검사(G1)도 통과하므로 판정 문장으로 거른다.
 * 실패 이유가 "얻을 수 없는 결과"를 말하지 않고 구조만 말하면 → 확인 못 함(ui_interpretation).
 */
export function failReasonIsOutcome(reason: string): boolean {
  const t = reason ?? "";
  const structure =
    /(이미 (보|진행|나와|표시)|한 (화면|페이지)에|단계(가|를|로|이| 순서| 표시)|순서|먼저 (보|나)|미리 (보|나)|너무 일찍|버튼으로 보|처럼 보|노출되어|레이아웃|배치|on (one|the same) (page|screen)|step (order|gating)|shown (too )?early|before (choosing|selecting)|order of|layout|looks like a button)/i;
  // 구조 표현이 있으면 "결과를 못 얻었다"는 강한 표현(저장·접수·완료 안 됨·사라짐·중복·오류)이 함께 있어야 실패로 인정한다.
  // ("상태가 유지되지 않았다"처럼 화면 상태를 말하는 약한 표현만으로는 부족하다.)
  const strongOutcome =
    /(완료되지|완료 화면으로 (가지|이동하지)|접수되(지|거나)|저장되지|저장이 (없|안)|사라[지졌]|공유되지|볼 수 없|중복|이중|두 번 예약|오류|에러|not (saved|completed|stored)|did not (complete|save)|disappear|lost|error|duplicate|double[- ]book)/i;
  if (structure.test(t)) return strongOutcome.test(t);
  return true;
}

/**
 * (G1) 우리 입력이 앱의 입력 검사에 걸린 것인가(형식 안내). 이런 "실패"는 앱 고장이 아니라 우리 입력 문제 — 입력을 고쳐
 * 다시 해 본다(실측: Lovable "휴대폰 번호 오류"로 완료를 못 하고 실패 쪽으로 기울었다).
 */
export function looksLikeInputValidation(text: string): boolean {
  return /(형식|올바른|유효한|정확히 입력|다시 입력|입력해\s*주세요|입력하세요|번호 오류|숫자만|자리|invalid|valid (phone|email|number)|format|required field|please enter)/i.test(text ?? "");
}

/** (F6) 기준 문장(제목·전제·행동·결과·단계)에 그 경로가 그대로 적혀 있는가 — 그런 주소만 링크 없이 열 수 있다. */
export function criterionNamesPath(criterionText: string, url: string): boolean {
  let path = "";
  try {
    path = new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
  return path.length >= 2 && (criterionText ?? "").includes(path);
}

/** 같은 출처일 때만 절대 주소로. 다른 출처·javascript:·mailto: 등은 null. */
export function resolveSameOrigin(pathOrUrl: string, origin: string): string | null {
  if (!pathOrUrl) return null;
  try {
    const base = new URL(origin);
    const u = new URL(pathOrUrl, base.origin + "/");
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin === base.origin ? u.toString() : null;
  } catch {
    return null;
  }
}

/** 행동을 사람이 읽는 한 줄로(리포트·기록). 값은 그대로 보이므로 호출 전에 비밀을 가린다. */
export function describeAction(a: AgentAction, locale: ReportLocale = "ko"): string {
  const en = locale === "en";
  const tgt = (t: ActionTarget) => t.name ?? t.label ?? t.text ?? t.placeholder ?? "?";
  switch (a.type) {
    case "click": return en ? `click "${tgt(a.target)}"` : `"${tgt(a.target)}" 누르기`;
    case "fill": return en ? `type "${a.value}" into "${tgt(a.target)}"` : `"${tgt(a.target)}"에 "${a.value}" 입력`;
    case "select": return en ? `choose "${a.value}" in "${tgt(a.target)}"` : `"${tgt(a.target)}"에서 "${a.value}" 고르기`;
    case "press": return en ? `press ${a.key}` : `${a.key} 키 누르기`;
    case "goto": return en ? `open ${a.path}` : `${a.path} 열기`;
    case "reload": return en ? "reload the page" : "새로고침";
    case "back": return en ? "go back" : "뒤로 가기";
    case "new_session": return en ? "open the site as a different visitor (new browser)" : "다른 손님처럼 새 브라우저로 열기";
    case "set_clock": return en ? `set the clock to ${a.iso}` : `시계를 ${a.iso}로 맞추기`;
    case "wait": return en ? `wait ${a.ms}ms` : `${a.ms}ms 기다리기`;
    case "login": return en ? "sign in with the test account" : "시험 계정으로 로그인";
    case "probe_storage": return en ? "check where the data was saved (server vs this browser only)" : "저장된 곳 확인(서버인지 이 브라우저에만인지)";
    case "judge": return en ? `judge: ${a.verdict}` : `판정: ${a.verdict}`;
  }
}

// ─── 증거 접지 ──────────────────────────────────────────────────────────────────

function norm(s: string): string {
  return s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 인용이 관찰 기록 안에 (공백·대소문자 무시) 그대로 있는가. 2자 미만 인용은 근거가 아니다. */
export function isGrounded(quote: string, corpus: string): boolean {
  const q = norm(quote ?? "");
  if (q.length < 2) return false;
  return norm(corpus ?? "").includes(q);
}

export type LoginGate = "password" | "oauth" | "sms" | null;

/**
 * 판정 최종화 — LLM의 judge를 그대로 믿지 않는다:
 *   1) pass·fail은 인용이 관찰 기록에 있어야 한다. 없으면 not_verified(evidence_missing).
 *   2) 로그인 벽 앞에서의 fail은 앱 고장이 아니라 "못 들어감"이다 → not_verified(사유별).
 */
export function finalizeJudge(
  judge: Extract<AgentAction, { type: "judge" }>,
  ctx: { corpus: string; loginGate: LoginGate; hasCredentials: boolean; locale: ReportLocale; onGuessedAddress?: boolean },
): { status: AcStatus; reason: string; reasonCode?: AcReasonCode; evidence: string[]; scope?: "public" } {
  const en = ctx.locale === "en";
  const gateReason = gateNotVerified(ctx.loginGate, ctx.hasCredentials, ctx.locale);
  if (judge.verdict === "fail" && gateReason) return { status: "not_verified", ...gateReason, evidence: [] };
  // 앱에 링크가 없는 주소를 짐작해 열었는데 "없음"이 나온 것은 앱의 고장이 아니다(벤치마크 #1 로컬 실측에서 발견:
  // 지어낸 /result 주소의 404를 근거로 '안 됨'이라 했다).
  if (judge.verdict === "fail" && ctx.onGuessedAddress) {
    return { status: "not_verified", reason: reasonText("guessed_address", ctx.locale), reasonCode: "guessed_address", evidence: [] };
  }
  if (judge.verdict === "not_verified") {
    const code = judge.reasonCode ?? (gateReason?.reasonCode);
    return {
      status: "not_verified",
      reason: code ? reasonText(code, ctx.locale) : judge.reason,
      ...(code ? { reasonCode: code } : {}),
      evidence: [],
    };
  }
  if (!isGrounded(judge.evidenceQuote, ctx.corpus)) {
    return {
      status: "not_verified",
      reason: en
        ? "The checker's conclusion could not be tied to anything actually seen on the screen, so it is not counted."
        : "판단의 근거를 실제 화면에서 찾지 못해 결과로 치지 않았어요.",
      reasonCode: "evidence_missing",
      evidence: [],
    };
  }
  return {
    status: judge.verdict,
    reason: judge.reason,
    evidence: [judge.evidenceQuote],
    ...(judge.verdict === "pass" && judge.scope === "public" ? { scope: "public" as const } : {}),
  };
}

function gateNotVerified(gate: LoginGate, hasCredentials: boolean, locale: ReportLocale): { reason: string; reasonCode: AcReasonCode } | null {
  if (gate === "oauth") return { reasonCode: "oauth_unsupported", reason: reasonText("oauth_unsupported", locale) };
  if (gate === "sms") return { reasonCode: "sms_unsupported", reason: reasonText("sms_unsupported", locale) };
  if (gate === "password" && !hasCredentials) return { reasonCode: "login_required", reason: reasonText("login_required", locale) };
  return null;
}

const REASON_TEXT: Record<ReportLocale, Record<AcReasonCode, string>> = {
  ko: {
    login_required: "로그인 필요 — 시험 계정을 주시면 들어가서 확인해요",
    login_failed: "주신 시험 계정으로 로그인하지 못했어요 — 아이디·비밀번호를 확인해 주세요",
    oauth_unsupported: "카카오·구글 로그인은 아직 직접 들어갈 수 없어요 — 다음 단계에서 직접 로그인한 화면을 넘겨받는 방식으로 열어요",
    sms_unsupported: "문자 인증이 필요한 로그인은 아직 들어갈 수 없어요",
    api_key_required: "이 기능은 사용자의 API 키를 넣어야 동작해서, 키 없이 확인할 수 없었어요",
    unsafe_action: "결제·삭제·발송처럼 되돌릴 수 없는 동작이 필요해서 누르지 않았어요",
    budget: "시간·횟수 한도 안에 확인을 끝내지 못했어요",
    evidence_missing: "판단의 근거를 실제 화면에서 찾지 못해 결과로 치지 않았어요",
    app_missing: "앱 첫 화면이 열리지 않아 확인할 수 없었어요",
    not_reached: "정해진 단계 안에 이 기준을 확인할 화면까지 가지 못했어요",
    agent_error: "확인 도중 오류가 나서 끝까지 보지 못했어요",
    guessed_address: "앱에 연결되지 않은 주소를 짐작해 열어 본 결과라 고장으로 치지 않았어요",
    judge_disagreed: "두 번 따져 본 판단이 서로 달라서 결과로 치지 않았어요",
    write_not_allowed: "시험 데이터를 만들어도 된다는 동의가 없어 입력·제출은 하지 않았어요 — 확인 요청에서 동의해 주시면 끝까지 해 봐요",
    fail_not_reproduced: "처음엔 안 되는 것처럼 보였지만 새 브라우저에서 꼼꼼히 다시 해 보니 같은 실패가 나오지 않아 고장으로 치지 않았어요",
    input_rejected: "앱이 우리가 넣은 시험 입력의 형식을 계속 받지 않아 이 단계를 끝내지 못했어요 — 고장으로 치지 않았어요",
    ui_interpretation: "화면 구성(단계 순서·입력칸 위치 등)에 대한 해석이라 고장으로 치지 않았어요 — 결과를 얻을 수 없는 경우만 고장으로 봐요",
    precondition_not_met: "이 기준의 전제(예: 예약 1건이 미리 있어야 함)를 이번 확인에서 만들지 못해 확인하지 않았어요 — 고장으로 치지 않아요",
    setup_not_consented: "테스트 데이터 생성 미동의 — 이 기준의 전제(예약 1건)를 만들 수 없어 확인하지 않았어요. 동의해 주시면 끝까지 해 봐요",
    setup_skipped_budget: "이 기준의 전제(예약 1건)를 만들면 확인이 끝난 뒤 지울 여유가 없어서, 만들지 않고 확인하지 않았어요 — 치울 수 없는 것은 만들지 않아요",
    precondition_blocked_by_defect: "앱의 핵심 일(예약 만들기)이 되지 않아 이 기준의 전제를 만들 수 없었어요 — 핵심 일을 고치면 다시 확인할 수 있어요",
    clock_shifted: "확인하려고 기기 시계를 다른 시각으로 옮긴 뒤에 본 결과라, 지금 시각에서도 된다고 말할 수 없어요",
    own_record_not_seen: "이번 확인이 만든 기록을 화면에서 찾지 못해, 보인 목록이 이번 기록 때문인지 알 수 없어요",
  },
  en: {
    login_required: "Sign-in needed — give us a test account and we'll check behind the login",
    login_failed: "We couldn't sign in with the test account you gave — please check the ID and password",
    oauth_unsupported: "We can't sign in through Kakao/Google yet — next phase: you sign in yourself and hand the session over",
    sms_unsupported: "Sign-ins that need a text-message code are not supported yet",
    api_key_required: "This feature needs the user's own API key, so it couldn't be checked without one",
    unsafe_action: "It needed an action that can't be undone (payment, delete, send), so we didn't press it",
    budget: "We ran out of time/attempts before finishing this check",
    evidence_missing: "The conclusion couldn't be tied to anything actually seen on screen, so it isn't counted",
    app_missing: "The app's first screen didn't open, so this couldn't be checked",
    not_reached: "We couldn't reach the screen needed for this check within the step limit",
    agent_error: "An error interrupted the check before it finished",
    guessed_address: "That result came from an address we guessed (not linked from the app), so it isn't counted as a defect",
    judge_disagreed: "A second, independent review disagreed with the result, so it isn't counted",
    write_not_allowed: "You didn't allow test data, so we didn't type or submit anything — allow it in the check request and we'll go all the way",
    fail_not_reproduced: "A first attempt looked broken, but repeating it carefully in a fresh browser did not reproduce the failure — so we don't call it a defect",
    input_rejected: "The app kept rejecting our test input format, so we couldn't complete this step — not counted as a defect",
    ui_interpretation: "That was a reading of the screen layout (step order, where fields appear), not a defect — only an outcome the user can't get counts as broken",
    precondition_not_met: "This criterion assumes something already exists (e.g. one booking) and we couldn't create it in this check, so it wasn't checked — not counted as a defect",
    setup_not_consented: "Test data not allowed — we couldn't create what this criterion assumes (one booking), so it wasn't checked. Allow test data and we'll go all the way",
    setup_skipped_budget: "Creating what this criterion assumes (one booking) would leave no room to clean it up afterwards, so we didn't create it and didn't check — we don't create what we can't clean up",
    precondition_blocked_by_defect: "The app's core task (making a booking) doesn't work, so we couldn't create what this criterion assumes — fix the core task and it can be checked",
    clock_shifted: "This was seen after moving the device clock to another time, so it doesn't show the app works at the current time",
    own_record_not_seen: "We couldn't find the record this check created on screen, so the list we saw may not reflect this check",
  },
};

export function reasonText(code: AcReasonCode, locale: ReportLocale = "ko"): string {
  return REASON_TEXT[locale === "en" ? "en" : "ko"][code];
}

/** 화면에서 보이는 단서로 로그인 벽의 종류를 고른다(비밀번호 칸 > 문자 인증 > 소셜 로그인만). */
export function detectLoginGate(o: { hasPasswordField: boolean; text: string }): LoginGate {
  const t = o.text ?? "";
  if (/인증\s*번호|인증\s*코드|verification code|sms code|one[- ]time code/i.test(t) && !o.hasPasswordField) return "sms";
  if (o.hasPasswordField) return "password";
  if (/(카카오|kakao|구글|google|네이버|naver|apple|github)\s*(로|으로)?\s*(로그인|계속|시작|sign in|log in|continue)/i.test(t)
    || /(sign in|log in|continue) with (google|kakao|apple|github|naver)/i.test(t)) return "oauth";
  return null;
}

// ─── 비밀 가림 ──────────────────────────────────────────────────────────────────

export const REDACTED = "[REDACTED]";
/** 이보다 짧은 값은 가림 대상으로 쓰지 않는다(한 글자 비밀번호가 본문 전체를 지우는 일을 막는다 — 라우트가 최소 길이를 강제). */
export const MIN_SECRET_LENGTH = 3;

/** 문자열 안의 비밀(원문·URL 인코딩)을 모두 가린다. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const s of secrets) {
    if (typeof s !== "string" || s.length < MIN_SECRET_LENGTH) continue;
    for (const variant of new Set([s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)])) {
      if (variant) out = out.split(variant).join(REDACTED);
    }
  }
  return out;
}

/** 객체 전체(리포트·콜백 본문)를 깊이 가린다. 키는 건드리지 않는다. */
export function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (!secrets.some((s) => typeof s === "string" && s.length >= MIN_SECRET_LENGTH)) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactSecrets(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

// ─── 사이트 점검(화면·버튼) ────────────────────────────────────────────────────

const SKIP_LINK = /^(mailto:|tel:|javascript:|data:|blob:)/i;
const FILE_EXT = /\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|mp3|csv|xlsx?|docx?|hwp)$/i;

/**
 * 점검할 화면 목록 — 같은 출처 링크만, 해시 무시·중복 제거, 파일 다운로드 제외, 위험한 이름(로그아웃·삭제…) 제외,
 * 시작 화면 포함 상한 `cap`.
 */
export function discoverSweepTargets(
  start: string,
  links: ReadonlyArray<{ href: string; text?: string }>,
  cap: number = SWEEP_MAX_SCREENS,
  isSafeText: (t: string) => boolean = () => true,
): { targets: string[]; truncated: boolean } {
  const seen = new Set<string>();
  const out: string[] = [];
  const key = (u: string) => {
    const x = new URL(u);
    x.hash = "";
    return x.toString();
  };
  const startAbs = resolveSameOrigin(start, start);
  if (startAbs) {
    seen.add(key(startAbs));
    out.push(key(startAbs));
  }
  let truncated = false;
  for (const l of links) {
    if (!l || typeof l.href !== "string" || SKIP_LINK.test(l.href.trim())) continue;
    const abs = resolveSameOrigin(l.href.trim(), start);
    if (!abs) continue;
    const k = key(abs);
    if (seen.has(k) || FILE_EXT.test(new URL(k).pathname)) continue;
    const label = (l.text ?? "").trim();
    if (label && !isSafeText(label)) continue;
    if (/logout|signout|sign-out|log-out|delete|remove/i.test(new URL(k).pathname)) continue;
    seen.add(k);
    if (out.length >= cap) {
      truncated = true;
      continue;
    }
    out.push(k);
  }
  return { targets: out, truncated };
}

/** 한 화면에서 누를 버튼 — 안전한 것만, 점검 전체에서 같은 이름은 한 번, 화면당·전체 상한. */
export function selectSweepButtons(
  labels: readonly string[],
  opts: { alreadyClicked: ReadonlySet<string>; remaining: number; perScreen?: number; isSafeText: (t: string) => boolean },
): { click: string[]; skippedUnsafe: string[] } {
  const per = Math.min(opts.perScreen ?? SWEEP_MAX_BUTTONS_PER_SCREEN, Math.max(0, opts.remaining));
  const click: string[] = [];
  const skippedUnsafe: string[] = [];
  const local = new Set<string>();
  for (const raw of labels) {
    const label = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!label || local.has(label) || opts.alreadyClicked.has(label)) continue;
    local.add(label);
    if (!opts.isSafeText(label)) {
      skippedUnsafe.push(label);
      continue;
    }
    if (click.length < per) click.push(label);
  }
  return { click, skippedUnsafe };
}

const ERROR_TEXT_RE =
  /(application error|something went wrong|unhandled (runtime )?error|internal server error|cannot (get|post) \/|this page could not be found|page not found|404 not found|오류가 발생했|문제가 발생했|페이지를 찾을 수 없)/i;

/** 화면 하나의 판정(상태 코드·빈 화면·오류 문구·새 크래시). */
/** 화면이 "열렸다"고 볼 최소 글자 수(공백 제외) — 이만큼 내용이 보이면 스크립트 오류가 있어도 열리지 않는 화면은 아니다. */
export const SCREEN_CONTENT_MIN_CHARS = 80;

export function classifyScreen(o: { status: number | null; bodyText: string; newCrashes: number; errorSample?: string }): Pick<SweepScreen, "ok" | "problem" | "detail"> {
  if (o.status !== null && o.status >= 400 && o.status !== 401 && o.status !== 403 && o.status !== 407) {
    return { ok: false, problem: "http_error", detail: `HTTP ${o.status}` };
  }
  const m = ERROR_TEXT_RE.exec(o.bodyText ?? "");
  if (m) return { ok: false, problem: "error_text", detail: m[0] };
  if (o.newCrashes > 0) {
    const detail = `${o.newCrashes} uncaught error(s)${o.errorSample ? `: ${o.errorSample.slice(0, 160)}` : ""}`;
    // (2026-12-05 Tribo 실측) 장바구니에 담은 뒤의 상품 화면 9개가 "열리지 않는 화면"으로 실렸다 — 실제로는 화면이 열리고
    // 상품·가격·버튼이 다 보였고, 스크립트 오류(React 418 + TypeError)만 났다. 오류는 사실이지만 "열리지 않는다"는 틀린 말이다.
    // 내용이 보이면 열린 화면으로 두고(ok) 오류는 따로 적는다. 내용이 거의 없으면 종전대로 크래시.
    if ((o.bodyText ?? "").replace(/\s+/g, "").length >= SCREEN_CONTENT_MIN_CHARS) return { ok: true, problem: "script_error", detail };
    return { ok: false, problem: "crash", detail };
  }
  if ((o.bodyText ?? "").replace(/\s+/g, "").length < 5) return { ok: false, problem: "blank" };
  return { ok: true };
}

// ─── 판정 사다리 ────────────────────────────────────────────────────────────────

export interface AgentSignals {
  pageNotFound?: boolean;
  missingIndexFile?: boolean;
  loadStatus?: number | null;
  outputLanguageMismatch?: { found: string; sample: string } | null;
  needsUserCredential?: { sample: string } | null;
  /** 첫 화면 로드에서 관찰한 앱/백엔드 실패(잡음 제외). */
  networkFailures?: string[];
}

/** 보기만 모드로 돈 확인의 안내 — 입력·제출을 하지 않았다는 사실만 말한다. 로그인 상태에서 쓰기 요청을 끊었으면 그것도. */
export function viewOnlyNote(writeBlocked: boolean, locale: "ko" | "en"): string {
  if (locale === "en") {
    return writeBlocked
      ? "This was a look-only check: we did not type or submit anything, and requests that would change data on your server were blocked while signed in."
      : "This was a look-only check: we did not type or submit anything in your app.";
  }
  return writeBlocked
    ? "보기만 한 확인이에요: 아무것도 입력·제출하지 않았고, 로그인한 동안 서버의 기록을 바꾸는 요청은 막아 두었어요."
    : "보기만 한 확인이에요: 앱에 아무것도 입력·제출하지 않았어요.";
}

export function sweepBreakage(s: SweepResult | null | undefined): { screens: SweepScreen[]; scriptErrors: SweepScreen[]; buttonErrors: SweepButton[]; noReaction: SweepButton[] } {
  return {
    screens: (s?.screens ?? []).filter((x) => !x.ok),
    // 열리지만 스크립트 오류가 난 화면 — 판정에는 쓰지 않고 리포트에 한 건으로 묶어 적는다.
    scriptErrors: (s?.screens ?? []).filter((x) => x.ok && x.problem === "script_error"),
    buttonErrors: (s?.buttons ?? []).filter((b) => b.outcome === "error"),
    noReaction: (s?.buttons ?? []).filter((b) => b.outcome === "no_reaction"),
  };
}

export function decideAgentVerdict(input: {
  acs: readonly AgentAc[];
  results: readonly AcResult[];
  sweep?: SweepResult | null;
  signals?: AgentSignals;
}): { decision: "Ready" | "Conditionally Ready" | "Needs Fix" | "Not Verified"; works: boolean | null; basis: string } {
  if (input.signals?.pageNotFound) return { decision: "Needs Fix", works: false, basis: "app_missing" };
  const byId = new Map(input.results.map((r) => [r.id, r]));
  const must = input.acs.filter((a) => a.priority === "must");
  if (must.some((a) => byId.get(a.id)?.status === "fail")) return { decision: "Needs Fix", works: false, basis: "must_failed" };
  const br = sweepBreakage(input.sweep);
  if (br.screens.length > 0 || br.buttonErrors.length > 0) return { decision: "Needs Fix", works: false, basis: "sweep_broken" };
  if (must.length > 0 && must.every((a) => byId.get(a.id)?.status === "pass")) {
    // "작동한다"는 화면에 무엇이 **보인다**로는 말할 수 없다: 적어도 하나의 must가 핵심 일을 실제로 해서 앱 상태를
    // 바꾸고(입력→제출), 그 결과가 남는지·보여야 할 곳에 보이는지까지 확인했어야 한다(벤치마크 #1 run-1 반대 판정).
    const coreExercised = must.some((a) => {
      const e = byId.get(a.id)?.exercised;
      return e?.stateChange === true && e.verified === true;
    });
    if (!coreExercised) return { decision: "Not Verified", works: null, basis: "core_goal_not_exercised" };
    // (3) 공개 범위만 통과한 must가 있으면 "정상 작동"이 아니라 "문제를 찾지 못했어요 — 로그인 뒤는 못 봄".
    if (must.some((a) => byId.get(a.id)?.scope === "public")) return { decision: "Conditionally Ready", works: true, basis: "public_scope_only" };
    return must.every((a) => a.confirmed)
      ? { decision: "Ready", works: true, basis: "all_must_passed_confirmed" }
      : { decision: "Conditionally Ready", works: true, basis: "all_must_passed_inferred" };
  }
  // (2026-12-05 실앱 7개 실측) 사용자가 확정한 기준이 전부 기준대로였는데도, 보기만 모드라 기본 기준(CORE-1: 핵심 일을 끝까지 해 보기)을
  // 못 해 봤다는 이유로 문제없는 앱 4개가 전부 "확인 못 했어요"가 됐다. 확인한 것을 확인했다고 말한다 — 단 "작동한다"는 아니다
  // (works는 null, 문장도 해 보지 않은 것을 밝힌다). 조건은 좁다: 사용자가 확정한 must가 하나 이상이고 전부 pass,
  // 나머지 must(CORE-1 등)가 못 본 이유는 **동의가 없어 입력을 안 한 것**뿐일 때.
  const userMust = must.filter((a) => a.id !== CORE_OUTCOME_AC_ID && a.confirmed);
  const otherMust = must.filter((a) => !userMust.includes(a));
  if (
    userMust.length > 0 &&
    userMust.every((a) => byId.get(a.id)?.status === "pass") &&
    otherMust.every((a) => {
      const r = byId.get(a.id);
      return r?.status === "pass" || (r?.status === "not_verified" && r.reasonCode === "write_not_allowed");
    })
  ) {
    return { decision: "Conditionally Ready", works: null, basis: "confirmed_passed_view_only" };
  }
  return { decision: "Not Verified", works: null, basis: must.length === 0 ? "no_must_criteria" : "must_not_verified" };
}

// ─── 리포트 ─────────────────────────────────────────────────────────────────────

export interface AgentAcRow {
  id: string;
  title: string;
  priority: AcPriority;
  confirmed: boolean;
  then: string;
  status: AcStatus;
  reason: string;
  reasonCode?: AcReasonCode;
  evidence: string[];
  actions?: string[];
  screenshot?: string;
  exercised?: { stateChange: boolean; verified: boolean };
  scope?: "public";
  clockVariant?: { iso: string; status: AcStatus };
}

export interface AgentReportExtras {
  engine: "agent";
  acTable: AgentAcRow[];
  acSummary: { total: number; pass: number; fail: number; notVerified: number; mustTotal: number; mustPass: number };
  sweep: {
    screensChecked: number;
    screensBroken: number;
    buttonsChecked: number;
    buttonsNoReaction: number;
    buttonErrors: number;
    buttonsSkippedUnsafe: number;
    truncated: SweepResult["truncated"];
    /** C10: 휴대폰 폭에서 가로로 넘친 화면. */
    mobileOverflow: Array<{ url: string; overflowPx: number }>;
    mobileChecked: number;
    problems: Array<{ kind: "screen" | "button"; where: string; label?: string; problem: string; detail?: string }>;
  } | null;
  /** 재검수가 **같은 기준**으로 돌도록 AC 정의를 함께 남긴다. */
  agent: {
    acs: AgentAc[];
    acSource: AcSource;
    acSourceLabel: string;
    loginDepth: "L1" | "L3";
    loginMethod: LoginMethod;
    basis: string;
    builder: Builder;
    defects: Array<{ acId: string; priority: AcPriority; status: AcStatus; defectClass: DefectClass }>;
  };
}

export type LoginMethod = "none" | "signup" | "credentials" | "handover";

export type AgentReport = NonDevReport & AgentReportExtras;

export interface AgentReportInput {
  targetUrl: string;
  intent: string;
  acs: AgentAc[];
  acSource: AcSource;
  results: AcResult[];
  sweep: SweepResult | null;
  signals: AgentSignals;
  loginDepth: "L1" | "L3";
  loginMethod: LoginMethod;
  partial?: boolean;
  /** 첫 화면 HTML 일부(빌더 지문용). 저장하지 않는다. */
  firstHtml?: string;
}

const RSTR = {
  ko: {
    title: "앱 확인 결과 (수용 기준별)",
    oneLine: {
      Ready: (n: number) => `확인하신 핵심 기준 ${n}개를 실제로 해 봤고 모두 통과했어요.`,
      "Conditionally Ready": (n: number) => `핵심 기준 ${n}개를 실제로 해 봤고 모두 통과했어요. 다만 기준을 아직 확인받지 않았어요.`,
      mustFailed: (n: number) => `핵심 기준 ${n}개가 실제로 해 보니 되지 않았어요.`,
      sweep: "기준은 통과했거나 확인 전이지만, 열리지 않는 화면이나 오류가 나는 버튼이 있어요.",
      appMissing: "앱 첫 화면이 열리지 않아요.",
      notVerified: (n: number) => `핵심 기준 중 ${n}개를 확인하지 못해 아직 "작동한다"고 말할 수 없어요.`,
      inferredPassed: (n: number) => `앱을 보고 추정한 기준 ${n}개는 확인해 보니 문제가 없었어요. 다만 '꼭 되어야 하는 것'으로 확정하신 기준이 없어서 된다·안 된다는 판정하지 않았어요 — '맞나요?'에서 체크하시면 그 기준으로 판단해 드려요.`,
      noMust: "꼭 되어야 하는 것으로 체크하신 항목이 없어서, 핵심 기능이 된다·안 된다를 판단하지 않았어요. '맞나요?'에서 꼭 되어야 하는 것에 체크하시면 그 기준으로 판단해 드려요.",
      publicOnly: "로그인 없이 할 수 있는 핵심 일은 실제로 해 봤고 문제를 찾지 못했어요. 로그인 뒤 화면은 확인하지 못했어요 — 시험 계정을 주시면 들어가서 확인해요.",
      viewOnlyPassed: (n: number) => `확정하신 기준 ${n}개는 모두 기준대로였고 문제를 찾지 못했어요. 다만 입력·제출이 필요한 일은 해 보지 않았어요(시험 데이터 동의 없음) — 그 부분까지 확인한 것은 아니에요.`,
      notExercised: "보이는 것은 기준대로였지만, 핵심 일을 실제로 끝까지 해 보고 결과가 남는지까지는 확인하지 못해 아직 '작동한다'고 말할 수 없어요.",
    },
    acFailWhat: (t: string) => `기준이 지켜지지 않아요: ${t}`,
    acFailWhy: (r: string) => `실제로 해 보니: ${r}`,
    acFailHow: (then: string) => `이렇게 되어야 해요: ${then}`,
    screenWhat: (u: string) => `열리지 않거나 오류가 나는 화면이 있어요 (${u})`,
    screenWhy: (p: string) => `화면 점검에서 관찰: ${p}`,
    screenHow: "이 화면이 정상적으로 열리고 내용이 보이게 고쳐 주세요.",
    scriptErrWhat: (n: number) => `화면은 열리지만 내부 오류가 나는 화면이 ${n}개 있어요`,
    scriptErrWhy: (urls: string, detail: string) => `화면과 내용은 보였지만, 열 때 스크립트 오류가 났어요(${detail}). 지금 눈에 띄는 고장은 아니어도 일부 버튼이 먹지 않거나 내용이 어긋나는 원인이 될 수 있어요. 해당 화면: ${urls}`,
    scriptErrHow: "앱을 만든 AI에게 위 오류 문구와 화면 주소를 그대로 주고 '이 화면을 열 때 나는 오류를 없애 줘'라고 전하세요.",
    buttonWhat: (l: string) => `누르면 오류가 나는 버튼이 있어요 ("${l}")`,
    buttonWhy: (d: string) => `버튼 점검에서 관찰: ${d}`,
    buttonHow: "이 버튼을 눌렀을 때 오류 없이 원래 하려던 일이 되게 고쳐 주세요.",
    noReactionNote: (n: number) => `눌러도 반응이 없는 버튼 ${n}개가 있었어요(장식용일 수도 있어 판정에는 넣지 않았어요).`,
    notVerifiedNote: (id: string, r: string) => `${id} 확인 못 함 — ${r}`,
    unconfirmedFailNote: (t: string, r: string) => `확인받지 않은 기준 "${t}"에서 본 것(고칠 것에 넣지 않음): ${r}`,
    inferredNote: "이번 기준은 앱을 보고 추정한 것이에요. 기준을 확인해 주시면 다음 확인부터 그 기준으로 봐요.",
    partialNote: "시간 안에 다 확인하지 못해 여기까지 본 내용만 담았어요.",
    mobileNote: (n: number) => `휴대폰 화면에서 가로로 밀어야 보이는 화면이 ${n}개 있어요.`,
    loginNote: {
      none: "로그인 뒤 화면은 보지 않았어요.",
      signup: "일회용 계정으로 가입해 로그인 뒤까지 확인했어요.",
      credentials: "주신 시험 계정으로 로그인해 확인했어요.",
      handover: "직접 로그인해 넘겨주신 화면으로 로그인 뒤까지 확인했어요.",
    },
    documentDiff: "기획서(문서)에 적힌 대로 동작하지 않는 곳이 있어요 — 생각하신 것과 달라요.",
    basis: (label: string) => `이렇게 이해하고 검사했어요: ${label}`,
    next: {
      fix: "아래 '고칠 것'을 만든 도구(빌더)에 그대로 붙여 넣어 고친 뒤, 다시 확인을 눌러 주세요. 같은 기준으로 다시 봐요.",
      verify: "확인 못 한 기준의 이유를 해결하면(예: 시험 계정 제공) 다음 확인에서 볼 수 있어요.",
      ok: "직접 한 번 써 보시고 생각한 대로인지 알려 주세요.",
    },
  },
  en: {
    title: "App check result (by acceptance criterion)",
    oneLine: {
      Ready: (n: number) => `We actually performed all ${n} core criteria you confirmed, and every one passed.`,
      "Conditionally Ready": (n: number) => `We actually performed ${n} core criteria and all passed — but the criteria haven't been confirmed by you yet.`,
      mustFailed: (n: number) => `${n} core criteria did not work when we actually tried them.`,
      sweep: "The criteria passed or weren't verified, but some screens don't open or some buttons throw errors.",
      appMissing: "The app's first screen does not open.",
      notVerified: (n: number) => `We couldn't verify ${n} core criteria, so we can't say it works yet.`,
      inferredPassed: (n: number) => `The ${n} criteria we inferred from your app showed no problem. But you haven't confirmed any as must-work, so we did not judge whether it works — check them in 'Is this right?' and we'll judge against those.`,
      noMust: "You didn't check anything as must-work, so we didn't judge whether the core works or is broken. Check the things that must work in 'Is this right?' and we'll judge against them.",
      publicOnly: "We performed the main job that works without signing in and found no problem. Screens behind sign-in were not checked — give us a test account and we'll check them.",
      viewOnlyPassed: (n: number) => `All ${n} criteria you confirmed matched and we found no problem. We did not do anything that needs typing or submitting (no test-data consent), so that part is not confirmed.`,
      notExercised: "What's on screen matched, but we couldn't complete the app's main job end to end and confirm the result stays — so we can't say it works yet.",
    },
    acFailWhat: (t: string) => `Criterion not met: ${t}`,
    acFailWhy: (r: string) => `When we tried it: ${r}`,
    acFailHow: (then: string) => `It should: ${then}`,
    screenWhat: (u: string) => `A screen doesn't open or shows an error (${u})`,
    screenWhy: (p: string) => `Screen check observed: ${p}`,
    screenHow: "Make this screen open normally and show its content.",
    scriptErrWhat: (n: number) => `${n} screen(s) open but throw an internal error`,
    scriptErrWhy: (urls: string, detail: string) => `The screen and its content appeared, but a script error was thrown while opening it (${detail}). Nothing may look broken right now, but it can cause dead buttons or mismatched content. Screens: ${urls}`,
    scriptErrHow: "Give the AI that built the app the error text and the screen addresses above and ask it to remove the error thrown when these screens open.",
    buttonWhat: (l: string) => `A button throws an error when pressed ("${l}")`,
    buttonWhy: (d: string) => `Button check observed: ${d}`,
    buttonHow: "Make this button do what it's meant to without an error.",
    noReactionNote: (n: number) => `${n} button(s) did nothing when pressed (they may be decorative, so they don't affect the verdict).`,
    notVerifiedNote: (id: string, r: string) => `${id} not verified — ${r}`,
    unconfirmedFailNote: (t: string, r: string) => `Seen under the unconfirmed criterion "${t}" (not added to fixes): ${r}`,
    inferredNote: "These criteria were inferred from the app. Confirm them and the next check will use them as the standard.",
    partialNote: "We ran out of time, so this covers only what was checked so far.",
    mobileNote: (n: number) => `${n} screen(s) need sideways scrolling on a phone.`,
    loginNote: {
      none: "Screens behind sign-in were not checked.",
      signup: "We signed up with a disposable account and checked behind the login.",
      credentials: "We signed in with the test account you gave and checked.",
      handover: "You signed in yourself and handed the session over; we checked behind the login with it.",
    },
    documentDiff: "Some things don't behave the way your plan document says — it differs from what you had in mind.",
    basis: (label: string) => `How we understood and checked it: ${label}`,
    next: {
      fix: "Paste the 'what to fix' below into the builder you used, then press check again — we'll re-check against the same criteria.",
      verify: "Resolve the reason for each unverified criterion (e.g. give a test account) and the next check can cover it.",
      ok: "Try it once yourself and tell us whether it's what you had in mind.",
    },
  },
} as const;

/** #594 신호 → 기존 classifyFindings 그대로(같은 문구·같은 코드). 에이전트 엔진은 신호만 빌려 쓴다. */
const SIGNAL_CODES = new Set(["page_not_found", "missing_index_file", "output_language_mismatch", "needs_user_credential", "dns_unresolved", "network_5xx"]);

function signalFindings(input: AgentReportInput, decision: string, locale: ReportLocale): NonDevFinding[] {
  const v: VisualCheckInput = {
    targetUrl: input.targetUrl,
    intentAnchor: input.intent,
    loadStatus: input.signals.loadStatus ?? null,
    primaryActionFound: true,
    interacted: true,
    routeAfterClick: null,
    routeChanged: false,
    consoleErrors: [],
    networkFailures: input.signals.networkFailures ?? [],
    decision,
    ...(input.signals.pageNotFound ? { pageNotFound: true } : {}),
    ...(input.signals.missingIndexFile ? { missingIndexFile: true } : {}),
    ...(input.signals.outputLanguageMismatch ? { outputLanguageMismatch: input.signals.outputLanguageMismatch } : {}),
    ...(input.signals.needsUserCredential ? { needsUserCredential: input.signals.needsUserCredential } : {}),
  };
  return classifyFindings(v, locale).filter((f) => f.code !== undefined && SIGNAL_CODES.has(f.code));
}

export function buildAgentReport(input: AgentReportInput, locale: ReportLocale = "ko"): AgentReport {
  const L: ReportLocale = locale === "en" ? "en" : "ko";
  const s = RSTR[L];
  const v = decideAgentVerdict({ acs: input.acs, results: input.results, sweep: input.sweep, signals: input.signals });
  const byId = new Map(input.results.map((r) => [r.id, r]));
  const acTable: AgentAcRow[] = input.acs.map((a) => {
    const r = byId.get(a.id);
    const row: AgentAcRow = {
      id: a.id,
      title: a.title,
      priority: a.priority,
      confirmed: a.confirmed,
      then: a.then,
      status: r?.status ?? "not_verified",
      reason: r?.reason ?? reasonText(input.signals.pageNotFound ? "app_missing" : "budget", L),
      evidence: r?.evidence ?? [],
    };
    const code = r?.reasonCode ?? (r ? undefined : input.signals.pageNotFound ? "app_missing" : "budget");
    if (code) row.reasonCode = code;
    if (r?.actions?.length) row.actions = r.actions.slice(0, 20);
    if (r?.screenshot) row.screenshot = r.screenshot;
    if (r?.exercised) row.exercised = r.exercised;
    if (r?.scope) row.scope = r.scope;
    if (r?.clockVariant) row.clockVariant = r.clockVariant;
    return row;
  });
  const must = acTable.filter((r) => r.priority === "must");
  const acSummary = {
    total: acTable.length,
    pass: acTable.filter((r) => r.status === "pass").length,
    fail: acTable.filter((r) => r.status === "fail").length,
    notVerified: acTable.filter((r) => r.status === "not_verified").length,
    mustTotal: must.length,
    mustPass: must.filter((r) => r.status === "pass").length,
  };

  // 고칠 것 = 실제로 관찰된 실패만: 실패한 AC(must high · 나머지 medium) + 화면/버튼 고장 + #594 신호.
  // 확인받지 않은 should/could 기준의 실패는 "고칠 것"이 아니라 노트다 — 사용자가 원한다고 말한 적 없는 기준으로 일감을
  // 만들지 않는다(벤치마크 #1 로컬 실측: 추정 기준 "처리 상태 표시"가 고침 지시에 들어갔다).
  const actionable = (r: AgentAcRow) => r.confirmed || r.priority === "must";
  const findings: NonDevFinding[] = [];
  for (const r of acTable) {
    if (r.status !== "fail" || !actionable(r)) continue;
    findings.push({
      severity: r.priority === "must" ? "high" : "medium",
      code: "ac_broken",
      what: s.acFailWhat(r.title),
      why: s.acFailWhy(r.reason),
      how: s.acFailHow(r.then),
      evidence: [r.id, ...r.evidence].join(" | ").slice(0, 600),
    });
  }
  const br = sweepBreakage(input.sweep);
  for (const sc of br.screens.slice(0, 10)) {
    findings.push({ severity: "high", code: "broken_route", what: s.screenWhat(sc.url), why: s.screenWhy(sc.detail ?? sc.problem ?? ""), how: s.screenHow, evidence: `${sc.url} ${sc.problem ?? ""} ${sc.detail ?? ""}`.trim() });
  }
  if (br.scriptErrors.length > 0) {
    const first = br.scriptErrors[0] as SweepScreen;
    findings.push({
      severity: "medium", code: "page_error_on_screen", what: s.scriptErrWhat(br.scriptErrors.length),
      why: s.scriptErrWhy(br.scriptErrors.slice(0, 3).map((x) => x.url).join(" · "), first.detail ?? ""), how: s.scriptErrHow,
      evidence: br.scriptErrors.slice(0, 10).map((x) => x.url).join(" | ").slice(0, 600),
    });
  }
  for (const b of br.buttonErrors.slice(0, 10)) {
    findings.push({ severity: "high", code: "step_failed", what: s.buttonWhat(b.label), why: s.buttonWhy(b.detail ?? ""), how: s.buttonHow, evidence: `${b.screen} "${b.label}" ${b.detail ?? ""}`.trim() });
  }
  findings.push(...signalFindings(input, v.decision, L));

  const notes: string[] = [s.basis(acSourceLabel(input.acSource, L)), s.loginNote[input.loginMethod]];
  if (input.acSource === "document" && acTable.some((r) => r.status === "fail")) notes.push(s.documentDiff);
  for (const r of acTable) if (r.status === "not_verified") notes.push(s.notVerifiedNote(r.id, r.reason));
  for (const r of acTable) if (r.status === "fail" && !actionable(r)) notes.push(s.unconfirmedFailNote(r.title, r.reason));
  if (br.noReaction.length > 0) notes.push(s.noReactionNote(br.noReaction.length));
  if (input.acSource === "inferred_at_run" || input.acs.some((a) => a.priority === "must" && !a.confirmed)) notes.push(s.inferredNote);
  if (input.partial) notes.push(s.partialNote);
  const mobileBad = (input.sweep?.screens ?? []).filter((x) => typeof x.mobileOverflowPx === "number" && x.mobileOverflowPx > MOBILE_OVERFLOW_TOLERANCE_PX).length;
  if (mobileBad > 0) notes.push(s.mobileNote(mobileBad));

  const inferredPassCount = acTable.filter((r) => r.status === "pass").length;
  const mustFailed = must.filter((r) => r.status === "fail").length;
  const mustNotVerified = must.filter((r) => r.status === "not_verified").length;
  const oneLine =
    v.basis === "app_missing" ? s.oneLine.appMissing
    : v.basis === "must_failed" ? s.oneLine.mustFailed(mustFailed)
    : v.basis === "sweep_broken" ? s.oneLine.sweep
    : v.basis === "public_scope_only" ? s.oneLine.publicOnly
    : v.basis === "confirmed_passed_view_only" ? s.oneLine.viewOnlyPassed(must.filter((r) => r.status === "pass").length)
    : v.decision === "Ready" ? s.oneLine.Ready(must.length)
    : v.decision === "Conditionally Ready" ? s.oneLine["Conditionally Ready"](must.length)
    // (2026-12-07 프로덕션 Tribo) 추정 기준 4개가 전부 통과했는데 한 줄은 "판단하지 않았어요"뿐이라 아무것도 못 본 것처럼 읽혔다.
    // 판정은 그대로 "확인 못 함"이다(추정 기준의 통과로 긍정 판정을 내지 않는다 — 벤치마크 #1의 반대 판정을 막은 규칙). 본 것은 말한다.
    : v.basis === "no_must_criteria" && inferredPassCount > 0 && !acTable.some((r) => r.status === "fail") ? s.oneLine.inferredPassed(inferredPassCount)
    : v.basis === "no_must_criteria" ? s.oneLine.noMust
    : v.basis === "core_goal_not_exercised" ? s.oneLine.notExercised
    : s.oneLine.notVerified(mustNotVerified);

  const sweep = input.sweep
    ? {
        screensChecked: input.sweep.screens.length,
        screensBroken: br.screens.length,
        buttonsChecked: input.sweep.buttons.filter((b) => b.outcome !== "skipped_unsafe" && b.outcome !== "inconclusive").length,
        buttonsNoReaction: br.noReaction.length,
        buttonErrors: br.buttonErrors.length,
        buttonsSkippedUnsafe: input.sweep.buttons.filter((b) => b.outcome === "skipped_unsafe").length,
        truncated: input.sweep.truncated,
        mobileChecked: input.sweep.screens.filter((x) => typeof x.mobileOverflowPx === "number").length,
        mobileOverflow: input.sweep.screens
          .filter((x) => typeof x.mobileOverflowPx === "number" && x.mobileOverflowPx > MOBILE_OVERFLOW_TOLERANCE_PX)
          .map((x) => ({ url: x.url, overflowPx: x.mobileOverflowPx as number })),
        problems: [
          ...br.screens.map((x) => ({ kind: "screen" as const, where: x.url, problem: x.problem ?? "unknown", ...(x.detail ? { detail: x.detail } : {}) })),
          ...br.scriptErrors.map((x) => ({ kind: "screen" as const, where: x.url, problem: "script_error", ...(x.detail ? { detail: x.detail } : {}) })),
          ...br.buttonErrors.map((b) => ({ kind: "button" as const, where: b.screen, label: b.label, problem: "error", ...(b.detail ? { detail: b.detail } : {}) })),
          ...br.noReaction.map((b) => ({ kind: "button" as const, where: b.screen, label: b.label, problem: "no_reaction" })),
        ].slice(0, 60),
      }
    : null;

  return {
    title: s.title,
    target: input.targetUrl,
    intent: input.intent,
    verdict: decisionLabelFor(v.decision, L),
    oneLine,
    works: v.works,
    findings,
    nextSteps: [findings.length > 0 ? s.next.fix : v.works ? s.next.ok : s.next.verify],
    notes,
    engine: "agent",
    acTable,
    acSummary,
    sweep,
    agent: {
      acs: input.acs,
      acSource: input.acSource,
      acSourceLabel: acSourceLabel(input.acSource, L),
      loginDepth: input.loginDepth,
      loginMethod: input.loginMethod,
      basis: v.basis,
      builder: detectBuilder({ url: input.targetUrl, html: input.firstHtml ?? null }),
      defects: defectsOf(acTable),
    },
  };
}

function decisionLabelFor(decision: string, L: ReportLocale): string {
  const ko: Record<string, string> = { Ready: "정상 작동해요", "Conditionally Ready": "문제를 찾지 못했어요", "Needs Fix": "작동 안 해요 — 고쳐야 해요", "Not Verified": "확인 못 했어요" };
  const en: Record<string, string> = { Ready: "It works", "Conditionally Ready": "We could not find a problem", "Needs Fix": "It doesn't work — needs a fix", "Not Verified": "Couldn't verify" };
  return (L === "en" ? en : ko)[decision] ?? (L === "en" ? "Couldn't verify" : "확인 못 했어요");
}

/**
 * 에이전트용 고침 지시(CLI·코딩 에이전트에 넘기는 덩어리). **실제로 실패한 AC와 고장 난 화면·버튼에서만** 만든다.
 * 실패가 하나도 없으면 빈 문자열 — 고칠 것이 없는데 일감을 지어내지 않는다.
 */
export function buildAgentAcFixPrompt(report: Pick<AgentReport, "target" | "intent" | "acTable" | "sweep" | "findings">, locale: ReportLocale = "ko"): string {
  const en = locale === "en";
  const failed = report.acTable.filter((r) => r.status === "fail" && (r.confirmed || r.priority === "must"));
  const brokenScreens = (report.sweep?.problems ?? []).filter((p) => p.kind === "screen" || p.problem === "error");
  const signals = report.findings.filter((f) => f.code && SIGNAL_CODES.has(f.code));
  if (failed.length === 0 && brokenScreens.length === 0 && signals.length === 0) return "";
  const lines: string[] = [
    en
      ? "You are fixing a web app. Each item below was actually performed in a real browser and FAILED. Fix only these; do not change unrelated behaviour. After fixing, each criterion must pass exactly as written."
      : "웹 앱을 고치는 작업입니다. 아래 항목은 실제 브라우저에서 직접 해 보고 **실패한 것**입니다. 이것만 고치고 관련 없는 동작은 바꾸지 마세요. 고친 뒤 각 기준이 적힌 그대로 통과해야 합니다.",
    "",
    `${en ? "App" : "앱 주소"}: ${report.target}`,
    `${en ? "Intent" : "의도"}: ${report.intent}`,
    "",
  ];
  failed.forEach((r, i) => {
    lines.push(`${i + 1}. [${r.id} · ${r.priority}] ${r.title}`);
    lines.push(`   ${en ? "Expected" : "기대"}: ${r.then}`);
    if (r.actions?.length) lines.push(`   ${en ? "Steps to reproduce" : "재현 순서"}: ${r.actions.join(" → ")}`);
    lines.push(`   ${en ? "What happened" : "실제 결과"}: ${r.reason}`);
    if (r.evidence.length) lines.push(`   ${en ? "Evidence" : "근거"}: "${r.evidence.join('" / "')}"`);
    const cause = probableCause(`${r.reason} ${r.evidence.join(" ")}`, locale);
    if (cause) lines.push(`   ${en ? "Probable cause" : "추정 원인"}: ${cause}`);
  });
  if (brokenScreens.length) {
    lines.push("", en ? "Broken screens / buttons found while visiting every screen:" : "모든 화면을 돌아보다 발견한 고장 난 화면·버튼:");
    for (const p of brokenScreens.slice(0, 15)) lines.push(`- ${p.where}${p.label ? ` "${p.label}"` : ""}: ${p.problem}${p.detail ? ` (${p.detail})` : ""}`);
  }
  if (signals.length) {
    lines.push("", en ? "Other observed problems:" : "그 밖에 관찰된 문제:");
    for (const f of signals) lines.push(`- ${f.what} — ${f.how}`);
  }
  lines.push("", en ? "Simsa will re-run the same criteria after your fix." : "고친 뒤 Simsa가 같은 기준으로 다시 확인합니다.");
  return lines.join("\n");
}

/**
 * B4: 탐침이 남긴 고정 문구에서만 원인을 짚는다(주제별 규칙 없음). 근거가 없으면 null — 지어내지 않는다.
 */
export function probableCause(text: string, locale: ReportLocale = "ko"): string | null {
  const en = locale === "en";
  if (/saved only in this browser|server write requests since this check started = 0/i.test(text)) {
    return en
      ? "Data is stored only in the visitor's browser (localStorage/sessionStorage); nothing is saved on a server, so other users and devices can't see it. Store it in a shared database/back end."
      : "데이터가 방문자 브라우저 저장소(localStorage 등)에만 저장되고 서버에는 저장되지 않아요. 다른 사람·다른 기기에서 보이지 않으니 공용 데이터베이스(백엔드)에 저장하게 바꿔야 해요.";
  }
  if (/UTC|timezone|time zone|시간대/i.test(text)) {
    return en
      ? "'Today' or times seem computed in UTC instead of the user's time zone (Asia/Seoul)."
      : "'오늘'이나 시간이 사용자 시간대(한국 시간)가 아니라 UTC로 계산되는 것 같아요.";
  }
  return null;
}

// ─── LLM 프롬프트 ───────────────────────────────────────────────────────────────

/** 한국어 시험 데이터(실사용자 모양 — Rule 6). seed로 런마다 다르게(다른 손님과 섞이지 않게). */
/** S2-min: 시험 데이터 이름은 사용자가 동의한 표지 "심사테스트"로 시작한다(찾아 지우기 쉽게). */
export const TEST_DATA_NAME = "심사테스트";

/**
 * 2026-10-19(격차 §3-3): seed는 호출자가 정한다(프로덕션 = runId 해시, 하네스 = 런·앱 해시) — 재현 가능하고 런마다 다르다.
 * runTag는 메모에 남겨 어느 런이 만든 기록인지 알 수 있게 한다(이름은 동의 문구의 '심사테스트' 그대로).
 */
export function koreanTestData(seed: number, runTag?: string): { name: string; altName: string; phone: string; email: string; memo: string; runTag: string } {
  const names = [TEST_DATA_NAME];
  const n = Math.abs(Math.floor(seed)) || 1;
  const p1 = String(1000 + (n % 9000)).padStart(4, "0");
  const p2 = String(1000 + ((n * 7) % 9000)).padStart(4, "0");
  const tag = (runTag ?? "").replace(/[^A-Za-z0-9가-힣-]/g, "").slice(0, 12) || n.toString(36);
  return {
    name: names[n % names.length]!,
    altName: `${TEST_DATA_NAME}둘`,
    phone: `010-${p1}-${p2}`,
    email: `simsa.check+${n}@example.com`,
    memo: `심사 자동 확인용 예약입니다(테스트 ${tag})`,
    runTag: tag,
  };
}

/** 문자열 → 안정 해시(양의 정수). runId·런 번호에서 seed를 만든다. */
export function stableSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % 100000 || 1;
}

export function agentSystemPrompt(locale: ReportLocale = "ko", opts: { readOnly?: boolean } = {}): string {
  return [
    ...(opts.readOnly
      ? ["READ-ONLY RUN: the owner did not allow test data. Do NOT fill or submit forms. Check only what can be seen and navigated; if a criterion needs creating data, judge not_verified with reasonCode write_not_allowed."]
      : []),
    "You are Simsa's acceptance tester. You operate a real browser on a web app built by a non-developer and decide, for ONE acceptance criterion at a time, whether the app actually does what the criterion says.",
    "Reply with exactly one JSON object and nothing else: {\"thought\": \"<short>\", \"action\": {...}}.",
    "Actions:",
    '- {"type":"click","target":{"role":"button","name":"예약하기"}}  (target keys: role, name, text, label, placeholder — use what the observation shows)',
    '- {"type":"fill","target":{"label":"이름"},"value":"김서연"}',
    '- {"type":"select","target":{"label":"시간"},"value":"10:30"}',
    '- {"type":"press","key":"Enter"}   (Enter, Tab, Escape, Arrow*, Space, Backspace only)',
    '- {"type":"goto","path":"/admin"}   (same site only)',
    '- {"type":"reload"} | {"type":"back"} | {"type":"wait","ms":1000}',
    '- {"type":"new_session"}   (fresh browser, no cookies/localStorage — a DIFFERENT customer or the owner on another device)',
    '- {"type":"set_clock","iso":"2026-10-06T01:00:00+09:00"}   (fake the device clock, then the page reloads)',
    '- {"type":"login"}   (sign in with the test account the user gave; you never see the password)',
    '- {"type":"probe_storage"}   (tool: reports whether, since this criterion started, the app sent write requests to a server or only changed this browser\'s localStorage/sessionStorage — quote its result as evidence)',
    '- {"type":"judge","verdict":"pass"|"fail"|"not_verified","reason":"<one plain sentence>","evidenceQuote":"<exact text copied from an observation>","reasonCode":"<optional>"}',
    "Rules:",
    "1. Actually perform the criterion end to end like a real user (fill every required field with the test data, submit, then look at the result). Do not judge from labels or prices alone.",
    "2. pass = you SAW the expected outcome. fail = you completed the steps and SAW the outcome is wrong or an error. Otherwise not_verified. evidenceQuote MUST be copied verbatim from an observation (screen text, network line or console line); a judgement without a real quote is discarded.",
    "2a. FAIL only when the user cannot obtain the outcome the criterion states: it can't be completed, isn't saved, doesn't appear where it must, shows a wrong result, or errors. How the screen is arranged (all fields on one page, step order, a field visible 'too early', something 'looking like' a button, an ambiguous closing-time slot) is NEVER a fail — judge not_verified and say so.",
    "2b. A criterion is NOT passed by seeing labels, inputs or buttons on screen. If the criterion is about an outcome, you must actually create the result (fill + submit) before judging pass.",
    "3. Persistence/sharing claims need proof: reload for 'survives refresh'; new_session for 'other customers can't pick it' or 'owner sees it on the admin screen' (data kept only in one browser's localStorage FAILS those).",
    "4. Time-dependent claims (today's list, time slots, 'today' dates) — use set_clock to probe edge hours (e.g. 00:30 and 23:30 Korea time) when relevant; note a server may compute 'today' in UTC, so compare the date shown with the Korea date.",
    "4b. When data must be shared between people or devices, run probe_storage after creating it: data that never reached a server cannot be seen by another customer or the owner.",
    "4c. If a result might be canned (same output whatever the input), submit twice with clearly different inputs and compare.",
    "5. Never pay, delete other people's data, send messages or publish. You may cancel/delete ONLY a record you created in this run (set ownRecord:true on that click).",
    "6. If a login wall blocks you: use login if a test account is available; if not, judge not_verified with reasonCode login_required. Kakao/Google/social-only login → oauth_unsupported; text-message code → sms_unsupported. If the feature asks for the user's own API key → api_key_required.",
    "6c. If you filled the form and submitted, and the app answers that it is not connected / not set up (e.g. '사이트 연결 설정', 'Supabase', 'environment variable', 'not configured') and no result is created, that is NOT a blocker: the user cannot get the outcome — judge fail and quote that message.",
    "7. Be efficient: at most 14 actions per criterion. Do not give up early: if a submit did nothing, read the visible messages (e.g. '시간을 골라 주세요', required-field errors), fix the inputs (choose a service/date/time first) and try again.",
    "6b. If part of a criterion is behind a login you cannot pass: judge the PUBLIC part. If the public part fully worked, use verdict pass with \"scope\":\"public\" and say in reason what remains behind login. Never fail a criterion only because of a login wall.",
    "3b. Persistence means the CREATED RECORD is found again somewhere else: a list/admin/history view, a new_session visit, or probe_storage showing a server write. A confirmation screen that survives (or disappears on) reload proves nothing either way.",
    "8. Never invent addresses. Use goto only for an address you saw as a link on screen or that the criterion itself names. A 'not found' page at a guessed address is NOT a defect of the app.",
    "9. Selecting a time/date/service means clicking that option on the page (buttons, chips, radio) — check the observation that it became selected before submitting.",
    "10. If the prompt says 'Setup done earlier in this run: a booking exists', that record is already there (same name/phone). Do NOT re-create it as the first customer; start from WHEN (e.g. open the admin screen, cancel that record, reload) and look for THAT record by its phone number. When WHEN is about a DIFFERENT customer trying the same date/time, follow the 'Setup done' line: book that same date/time as the second customer — that is the test, not a re-creation.",
    locale === "en" ? "Write `reason` in English." : "Write `reason` in Korean (한국어, 쉬운 말).",
  ].join("\n");
}

export interface AgentObservation {
  url: string;
  title: string;
  aria: string;
  text: string;
  networkErrors: string[];
  consoleErrors: string[];
  hasPasswordField: boolean;
  /** 라벨 없는 입력칸의 placeholder 목록(v2 프롬프트만 쓴다). 옛 드라이버엔 없다. */
  fields?: string[];
}

/** 한 턴의 사용자 메시지. 관찰은 상한을 둬 토큰을 묶는다. 비밀은 호출 전에 가려져 있어야 한다. */
export function agentTurnPrompt(args: {
  ac: AgentAc;
  intent: string;
  observation: AgentObservation;
  history: readonly string[];
  testData: ReturnType<typeof koreanTestData>;
  hasCredentials: boolean;
  loginGate: LoginGate;
  stepsLeft: number;
  nowIso: string;
  /** 2026-10-19: 앞서 만든 기록 — given을 채운다(없으면 생략). */
  setup?: SetupContext | null;
}): string {
  const o = args.observation;
  return [
    `App intent: ${args.intent}`,
    `Criterion ${args.ac.id} (${args.ac.priority}): ${args.ac.title}`,
    `Given: ${args.ac.given}`,
    ...(args.setup ? setupContextLines(args.setup, args.testData, args.ac) : []),
    `When: ${args.ac.when}`,
    `Then: ${args.ac.then}`,
    ...(args.ac.steps?.length ? [`Suggested steps: ${args.ac.steps.join(" → ")}`] : []),
    `Test data (Korean, use these): name=${args.testData.name}, second customer=${args.testData.altName}, phone=${args.testData.phone}, email=${args.testData.email}, memo=${args.testData.memo}`,
    `Test account available: ${args.hasCredentials ? "yes (use the login action)" : "no"}. Login wall detected on this screen: ${args.loginGate ?? "none"}.`,
    `Device clock now: ${args.nowIso}. Actions left for this criterion: ${args.stepsLeft}.`,
    "",
    "History (oldest first):",
    ...(args.history.length ? args.history.slice(-14).map((h, i) => `${i + 1}. ${h}`) : ["(none)"]),
    "",
    `Current URL: ${o.url}`,
    `Title: ${o.title}`,
    "Accessibility snapshot:",
    o.aria.slice(0, 7000),
    "",
    "Visible text:",
    o.text.slice(0, 3000),
    "",
    `Failed network requests: ${o.networkErrors.length ? o.networkErrors.slice(-6).join(" | ") : "none"}`,
    `Console errors: ${o.consoleErrors.length ? o.consoleErrors.slice(-6).join(" | ") : "none"}`,
  ].join("\n");
}

/** dev-spec이 없을 때: 첫 화면을 보고 AC를 추정한다(런에서 추정 — confirmed:false). */
export function acInferencePrompt(intent: string, observation: AgentObservation, locale: ReportLocale = "ko"): string {
  return [
    "You write acceptance criteria for a web app so a tester can verify it actually works.",
    `Stated intent: ${intent}`,
    `Current URL: ${observation.url}`,
    "Accessibility snapshot:",
    observation.aria.slice(0, 6000),
    "",
    "Return ONLY JSON: {\"acs\":[{\"title\":\"...\",\"given\":\"...\",\"when\":\"...\",\"then\":\"...\",\"priority\":\"must|should\"}]}",
    "3 to 8 criteria. 'must' = OUTCOMES of the app's core job: perform the main task end to end with real data, then the result persists after reload, shows up where it should (another visitor, the owner/admin or other role's screen), and conflicts/duplicates are handled. Criteria that only check something is DISPLAYED are 'should', never the only musts. Each 'then' must be observable in a browser.",
    "Do not invent features that neither the intent nor the screen suggests.",
    locale === "en" ? "Write in English." : "한국어로 쓰세요.",
  ].join("\n");
}

export function parseInferredAcs(text: string): AgentAc[] {
  const obj = extractJsonObject(text);
  const list = obj && typeof obj === "object" && Array.isArray((obj as { acs?: unknown }).acs) ? ((obj as { acs: unknown[] }).acs) : [];
  const out: AgentAc[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const title = str(r["title"], 200);
    const then = str(r["then"], 600);
    if (!title || !then) continue;
    out.push({
      id: `R-${out.length + 1}`,
      title,
      given: str(r["given"], 600) ?? "",
      when: str(r["when"], 600) ?? "",
      then,
      // 2026-10-06 Bae 결정: 런에서 추정한 기준은 사용자가 고른 게 아니다 — 살펴보되 should로만(고칠 것을 만들지 않는다).
      priority: "should",
      confirmed: false,
    });
    if (out.length >= 8) break;
  }
  return out;
}

// ─── A2 탐침 · A3 판정 재확인 ───────────────────────────────────────────────────

export interface StorageProbe {
  /** 기준 시작 뒤 앱이 보낸 쓰기 요청(POST·PUT·PATCH·DELETE, 데이터 요청만, 잡음 제외). */
  serverWrites: string[];
  localChanged: boolean;
  sessionChanged: boolean;
}

/** 탐침 결과를 관찰 기록 한 줄로 — 판정 근거로 그대로 인용할 수 있게 고정된 문구. */
export function describeStorageProbe(p: StorageProbe): string {
  const writes = p.serverWrites.length;
  return [
    `storage probe: server write requests since this check started = ${writes}${writes ? ` (${p.serverWrites.slice(0, 3).join(" | ")})` : ""}`,
    `localStorage changed = ${p.localChanged ? "yes" : "no"}`,
    `sessionStorage changed = ${p.sessionChanged ? "yes" : "no"}`,
    writes === 0 && (p.localChanged || p.sessionChanged) ? "verdict hint: saved only in this browser" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * A3: 판정을 다른 눈으로 한 번 더 — 같은 관찰 기록만 보고 "이 근거로 이 판정이 맞나"를 묻는다. 동의하지 않으면
 * not_verified(judge_disagreed). 판정을 뒤집지 않는다(통과→실패로 바꾸지 않음) — 확신이 없을 때 말을 아낄 뿐이다.
 */
/** 근거 인용 주변만 잘라 낸다(검토자가 근거를 실제로 볼 수 있게 — 끝부분만 주면 앞에서 본 근거가 잘린다). */
export function evidenceWindows(corpus: string, quotes: readonly string[], radius = 600): string {
  const nc = corpus.normalize("NFC");
  const out: string[] = [];
  for (const q of quotes) {
    const needle = q.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 60).toLowerCase();
    if (needle.length < 2) continue;
    const flat = nc.replace(/\s+/g, " ");
    const i = flat.toLowerCase().indexOf(needle);
    if (i >= 0) out.push(`…${flat.slice(Math.max(0, i - radius), i + needle.length + radius)}…`);
  }
  return out.join("\n---\n");
}

export function judgeReviewPrompt(args: {
  ac: AgentAc;
  verdict: "pass" | "fail";
  reason: string;
  evidence: string[];
  actions: string[];
  observationTail: string;
  history?: string[];
  /**
   * (2026-10-21 격차 §8 a-3 확정) 이 기준이 시작되기 전에 실행기가 만들어 둔 기록. 재확인이 이것을 모르고 "그 시간이 이미 예약돼
   * 있었다는 증거가 없다"며 A3 이중 예약 실패 5/6·A6 사장님 화면을 기각했다(드라이버 수정 뒤 측정의 기각 사유 원문).
   */
  setupLines?: string[];
  /** 그 기록을 만들 때의 완료 화면 발췌 */
  setupExcerpt?: string;
}): string {
  return [
    "You are a skeptical reviewer of a browser test. Decide whether the tester's verdict is justified by what was actually observed. Be strict:",
    "- 'pass' needs proof the outcome happened (the result was created AND verified as the criterion requires — e.g. reload / another visitor / owner screen). Seeing labels, inputs or buttons is not proof.",
    "- 'fail' needs proof the steps were really completed and the outcome is wrong — not that the tester got lost, typed into the wrong place, or opened an address the app never linked.",
    "- 'fail' must name an outcome the user cannot obtain (not completed / not saved / not visible where required / wrong result / error). A complaint about screen arrangement or step order is not a fail — disagree.",
    'Reply JSON only: {"agree": true|false, "why": "<one sentence>"}',
    "",
    `Criterion ${args.ac.id} (${args.ac.priority}): ${args.ac.title}`,
    `Given: ${args.ac.given}`,
    `Then: ${args.ac.then}`,
    ...(args.setupLines?.length
      ? [
          "Already established BEFORE this criterion started (done by the test runner, not by this tester — treat it as a fact, do not ask the tester to prove it again):",
          ...args.setupLines,
          ...(args.setupExcerpt ? [`Confirmation screen when that record was made: "${args.setupExcerpt.replace(/\s+/g, " ").slice(0, 300)}"`] : []),
          "This criterion was then checked in a FRESH browser (a different visitor) unless the actions show a reload of the same browser.",
        ]
      : []),
    `Tester's verdict: ${args.verdict} — ${args.reason}`,
    `Quoted evidence: ${args.evidence.map((e) => `"${e}"`).join(" ")}`,
    `Actions taken: ${args.actions.join(" → ") || "(none)"}`,
    ...(args.history?.length ? ["", "Action results (tool outputs, oldest first):", ...args.history.slice(-20)] : []),
    "",
    "Where the quoted evidence appears in the observations:",
    evidenceWindows(args.observationTail, args.evidence) || "(quote not found)",
    "",
    "Latest observation:",
    args.observationTail.slice(-2500),
  ].join("\n");
}

export function parseJudgeReview(text: string): { agree: boolean; why: string } | null {
  const o = extractJsonObject(text);
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  if (typeof r["agree"] !== "boolean") return null;
  return { agree: r["agree"], why: typeof r["why"] === "string" ? r["why"].slice(0, 300) : "" };
}

/** (1) 날짜·시간·일정에 걸린 기준인가(시각 경계 변형을 돌릴 대상). 주제 단어가 아니라 시간 어휘로만. */
export function isTimeRelated(ac: Pick<AgentAc, "title" | "given" | "when" | "then">): boolean {
  return /날짜|시간|시각|오늘|내일|어제|요일|일정|달력|마감|기한|영업|\bdate|\btime|today|tomorrow|schedule|calendar|deadline|\bhours?\b/i.test(
    `${ac.title} ${ac.given} ${ac.when} ${ac.then}`,
  );
}

/** 한국 시간 오늘(실행 시점 기준) 00:30 — UTC 날짜와 한국 날짜가 갈리는 시간대. */
export function kstEarlyMorningIso(nowMs: number): string {
  const kst = new Date(nowMs + 9 * 3600_000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(kst.getUTCDate()).padStart(2, "0");
  return new Date(`${y}-${m}-${d}T00:30:00+09:00`).toISOString();
}

/** 원래 결과(pass)와 새벽 변형 결과를 합친다: 변형이 실패면 실패(근거는 변형의 것), 아니면 원래 결과 + 변형 기록. */
export function mergeClockVariant(base: AcResult, variant: AcResult, iso: string, locale: ReportLocale = "ko"): AcResult {
  const clockVariant = { iso, status: variant.status };
  if (variant.status !== "fail") return { ...base, clockVariant };
  const lead = locale === "en" ? "Re-tried with the device clock at 00:30 Korea time: " : "기기 시계를 한국 시간 새벽 0시 30분으로 옮겨 다시 해 보니: ";
  return {
    ...variant,
    reason: lead + variant.reason,
    actions: [...(base.actions ?? []), locale === "en" ? "set the clock to 00:30 KST" : "시계를 한국 시간 00:30으로", ...(variant.actions ?? [])],
    exercised: base.exercised ?? variant.exercised,
    clockVariant,
  };
}

export const CORE_OUTCOME_AC_ID = "CORE-1";

/**
 * Simsa 기본 기준 — "이 앱의 핵심 일이 실제로 되는가"(모든 앱 공통, 주제별 조정 없음).
 * 추론·지시서 항목은 화면에 **보이는 것**에 치우친다(벤치마크 #1 run-1). 그래서 실행기는 의도 문장에서 핵심 일을
 * 실제 데이터로 끝까지 해 보고, 결과가 남는지·보여야 할 곳(다른 방문자·다른 역할의 화면)에서 보이는지·겹치는
 * 요청이 바르게 처리되는지까지 재는 기준 하나를 늘 맨 앞에 둔다. confirmed는 의도 문장이 사용자가 확인한 것일 때만.
 */
export function coreOutcomeAc(intent: string, confirmed: boolean, locale: ReportLocale = "ko"): AgentAc {
  const en = locale === "en";
  return {
    id: CORE_OUTCOME_AC_ID,
    title: en ? "The app's main job actually works end to end" : "앱의 핵심 일이 처음부터 끝까지 실제로 된다",
    given: en ? `The app's stated purpose: ${intent}` : `앱의 목적: ${intent}`,
    when: en
      ? "A real user completes the main task with realistic data (fill every required field and submit)"
      : "실제 사용자가 그럴듯한 데이터로 핵심 일을 끝까지 한다(필요한 칸을 모두 채우고 제출)",
    then: en
      ? "The result is created; it is still there after a reload; it appears wherever the purpose says it should (another visitor in a fresh browser, the owner/admin or other role's screen); and a conflicting or duplicate request is handled correctly"
      : "결과가 만들어지고, 새로고침해도 남아 있으며, 목적상 보여야 할 곳(새 브라우저의 다른 방문자, 사장님·관리자 등 다른 역할의 화면)에서도 보이고, 겹치거나 중복된 요청은 올바르게 처리된다",
    priority: "must",
    confirmed,
  };
}

export function withCoreOutcomeAc(acs: readonly AgentAc[], intent: string, confirmed: boolean, locale: ReportLocale = "ko"): AgentAc[] {
  if (acs.some((a) => a.id === CORE_OUTCOME_AC_ID)) return [...acs];
  // 2026-10-06 Bae 결정: 사용자가 꼭 되어야 한다고 고른 기준(확인된 must)이 하나도 없으면, 기본 기준도 must가 아니다 —
  //  "핵심이 된다/안 된다"를 사용자 대신 정하지 않는다(살펴보되 판정은 '확인 못 함' + 체크 안내).
  const userMust = acs.some((a) => a.priority === "must" && a.confirmed);
  const core = coreOutcomeAc(intent, confirmed, locale);
  return [userMust ? core : { ...core, priority: "should" }, ...acs];
}

/** must 먼저, 상한. */
export function orderAcs(acs: readonly AgentAc[], max: number = AGENT_MAX_ACS): AgentAc[] {
  const rank = { must: 0, should: 1, could: 2 } as const;
  return [...acs].sort((a, b) => rank[a.priority] - rank[b.priority]).slice(0, Math.max(0, max));
}

/**
 * B6: 재검수(같은 기준 전부)와 원 런 비교 — 고쳐진 것 · **새로 깨진 것**(전엔 통과, 이번엔 안 됨) · 그대로 안 되는 것.
 * 둘 다 agent 리포트일 때만. 서버 완료 콜백이 붙인다(컨테이너는 원 런을 모른다).
 */
export function compareAgentRuns(
  previousReportJson: string | null | undefined,
  current: { acTable?: unknown },
): { fixed: string[]; newlyBroken: string[]; stillBroken: string[] } | null {
  let prev: { engine?: unknown; acTable?: unknown } | null = null;
  try {
    prev = previousReportJson ? JSON.parse(previousReportJson) : null;
  } catch {
    prev = null;
  }
  if (!prev || prev.engine !== "agent" || !Array.isArray(prev.acTable) || !Array.isArray(current.acTable)) return null;
  const status = (t: unknown[]) =>
    new Map(t.filter((x): x is { id: string; status: string } => !!x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string").map((x) => [x.id, x.status]));
  const before = status(prev.acTable);
  const after = status(current.acTable);
  const out = { fixed: [] as string[], newlyBroken: [] as string[], stillBroken: [] as string[] };
  for (const [id, s] of after) {
    const b = before.get(id);
    if (b === "fail" && s === "pass") out.fixed.push(id);
    else if (b === "pass" && s === "fail") out.newlyBroken.push(id);
    else if (b === "fail" && s === "fail") out.stillBroken.push(id);
  }
  return out;
}

// ─── C13 빌더 지문 · 결함 분류 ─────────────────────────────────────────────────

export const BUILDERS = ["lovable", "v0", "bolt", "netlify_static", "replit", "base44", "vercel_other", "simsa_hosted", "unknown"] as const;
export type Builder = (typeof BUILDERS)[number];

/** 호스트·첫 화면 마크업으로 만든 도구를 짐작한다. 사용자가 적은 도구(declared)가 있으면 함께 남긴다(덮지 않는다). */
export function detectBuilder(input: { url: string; html?: string | null }): Builder {
  let host = "";
  try {
    host = new URL(input.url).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
  const html = (input.html ?? "").slice(0, 200_000);
  if (host.endsWith(".lovable.app") || /lovable-tagger|gptengineer|lovable\.dev/i.test(html)) return "lovable";
  if (host.endsWith(".bolt.host") || host.endsWith(".stackblitz.io") || /Made in Bolt|bolt\.new/i.test(html)) return "bolt";
  if (host.endsWith(".replit.app") || host.endsWith(".repl.co")) return "replit";
  if (host.endsWith(".base44.app") || /base44/i.test(html)) return "base44";
  if (host.endsWith(".simsa.page")) return "simsa_hosted";
  if (host.endsWith(".vercel.app")) return /v0\.dev|v0\.app|generator" content="v0/i.test(html) || /^[a-z0-9-]*v0|^\d+-[a-z0-9-]+-[a-z0-9]+\.vercel\.app$/.test(host) ? "v0" : "vercel_other";
  if (host.endsWith(".netlify.app")) return "netlify_static";
  return "unknown";
}

export const DEFECT_CLASSES = [
  "data_not_persisted",
  "client_only_storage",
  "not_shared_across_users",
  "timezone_date",
  "canned_result",
  "missing_backend_config",
  "needs_api_key",
  "route_404_missing_index",
  "wrong_language",
  "auth_gate",
  "broken_action",
  "runtime_error",
  "intent_mismatch",
  "other",
] as const;
export type DefectClass = (typeof DEFECT_CLASSES)[number];

/**
 * 실패·확인 못 함 AC 하나 → 고정 결함 분류. 주제 단어가 아니라 **관찰 신호**(탐침 문구·사유 코드·오류 문장)로 가른다.
 * 확인 못 함은 막힌 이유(auth_gate·needs_api_key 등)만 분류하고 나머지는 other.
 */
export function classifyDefect(row: { status: AcStatus; reason: string; reasonCode?: AcReasonCode; evidence: string[] }): DefectClass {
  const t = `${row.reason} ${row.evidence.join(" ")}`;
  if (row.reasonCode === "login_required" || row.reasonCode === "oauth_unsupported" || row.reasonCode === "sms_unsupported" || row.reasonCode === "login_failed") return "auth_gate";
  if (row.reasonCode === "api_key_required" || /api ?키|api key/i.test(t)) return "needs_api_key";
  if (row.reasonCode === "app_missing" || /404|not found|찾을 수 없/i.test(t)) return "route_404_missing_index";
  if (row.status !== "fail") return "other";
  if (/saved only in this browser|이 기기 브라우저에만|localStorage|브라우저에만 저장/i.test(t)) return "client_only_storage";
  if (/다른 (손님|사용자|방문자|기기)|new browser|another (visitor|user|device)|공유되지|사장님 화면에 .*(보이지|없)|관리 화면에서 .*(확인할 수 없|안 보)/i.test(t)) return "not_shared_across_users";
  if (/UTC|시간대|timezone|어제 날짜|날짜가 하루/i.test(t)) return "timezone_date";
  if (/새로고침.*(사라|유지되지|없)|after (a )?reload.*(gone|disappear|lost)/i.test(t)) return "data_not_persisted";
  if (/연결 설정|config|supabase|환경 ?변수|backend config|connection setting/i.test(t)) return "missing_backend_config";
  if (/같은 결과|고정|canned|regardless of input/i.test(t)) return "canned_result";
  if (/영어|english|中文|일본어|language/i.test(t)) return "wrong_language";
  if (/Uncaught|Error:|오류가 났|exception|crash/i.test(t)) return "runtime_error";
  if (/눌러도|반응|이동하지 않|did nothing|no reaction|doesn't (go|navigate)/i.test(t)) return "broken_action";
  return "other";
}

/** 리포트에 싣는 결함 목록(실패 + 막혀서 확인 못 함). */
export function defectsOf(acTable: readonly AgentAcRow[]): Array<{ acId: string; priority: AcPriority; status: AcStatus; defectClass: DefectClass }> {
  return acTable
    .filter(
      (r) =>
        r.status === "fail" ||
        (r.status === "not_verified" &&
          r.reasonCode &&
          r.reasonCode !== "budget" &&
          r.reasonCode !== "not_reached" &&
          r.reasonCode !== "evidence_missing" &&
          r.reasonCode !== "judge_disagreed" &&
          // 셋업을 못 한 것은 앱 결함이 아니다(우리가 못 만든 것·동의 없음·치울 여유 없음).
          r.reasonCode !== "precondition_not_met" &&
          r.reasonCode !== "setup_not_consented" &&
          r.reasonCode !== "setup_skipped_budget" &&
          // 결함은 CORE-1 행에 한 번만 센다 — 그 결함 때문에 못 본 기준까지 결함으로 세지 않는다.
          r.reasonCode !== "precondition_blocked_by_defect" &&
          r.reasonCode !== "clock_shifted" &&
          r.reasonCode !== "own_record_not_seen"),
    )
    .map((r) => ({ acId: r.id, priority: r.priority, status: r.status, defectClass: classifyDefect(r) }));
}

/** 재검수: 원 런 리포트에 남은 AC 정의를 그대로 꺼낸다(같은 자로 다시 잰다). 없거나 깨졌으면 null. */
export function acsFromAgentReport(reportJson: string | null | undefined): AgentAc[] | null {
  if (!reportJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportJson);
  } catch {
    return null;
  }
  const agent = parsed && typeof parsed === "object" ? (parsed as { engine?: unknown; agent?: { acs?: unknown } }) : null;
  if (!agent || agent.engine !== "agent" || !Array.isArray(agent.agent?.acs)) return null;
  const out: AgentAc[] = [];
  for (const raw of agent.agent.acs as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const id = str(r["id"], 40);
    const title = str(r["title"], 200);
    const then = str(r["then"], 2000);
    const p = r["priority"];
    if (!id || !title || !then || (p !== "must" && p !== "should" && p !== "could")) continue;
    out.push({
      id, title, then, priority: p,
      given: typeof r["given"] === "string" ? r["given"] : "",
      when: typeof r["when"] === "string" ? r["when"] : "",
      confirmed: r["confirmed"] === true,
      ...(r["origin"] === "spec" || r["origin"] === "user_text" || r["origin"] === "user_checked" || r["origin"] === "inferred" ? { origin: r["origin"] as AgentAc["origin"] } : {}),
      ...(Array.isArray(r["steps"]) ? { steps: (r["steps"] as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 30) } : {}),
    });
  }
  return out.length > 0 ? out.slice(0, AGENT_MAX_ACS) : null;
}
