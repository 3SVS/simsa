"use client";

/**
 * LoginIntake — 검수를 시작할 때 먼저 묻는다: "이 앱은 로그인해야 쓸 수 있나요?" (2026-12-07).
 *
 * 로그인 뒤가 있는 앱(관리 화면 · 회원 전용)은 로그인하지 않으면 입구까지만 볼 수 있다. 종전엔 그것을 묻지 않아
 * 사용자는 "확인할 것을 못 찾았어요"만 받았다. 로그인이 있다고 답하면 시험 계정을 주거나(직접 로그인해 넘겨주거나),
 * "지금은 공개 화면만"을 고른다. 로그인 갈래는 동의 없이는 보내지지 않는다(AgentRunOptions와 같은 규칙).
 * 판단(요청 본문)은 lib/login-intake.mjs.
 */
import { AgentRunOptions } from "@/components/AgentRunOptions";
import type { LoginIntakeValue } from "@/lib/login-intake.mjs";

const COPY = {
  ko: {
    question: "이 앱은 로그인해야 쓸 수 있나요?",
    no: "아니요, 로그인 없이 써요",
    open: "네, 누구나 가입해서 로그인해요",
    admin: "네, 관리자·직원만 로그인해요 (관리 화면)",
    why: "로그인 뒤 화면은 로그인해야 확인할 수 있어요. 시험용 계정을 주시면 들어가서 확인하고, 없으면 지금은 로그인 전 화면만 확인해요.",
    adminHint: "관리 화면을 보려면 시험용 계정이 필요해요. 실제 운영 계정 말고, 이 확인을 위해 만든 계정을 주세요.",
    handoverElsewhere: "카카오·구글·문자 인증으로 로그인하는 앱이면, 프로젝트의 '앱 확인하기' 화면에서 직접 로그인해 넘겨줄 수 있어요.",
  },
  en: {
    question: "Does this app require signing in?",
    no: "No — it works without signing in",
    open: "Yes — anyone can sign up and sign in",
    admin: "Yes — only admins or staff sign in (admin screens)",
    why: "Screens behind sign-in can only be checked when signed in. Give a test account and we'll go in and check; without one we check only the screens before sign-in for now.",
    adminHint: "Admin screens need a test account. Please give an account made for this check, not your real admin account.",
    handoverElsewhere: "If the app signs in with Kakao, Google or SMS, you can sign in yourself and hand it over on the project's 'Check the app' screen.",
  },
} as const;

export function LoginIntake({
  value,
  onChange,
  locale,
  allowHandover = false,
}: {
  value: LoginIntakeValue;
  onChange: (v: LoginIntakeValue) => void;
  locale: "ko" | "en";
  /** 직접 로그인해 넘겨주기는 그 화면이 라이브 창을 띄울 수 있을 때만(앱 확인하기 화면). */
  allowHandover?: boolean;
}) {
  const c = COPY[locale === "en" ? "en" : "ko"];
  const pick = (hasLogin: LoginIntakeValue["hasLogin"]) =>
    onChange({ hasLogin, opts: hasLogin === "no" ? { ...value.opts, loginMode: "none", consent: false } : value.opts });
  return (
    <fieldset className="mt-4 space-y-2" data-testid="login-intake">
      <legend className="text-sm font-medium text-gray-800">{c.question}</legend>
      {(["no", "open", "admin"] as const).map((k) => (
        <label key={k} className="flex items-center gap-2 text-sm text-gray-700">
          <input type="radio" name="login-intake" checked={value.hasLogin === k} onChange={() => pick(k)} />
          {c[k]}
        </label>
      ))}
      {value.hasLogin !== "no" && (
        <>
          <p className="text-xs leading-relaxed text-gray-500">{value.hasLogin === "admin" ? c.adminHint : c.why}</p>
          <AgentRunOptions
            value={value.opts}
            onChange={(opts) => onChange({ ...value, opts })}
            locale={locale}
            audience="public"
            modes={allowHandover ? ["none", "credentials", "handover"] : ["none", "credentials"]}
          />
          {!allowHandover && <p className="text-xs leading-relaxed text-gray-500">{c.handoverElsewhere}</p>}
        </>
      )}
    </fieldset>
  );
}
