// login-intake.mjs — 검수를 시작할 때 묻는 "로그인해야 쓰는 앱인가요?" (2026-12-07, Bae "처음 하는 질문부터 있어야").
//
// 실제 앱 시험(12-05)에서 로그인 뒤가 있는 앱은 기본 검사가 입구에서 멈췄다 — 그런데 화면은 그것을 묻지 않았다.
// 여기는 판단만 한다: 답에 따라 검수 요청에 무엇을 실을지. 화면은 components/LoginIntake.tsx.
//   hasLogin  "no"     로그인 없이 쓰는 앱 → 아무것도 싣지 않는다(종전 검수 그대로)
//             "open"   누구나 가입해 로그인하는 앱
//             "admin"  관리자·직원만 로그인하는 앱(관리 화면)
//   opts      AgentRunOptions의 값(로그인 갈래 · 시험 계정 · 동의)
import { agentOptionsReady, agentRunBody } from "./agent-run-body.mjs";

export const DEFAULT_LOGIN_INTAKE = Object.freeze({
  hasLogin: "no",
  opts: Object.freeze({ loginMode: "none", username: "", password: "", loginUrl: "", consent: false }),
});

/** 검수 요청에 덧붙일 조각. 로그인이 없거나 "지금은 공개 화면만"이면 빈 조각 — 서버는 종전대로 기본 검사를 돌린다. */
export function loginIntakeBody(v) {
  if (!v || v.hasLogin === "no" || !v.opts || v.opts.loginMode === "none") return {};
  if (!agentOptionsReady(v.opts)) return {};
  return agentRunBody(v.opts);
}

/** 시작 버튼을 켤 수 있는가: 로그인 갈래를 골랐으면 동의(와 시험 계정 값)가 있어야 한다. */
export function loginIntakeReady(v) {
  if (!v || v.hasLogin === "no") return true;
  return agentOptionsReady(v.opts);
}

/** 저장해 둘 답(다음에 같은 질문을 미리 채운다). 계정 값은 절대 저장하지 않는다. */
export function loginIntakeToStore(v) {
  return { hasLogin: v && (v.hasLogin === "open" || v.hasLogin === "admin") ? v.hasLogin : "no" };
}

export function loginIntakeFromStore(stored) {
  const hasLogin = stored && (stored.hasLogin === "open" || stored.hasLogin === "admin") ? stored.hasLogin : "no";
  return { hasLogin, opts: { ...DEFAULT_LOGIN_INTAKE.opts } };
}
