// Type declarations for login-intake.mjs (검수 시작 때의 로그인 질문).
import type { AgentRunOptionsInput } from "./agent-run-body.mjs";

export type LoginIntakeValue = { hasLogin: "no" | "open" | "admin"; opts: AgentRunOptionsInput };
export const DEFAULT_LOGIN_INTAKE: LoginIntakeValue;
export function loginIntakeBody(v: LoginIntakeValue): {
  engine?: "agent";
  loginMode?: "credentials" | "handover";
  testCredentials?: { username: string; password: string; loginUrl?: string; consent: true };
  handoverConsent?: true;
};
export function loginIntakeReady(v: LoginIntakeValue): boolean;
export function loginIntakeToStore(v: LoginIntakeValue): { hasLogin: "no" | "open" | "admin" };
export function loginIntakeFromStore(stored: unknown): LoginIntakeValue;
