/**
 * write-consent.mjs — 오픈 베타 S2-min: 읽기 전용으로 돈 런인가(시험 데이터 동의가 없어 입력·제출을 못 한 기준이 있다).
 * 그 런의 결과 화면은 "시험 데이터 허용하고 다시 확인" 한 번 누르기를 보여 준다.
 */
export function reportNeedsWriteConsent(report) {
  if (!report || typeof report !== "object") return false;
  // 2026-12-04: 기본 검사(classic)도 동의 없이 돌면 입력을 건너뛴다(read_only_run, 2026-11-30).
  // 종전엔 agent 리포트만 봐서, 일반 사용자의 "직접 확인 필요" 결과에 다시 확인 버튼이 없었다.
  if (Array.isArray(report.findings) && report.findings.some((f) => f && f.code === "read_only_run")) return true;
  if (report.engine !== "agent" || !Array.isArray(report.acTable)) return false;
  // 2026-10-19: given 셋업(전제 기록 만들기)을 동의가 없어 못 한 기준도 같은 버튼으로 푼다.
  return report.acTable.some((r) => r && r.status === "not_verified" && (r.reasonCode === "write_not_allowed" || r.reasonCode === "setup_not_consented"));
}

export const RECHECK_WITH_CONSENT = {
  ko: { lead: "시험 데이터를 만들어도 된다는 동의가 없어서, 입력·제출이 필요한 기준은 확인하지 못했어요.", button: "시험 데이터 허용하고 다시 확인" },
  en: { lead: "Without permission to create test data, criteria that need typing or submitting couldn't be checked.", button: "Allow test data and check again" },
};

/**
 * 2026-12-04: 사용자가 이 프로젝트에서 시험 데이터 동의를 한 적이 있는가.
 * 동의는 "이 앱"에 대한 것이다 — 한 번 체크하고 돌린 뒤의 다시 확인(기준 확정 뒤·고친 뒤)이 그 동의를 잃고
 * 읽기 전용으로 돌아 "직접 확인 필요"만 내던 것을 막는다. 체크를 푼 채 돌리면 지워진다.
 */
export function hasStoredWriteConsent(ext) {
  return !!ext && typeof ext === "object" && !!ext.writeConsent && ext.writeConsent.given === true;
}

/** 저장할 조각 — 동의했으면 시각과 함께, 아니면 지운다(undefined는 JSON에서 빠진다). */
export function writeConsentPatch(given, nowIso) {
  return { writeConsent: given ? { given: true, at: nowIso } : undefined };
}
