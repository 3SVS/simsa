"use client";

import Link from "next/link";

import { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { callWorkspaceApi } from "@/lib/workspace-api";
import {
  saveProject,
  generateProjectId,
  saveExtendedProjectData,
  getUserKey,
  markProjectSyncFailed,
  deleteProject,
} from "@/lib/workflow-store";
import { writeConsentPatch } from "@/lib/write-consent.mjs";
import { LoginIntake } from "@/components/LoginIntake";
import { DEFAULT_LOGIN_INTAKE, loginIntakeBody, loginIntakeFromStore, loginIntakeReady, loginIntakeToStore, type LoginIntakeValue } from "@/lib/login-intake.mjs";
import { stackProfilePatch } from "@/lib/stack-profile.mjs";
import { fetchProjectQuota, saveProjectToDb, type ProjectQuota } from "@/lib/workspace-check-api";
import { blockedFromQuota, quotaRemainingText, type ProjectLimitInfo } from "@/lib/project-quota.mjs";
import { ProjectLimitPanel } from "@/components/ProjectLimitPanel";
import type {
  IdeaToSpecDraftResponse,
  WorkspaceQuestion,
} from "@/lib/workspace-types";
// Stage 267 — draft rendering shared with the document-intake draft page.
import { UnderstoodCard, SpecDraftBody } from "@/components/SpecDraftView";
import { DROPPED_DOC_KEY, DROPPED_DOC_NAME_KEY, DROPPED_DOC_SKIPPED_KEY } from "@/components/GlobalDropZone";
import { extractDocumentsText, SUPPORTED_ACCEPT } from "@/lib/document-extract";
import { useI18n } from "@/i18n/I18nProvider";
import { InterviewChipRow, StackProfileRows } from "@/components/StackProfileRows";
import { parseSubmission } from "@/lib/submission.mjs";
import { connectProjectSource } from "@/lib/workspace-sources-api";
import { runVisualCheck } from "@/lib/workspace-visual-checks-api";
import { WriteConsentCheckbox } from "@/components/WriteConsentCheckbox";
import { isServiceGateKey, runErrorNotice, SERVICE_GATE_TOAST_MS } from "@/lib/visual-check-run-state.mjs";
import { errorNoticeText } from "@/lib/daily-limit.mjs";
import type { Dictionary } from "@/i18n/dictionary.mjs";
import { Spinner } from "@/components/Spinner";
import { SimsaStampThinking } from "@/components/SimsaStampThinking";
import { useToast } from "@/components/Toast";
import { BranchGlyph } from "@/components/brand/BranchGlyph";
import { buildStepper, rotatingWaitLine } from "@/lib/wizard-steps.mjs";
import { composeCodeIntent } from "@/lib/code-intent.mjs";
import { ENTRY_DOORS, doorBranch, doorFromSearch, doorHref, entryDoorForSave } from "@/lib/entry-doors.mjs";
import type { EntryDoor } from "@/lib/entry-doors.mjs";
import { generationCapacityText } from "@/lib/generation-capacity.mjs";

type Step = 1 | 2 | 3 | 4;

// builtWith options — id matches the central-plane canonical ids (built-with.ts);
// labelKey indexes t.builtWith.tools. "other" is the free-text input, not a chip.
const BUILT_WITH_OPTIONS: ReadonlyArray<{ id: string; labelKey: keyof Dictionary["builtWith"]["tools"] }> = [
  { id: "v0", labelKey: "v0" },
  { id: "lovable", labelKey: "lovable" },
  { id: "bolt", labelKey: "bolt" },
  { id: "cursor", labelKey: "cursor" },
  { id: "claude-code", labelKey: "claudeCode" },
  { id: "replit", labelKey: "replit" },
  { id: "windsurf", labelKey: "windsurf" },
  { id: "codex", labelKey: "codex" },
  { id: "hand-coded", labelKey: "handCoded" },
];

export default function NewProjectPage() {
  // useSearchParams needs a Suspense boundary when the route is prerendered.
  return (
    <Suspense fallback={null}>
      <NewProjectInner />
    </Suspense>
  );
}

function NewProjectInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { t, locale } = useI18n();
  const toast = useToast();
  const [step, setStep] = useState<Step>(1);
  // AF-1 — 코드 갈래의 유일한 입력.
  const [submission, setSubmission] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [ideaText, setIdeaText] = useState("");
  // P2 정리(2026-10-04): 입력이 비었다고 버튼을 끄지 않는다 — 왜 안 눌리는지 모르는 버튼은
  // 초보자에게 막다른 길이다. 누르면 무엇을 적어야 하는지 칸 바로 아래에서 알려준다.
  const [emptyHint, setEmptyHint] = useState<string | null>(null);
  // D2 (2026-07-16): free-text "anything else Simsa should know" beside the idea.
  const [extraContext, setExtraContext] = useState("");
  // #296 Phase 1 — onboarding interview (all optional, null = unanswered).
  const [platform, setPlatform] = useState<"web" | "mobile" | "unknown" | null>(null);
  const [githubLevel, setGithubLevel] = useState<"fluent" | "heard" | "new" | null>(null);
  const [aiToolLevel, setAiToolLevel] = useState<"yes" | "some" | "no" | null>(null);
  // 스택 불가지 Phase 1 (D-1) — 호스팅/데이터 축. 전부 선택 사항, "모르겠어요"
  // 허용, "other"는 자유텍스트로 수집(D-3: 모르는 벤더도 시장 레이더).
  const [hostingId, setHostingId] = useState<string | null>(null);
  const [hostingOther, setHostingOther] = useState("");
  const [dataId, setDataId] = useState<string | null>(null);
  const [dataOther, setDataOther] = useState("");
  // D3: questions the user marked "not right for my case" (question + reason),
  // fed back into the next generation so it steers away instead of re-asking.
  const [rejectedQuestions, setRejectedQuestions] = useState<Array<{ question: string; reason: string }>>([]);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isFallback, setIsFallback] = useState(false);
  const [rateLimitMsg, setRateLimitMsg] = useState<string | null>(null);
  const [result, setResult] = useState<IdeaToSpecDraftResponse | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [isGeneratingSpec, setIsGeneratingSpec] = useState(false);
  const [specResult, setSpecResult] = useState<IdeaToSpecDraftResponse | null>(null);
  // builtWith — which AI tool(s) built this app (per-agent moat tag).
  const [builtWithTools, setBuiltWithTools] = useState<string[]>([]);
  const [builtWithOther, setBuiltWithOther] = useState("");
  // Single entry → adaptive branch. The chosen branch fills the P1 entry_path.
  // Until a branch is picked the chooser shows; then the step flow proceeds.
  //
  // The chosen branch is mirrored in the URL (?path=idea|code|spec) so every
  // way "back" works: the browser back button, the sidebar "새 프로젝트" link
  // (plain /projects/new → chooser), and the visible back button below. Typed
  // input is intentionally kept when returning — only the screen changes.
  const [entryPath, setEntryPath] = useState<"idea" | "code" | "spec" | null>(null);
  // C-N7 — which of the three first doors (D-17 amend). (b) and (c) share the
  // code branch; (c) arrives with ?door=differs and is remembered on the project
  // so the intent confirm card asks for what the user MEANT.
  const [entryDoor, setEntryDoor] = useState<EntryDoor | null>(null);
  // D-24.3 — 새 프로젝트 하루 상한. 막히기 전에 남은 개수를 보여주고(조회 실패 = 아무것도
  // 막지 않음, 서버가 최종 집행), 서버가 거절하면 방금 만든 로컬 프로젝트를 되돌린다.
  const [quota, setQuota] = useState<ProjectQuota | null>(null);
  const [limitHit, setLimitHit] = useState<ProjectLimitInfo | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchProjectQuota(getUserKey()).then((q) => { if (alive) setQuota(q); });
    return () => { alive = false; };
  }, []);
  const blockedInfo = limitHit ?? blockedFromQuota(quota);
  const remainingLine = quotaRemainingText(quota, t.quota);

  // 막힌 상태로 갈래 화면에 직접 들어와도(?path=idea) 질문·생성에 시간을 쓰기 전에 선택 화면의
  // 패널로 돌려보낸다 — 끝까지 답한 뒤 막히는 것이 가장 나쁜 막다른 길이다.
  const blockedNow = blockedInfo !== null;
  useEffect(() => {
    if (blockedNow && entryPath !== null) router.push("/projects/new");
  }, [blockedNow, entryPath, router]);

  /** 서버가 새 프로젝트를 거절했다 — 로컬에 만든 것을 지우고 선택 화면에서 패널을 보여준다. */
  function rollBackRefusedProject(id: string, info: ProjectLimitInfo) {
    deleteProject(id);
    setLimitHit(info);
    router.push("/projects/new");
  }
  // Code branch: skip the idea step entirely (that's the branch's normal path).
  const [appName, setAppName] = useState("");
  const [codeDesc, setCodeDesc] = useState("");
  // F-5 — the lightweight intent interview's one extra question (optional).
  const [codeMustWork, setCodeMustWork] = useState("");
  const [isCreatingCode, setIsCreatingCode] = useState(false);
  // 오픈 베타 S2-min: 첫 자동 검사에도 시험 데이터 동의(기본 꺼짐). 켜야 입력·제출까지 해 본다.
  const [writeConsent, setWriteConsent] = useState(false);
  // 2026-12-07: 시작할 때 먼저 묻는다 — 로그인해야 쓰는 앱인가(LoginIntake).
  const [loginIntake, setLoginIntake] = useState<LoginIntakeValue>(DEFAULT_LOGIN_INTAKE);

  function toggleBuiltWith(tool: string) {
    setBuiltWithTools((prev) => (prev.includes(tool) ? prev.filter((x) => x !== tool) : [...prev, tool]));
  }

  const answeredCount = Object.keys(answers).length;
  const questions = result?.questions ?? [];

  // Progress storytelling: while an LLM call is in flight, rotate a status line
  // ("Reading your idea… → Sketching the flow… → Drafting the items…") instead
  // of a bare spinner. A ~1.8s tick cycles the phrase.
  const waiting = isLoading || isGeneratingSpec;
  const [waitTick, setWaitTick] = useState(0);
  useEffect(() => {
    if (!waiting) {
      setWaitTick(0);
      return;
    }
    const timer = setInterval(() => setWaitTick((n) => n + 1), 1800);
    return () => clearInterval(timer);
  }, [waiting]);
  const waitLine = waiting ? rotatingWaitLine(t.interaction.waitLines, waitTick) : "";

  // URL is the source of truth for the chosen branch: /projects/new shows the
  // chooser; ?path=idea|code|spec shows that branch. This makes browser-back
  // and a re-click on the sidebar "new project" link both land on the chooser.
  useEffect(() => {
    const fromUrl = doorFromSearch({ path: searchParams.get("path"), door: searchParams.get("door") });
    setEntryPath(fromUrl?.branch ?? null);
    setEntryDoor(fromUrl?.door ?? null);
    if (fromUrl === null) setStep(1);
    // ?fresh=<nonce> (sidebar "new project" while already here) = full reset:
    // the user asked for a NEW project, so typed state is cleared too.
    if (searchParams.get("fresh")) {
      setIdeaText("");
      setResult(null);
      setSpecResult(null);
      setAnswers({});
      setAppName("");
      setCodeDesc("");
      setBuiltWithTools([]);
      setBuiltWithOther("");
      setRateLimitMsg(null);
    }
  }, [searchParams]);

  // A document dropped anywhere on the site (GlobalDropZone) lands here:
  // prefill the paste box from the sessionStorage hand-off, once.
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [skippedFiles, setSkippedFiles] = useState<string | null>(null);
  useEffect(() => {
    if (searchParams.get("path") !== "spec") return;
    try {
      const text = window.sessionStorage.getItem(DROPPED_DOC_KEY);
      if (text) {
        setIdeaText(text);
        setLoadedFileName(window.sessionStorage.getItem(DROPPED_DOC_NAME_KEY));
        setSkippedFiles(window.sessionStorage.getItem(DROPPED_DOC_SKIPPED_KEY));
        window.sessionStorage.removeItem(DROPPED_DOC_KEY);
        window.sessionStorage.removeItem(DROPPED_DOC_NAME_KEY);
        window.sessionStorage.removeItem(DROPPED_DOC_SKIPPED_KEY);
      }
    } catch {
      /* storage unavailable */
    }
  }, [searchParams]);

  async function handleSpecFiles(fileList: FileList | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    setRateLimitMsg(t.dropzone.reading);
    setSkippedFiles(null);
    const res = await extractDocumentsText(files);
    if (!res.text) {
      const err = res.skipped[0]?.error ?? "read_error";
      const msg =
        err === "media" ? t.dropzone.media
        : err === "hwp_binary" ? t.dropzone.hwpBinary
        : err === "scanned_pdf" ? t.dropzone.scannedPdf
        : err === "empty" ? t.dropzone.empty
        : err === "unsupported" ? t.dropzone.unsupported
        : t.dropzone.readError;
      setRateLimitMsg(msg);
      return;
    }
    setIdeaText(res.text);
    setLoadedFileName(
      res.readNames.length > 1
        ? t.dropzone.multiName.replace("{first}", res.readNames[0]!).replace("{n}", String(res.readNames.length - 1))
        : res.readNames[0]!,
    );
    setSkippedFiles(res.skipped.length > 0 ? res.skipped.map((sk) => sk.fileName).join(", ") : null);
    setRateLimitMsg(null);
  }

  function chooseBranch(id: "idea" | "code" | "spec") {
    setEntryPath(id); // immediate — the effect above re-confirms from the URL
    setStep(1);
    router.push(`/projects/new?path=${id}`);
  }

  /** C-N7 — a door lands on its existing branch; the URL carries the door. */
  function chooseDoor(door: EntryDoor) {
    setEntryPath(doorBranch(door)); // immediate — the effect above re-confirms from the URL
    setEntryDoor(door);
    setStep(1);
    router.push(doorHref(door));
  }

  function backToChooser() {
    router.push("/projects/new");
  }

  /** Prominent "back to the three choices" button, shown on every branch screen. */
  function BackToChooserButton() {
    return (
      <button
        type="button"
        onClick={backToChooser}
        className="mb-6 inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 transition-colors hover:border-gray-300 hover:text-gray-900"
      >
        <span aria-hidden="true">←</span> {t.branch.backToChooser}
      </button>
    );
  }

  async function handleGenerateUnderstanding() {
    if (!ideaText.trim()) {
      setEmptyHint(t.np.emptyIdea);
      return;
    }
    setEmptyHint(null);
    setIsLoading(true);
    setIsFallback(false);
    setRateLimitMsg(null);
    const res = await callWorkspaceApi({
      idea: ideaText,
      context: extraContext,
      ...(rejectedQuestions.length ? { rejectedQuestions } : {}),
      ...(platform ? { platform } : {}),
    });
    if (res.ok) {
      setResult(res.data);
      setIsFallback(res.data.source === "mock-fallback");
      setStep(2);
    } else if (res.error === "rate_limited") {
      setRateLimitMsg(t.common.rateLimited);
    } else if (res.error === "generation_capacity") {
      setRateLimitMsg(generationCapacityText(t, res.resetAt));
    } else {
      // Honest failure: no fabricated draft — say it failed, let them retry.
      setRateLimitMsg(t.errors.llmUnavailable);
    }
    setIsLoading(false);
  }

  // D3: the user says a question doesn't fit. Record it (question + reason),
  // regenerate with that steer folded in, and STAY on step 3 with the fresh
  // set. Answers already given survive (they're keyed by question id in
  // `answers`); the rejected question's own answer is cleared since it's gone.
  async function handleRejectQuestion(rejected: WorkspaceQuestion, reason: string) {
    const nextRejected = [...rejectedQuestions, { question: rejected.question, reason }];
    setRejectedQuestions(nextRejected);
    setAnswers((prev) => {
      const { [rejected.id]: _dropped, ...rest } = prev;
      return rest;
    });
    setIsRegenerating(true);
    setRateLimitMsg(null);
    const res = await callWorkspaceApi({
      idea: ideaText,
      context: extraContext,
      rejectedQuestions: nextRejected,
      ...(platform ? { platform } : {}),
    });
    if (res.ok) {
      setResult(res.data);
      setIsFallback(res.data.source === "mock-fallback");
    } else if (res.error === "rate_limited") {
      setRateLimitMsg(t.common.rateLimited);
    } else if (res.error === "generation_capacity") {
      setRateLimitMsg(generationCapacityText(t, res.resetAt));
    } else {
      setRateLimitMsg(t.errors.llmUnavailable);
    }
    setIsRegenerating(false);
  }

  async function handleGenerateSpec() {
    if (!result) return;
    setIsGeneratingSpec(true);
    setRateLimitMsg(null);
    const answerArray = Object.entries(answers).map(([questionId, answer]) => ({
      questionId,
      answer,
    }));
    const res = await callWorkspaceApi({
      idea: ideaText,
      answers: answerArray,
      context: extraContext,
      ...(platform ? { platform } : {}),
    });
    if (res.ok) {
      setSpecResult(res.data);
      setIsFallback(res.data.source === "mock-fallback");
      setStep(4);
    } else if (res.error === "rate_limited") {
      setRateLimitMsg(t.common.rateLimited);
    } else if (res.error === "generation_capacity") {
      setRateLimitMsg(generationCapacityText(t, res.resetAt));
    } else {
      setRateLimitMsg(t.errors.llmUnavailable);
    }
    setIsGeneratingSpec(false);
  }

  // Spec branch: paste → one-shot conversion → straight to the preview (step 4).
  // No understanding-confirm / question round — a written plan already carries
  // its decisions; asking again is friction.
  async function handleGenerateFromSpec() {
    if (!ideaText.trim()) {
      setEmptyHint(t.np.emptySpec);
      return;
    }
    setEmptyHint(null);
    setIsLoading(true);
    setIsFallback(false);
    setRateLimitMsg(null);
    const res = await callWorkspaceApi({ idea: ideaText });
    if (res.ok) {
      setSpecResult(res.data);
      setIsFallback(res.data.source === "mock-fallback");
      setStep(4);
    } else if (res.error === "rate_limited") {
      setRateLimitMsg(t.common.rateLimited);
    } else if (res.error === "generation_capacity") {
      setRateLimitMsg(generationCapacityText(t, res.resetAt));
    } else {
      setRateLimitMsg(t.errors.llmUnavailable);
    }
    setIsLoading(false);
  }

  /** 입력을 즉시 해석해 무엇으로 읽었는지 보여준다(조용한 오분류 방지). */
  const parsedSubmission = submission.trim() ? parseSubmission(submission) : null;

  function submissionErrorText(error: string): string {
    if (error === "empty") return t.branch.submitErrEmpty;
    if (error === "too_long") return t.branch.submitErrTooLong;
    return t.branch.submitErrUnrecognized;
  }

  /**
   * ★AF-1 (설계 D-1·D-2) — 제출물 하나로 프로젝트를 만들고 곧장 연결한다.
   *
   * 아무것도 더 묻지 않는다. 이름은 제출물에서 가져오고(임시), 스택·의도는 나중에
   * 추론하거나(D-3) 설정에서 고친다(D-7). 여기서 LLM을 부르지 않으므로 실패할
   * 여지도, 기다릴 이유도 없다.
   */
  async function handleSubmitArtifact() {
    if (isCreatingCode) return;
    const parsed = parseSubmission(submission);
    if (!parsed.ok) {
      setSubmitError(submissionErrorText(parsed.error));
      return;
    }
    setIsCreatingCode(true);
    setSubmitError(null);
    setRateLimitMsg(null);

    const id = generateProjectId();
    const userKey = getUserKey();
    saveProject({
      id,
      name: parsed.name,
      description: "",
      createdAt: new Date().toISOString().slice(0, 10),
      spec: { completeness: 0, goal: "", included: [], excluded: [], openDecisions: [] },
      requirements: [],
    });
    saveExtendedProjectData(id, {
      entryPath: "code",
      // C-N7: 문 (c)로 왔으면 의도 확인 카드가 "원래 만들려던 것"을 묻는다.
      // PR #571 검증 결함 10: 값은 순수 함수가 정한다(테스트가 매핑을 고정).
      entryDoor: entryDoorForSave(entryDoor),
      ...(builtWithTools.length ? { builtWithTools } : {}),
    });

    // 프로젝트 행이 커밋되기 전에 소스를 붙이면 소유권 검사에서 404가 나고
    // 링크가 유실된다(과거 "저장소를 다시 연결해 주세요" 도돌이표의 원인).
    const saveRes = await saveProjectToDb({
      id,
      userKey,
      title: parsed.name,
      // 코드 갈래엔 아직 아이디어 문장이 없다. 지어내지 않고 비운다 — 의도는
      // 제출물에서 추론해 사용자 확인을 받는다(D-3, AF-3/AF-4).
      idea: "",
      understood: {},
      productSpec: {},
      items: [],
      builtWith:
        builtWithTools.length || builtWithOther.trim()
          ? { tools: builtWithTools, other: builtWithOther.trim() || undefined }
          : undefined,
      entryPath: "code",
    }).catch(() => null);
    if (saveRes && saveRes.ok === false && saveRes.error === "project_limit") {
      rollBackRefusedProject(id, saveRes);
      setIsCreatingCode(false);
      return;
    }
    if (!saveRes || saveRes.ok !== true) {
      markProjectSyncFailed(id);
      toast.error(t.interaction.syncFailedSaved);
    }

    // 제출물을 소스로 붙인다. 실패해도 프로젝트는 이미 있으므로 연결 화면에서
    // 다시 시도할 수 있다 — 사용자를 처음으로 되돌리지 않는다.
    const connected = await connectProjectSource(id, {
      userKey,
      type: parsed.type,
      reference: parsed.reference,
    }).catch(() => null);

    // ★AF-2 (설계 D-2) — **아무것도 더 묻지 않고** 곧장 1차 검수를 건다.
    //
    // 가치를 먼저 보여주고 그 다음에 묻는 순서다. 앱 주소가 있을 때만 가능하다
    // (화면 검수는 볼 화면이 있어야 한다). 저장소만 넣은 경우엔 프로젝트 화면의
    // need_url 문이 무엇이 더 필요한지 말해 준다(AF-1).
    //
    // 실패는 삼킨다 — 검수는 프로젝트 화면에서 언제든 다시 걸 수 있고, 여기서
    // 막으면 사용자가 아무 데도 못 간다.
    if (parsed.type === "website" && connected?.ok) {
      saveExtendedProjectData(id, { ...writeConsentPatch(writeConsent, new Date().toISOString()), loginProfile: loginIntakeToStore(loginIntake) });
      const first = await runVisualCheck(id, { userKey, locale, ...(writeConsent ? { writeConsent: true as const } : {}), ...loginIntakeBody(loginIntake) }).catch(() => null);
      // Train W — W-2: 단, 오늘 상한·일시 중지는 삼키지 않는다. 사용자는 검수가 시작된 줄
      // 알고 기다리게 된다 — 공손한 실패가 가장 나쁜 침묵이다. 나머지 실패는 종전대로.
      // #558 검증 P2-4: 사용자 잘못이 아니므로 빨간 error가 아닌 info 톤, 바로 화면을 옮기므로
      // 기본 3초보다 오래(SERVICE_GATE_TOAST_MS) 머문다.
      // #558 검증 2차 P2-1: 문장은 받는 순간 한 번만 만든다 — receivedAt을 넘기지 않으므로
      // '지금 다시 할 수 있어요'(시계 차이로 방금 거절된 경우에만 나올 수 있음)는 나오지 않는다.
      if (first && !first.ok) {
        const notice = runErrorNotice(first);
        if (isServiceGateKey(notice.errorKey)) {
          toast.info(
            errorNoticeText(t.visualChecks.runErrors, notice.errorKey, notice.resetAt, t.visualChecks.resetWhen),
            { duration: SERVICE_GATE_TOAST_MS },
          );
        }
      }
    }

    router.push(`/projects/${id}`);
  }

  async function handleSave() {
    const spec = specResult ?? result;
    if (!spec) return;
    const id = generateProjectId();
    saveProject({
      id,
      name: spec.productSpec.productName,
      description: spec.productSpec.oneLine,
      createdAt: new Date().toISOString().slice(0, 10),
      spec: {
        completeness: 60,
        goal: spec.productSpec.problem,
        included: spec.productSpec.included,
        excluded: spec.productSpec.excluded,
        openDecisions: spec.productSpec.openQuestions,
      },
      requirements: spec.items.map((item) => ({
        id: item.id,
        title: item.title,
        status: "not_started" as const,
        category: "feature",
        priority: "must" as const,
      })),
    });
    saveExtendedProjectData(id, {
      productSpec: spec.productSpec,
      itemCriteria: Object.fromEntries(spec.items.map((i) => [i.id, i.criteria ?? []])),
      entryPath: entryPath ?? "idea",
      // C-N7: idea and plan-paste are both door (a).
      entryDoor: "idea",
      ...(builtWithTools.length ? { builtWithTools } : {}),
      ...(platform || githubLevel || aiToolLevel
        ? {
            userProfile: {
              ...(platform ? { platform } : {}),
              ...(githubLevel ? { githubLevel } : {}),
              ...(aiToolLevel ? { aiToolLevel } : {}),
            },
          }
        : {}),
      ...stackProfilePatch(hostingId, hostingOther, dataId, dataOther),
    });
    // Await the D1 persist BEFORE navigating (was fire-and-forget). Same race
    // #258 fixed on the code branch: navigating first leaves the project row
    // uncommitted, so a later repo-link (ownership-gated) 404s forever and the
    // user hits the reconnect loop. Awaiting means the row is in D1 by the time
    // they reach settings to connect a repo.
    const saveRes = await saveProjectToDb({
      id,
      userKey: getUserKey(),
      title: spec.productSpec.productName,
      idea: ideaText,
      understood: spec.understood,
      productSpec: spec.productSpec,
      items: spec.items,
      builtWith:
        builtWithTools.length || builtWithOther.trim()
          ? { tools: builtWithTools, other: builtWithOther.trim() || undefined }
          : undefined,
      // The branch the user chose at the single entry (idea/code/spec).
      entryPath: entryPath ?? "idea",
    }).catch(() => null);
    if (saveRes && saveRes.ok === false && saveRes.error === "project_limit") {
      rollBackRefusedProject(id, saveRes);
      return;
    }
    if (!saveRes || saveRes.ok !== true) { markProjectSyncFailed(id); toast.error(t.interaction.syncFailedSaved); }
    router.push(`/projects/${id}`);
  }

  const progressWidth = { 1: "25%", 2: "50%", 3: "75%", 4: "100%" }[step];
  // The labelled stepper only applies to the full idea flow (4 steps). The code
  // and spec branches are one/two-shot, so they keep the minimal hairline bar.
  const showStepper = entryPath === "idea";

  return (
    <div className="flex flex-col">
      {/* Progress only after a branch is chosen — on the chooser step (step 0)
          the hairline bar rendered a stray oxblood sliver top-left (no progress
          to show yet). */}
      {entryPath !== null &&
        (showStepper ? (
          <WizardStepper t={t} step={step} />
        ) : (
          <div className="h-0.5 bg-gray-100">
            <div className="h-0.5 bg-brand-600 transition-all duration-500" style={{ width: progressWidth }} />
          </div>
        ))}

      <main className="flex flex-1 justify-center px-4 py-12">
        <div className="w-full max-w-2xl">
          {/* Step 0: single entry → "what do you have?" chooser.
              Asks the user's situation, not a "type" — no jargon.
              C-N7 (D-17 amend 2026-09-27): three equal doors — 아이디어가 있어요 /
              만든 앱이 안 돼요 / 만들었는데 생각과 달라요. They sit on the existing
              branches (entry_path stays idea/code/spec for the P1 envelope):
              (a) → idea, (b)(c) → code, (c) carrying ?door=differs. Pasting a
              plan is a variant of door (a), kept as a quiet link below. */}
          {entryPath === null && (
            <div className="mx-auto flex min-h-[60vh] max-w-[34rem] flex-col justify-center">
              <Link href="/projects" className="mb-4 inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-800">
                <span aria-hidden>←</span> {t.nav.allProjects}
              </Link>
              <h1 className="text-2xl font-semibold tracking-tight text-gray-900">{t.branch.title}</h1>
              <p className={`${remainingLine && !blockedInfo ? "mb-2" : "mb-8"} mt-2 text-sm text-gray-500`}>{t.branch.subtitle}</p>
              {remainingLine && !blockedInfo ? (
                <p className="mb-6 text-xs text-gray-500" data-testid="project-quota-remaining">{remainingLine}</p>
              ) : null}
              {blockedInfo ? (
                <ProjectLimitPanel info={blockedInfo} />
              ) : (
              <>
              <div className="space-y-3">
                {ENTRY_DOORS.map((door) => {
                  const [title, desc] =
                    door === "idea"
                      ? [t.branch.ideaTitle, t.branch.ideaDesc]
                      : door === "broken"
                        ? [t.branch.codeTitle, t.branch.codeDesc]
                        : [t.branch.differsTitle, t.branch.differsDesc];
                  return (
                    <button
                      key={door}
                      type="button"
                      onClick={() => chooseDoor(door)}
                      className="card card-select w-full p-5 text-left"
                    >
                      <div className="flex items-start gap-3">
                        <span aria-hidden className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700">
                          <BranchGlyph branch={door} />
                        </span>
                        <div className="min-w-0">
                          <span className="block text-sm font-semibold text-gray-900">{title}</span>
                          <span className="mt-1 block text-xs text-gray-500">{desc}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => chooseBranch("spec")}
                className="mt-5 inline-flex items-center gap-1 self-start text-sm text-gray-500 hover:text-gray-800"
              >
                {t.branch.specLink} <span aria-hidden>→</span>
              </button>
              </>
              )}
            </div>
          )}

          {/* Step 1: idea */}
          {/* CODE branch step 1 — name + builtWith (+ optional one-liner) →
              straight to code connect. No idea step: that's this branch's
              normal path, not a deficit. */}
          {/* ★AF-1 (설계 D-1) — 코드 갈래 첫 화면은 **제출물 한 칸**이다.
              종전엔 이름(필수)+빌더칩+호스팅+데이터+설명+필수동작 여섯 칸이었고,
              정작 사용자가 손에 들고 온 앱 주소·저장소는 **두 화면 뒤**에 있었다.
              필수가 아니어도 보이는 순서가 요구로 읽힌다.
              이름·스택은 이제 제출물에서 알아내거나(D-3) 나중에 고친다(D-7). */}
          {entryPath === "code" && step === 1 && (
            <div className="mx-auto max-w-[34rem]">
              <BackToChooserButton />
              <h1 className="text-2xl font-semibold tracking-tight text-gray-900">{t.branch.codeStepTitle}</h1>
              <p className="mb-8 mt-2 text-sm text-gray-500">
                {entryDoor === "differs" ? t.branch.codeStepSubDiffers : t.branch.codeStepSub}
              </p>

              <label htmlFor="submission" className="mb-1 block text-xs font-semibold text-gray-600">
                {t.branch.submitLabel}
              </label>
              <input
                id="submission"
                type="text"
                value={submission}
                autoFocus
                onChange={(e) => {
                  setSubmission(e.target.value);
                  setSubmitError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && submission.trim() && !isCreatingCode) void handleSubmitArtifact();
                }}
                placeholder={t.branch.submitPlaceholder}
                className="input"
              />
              <p className="mt-1.5 text-xs text-gray-500">{t.branch.submitHint}</p>

              {/* Train N (§8-3): "which tool made this?" belongs to people who
                  already have an app — and even here it is optional and folded,
                  so the one-field entry (AF-1) stays one field. Unanswered =
                  "not sure"; nothing is sent. */}
              <details className="mt-3 rounded-lg border border-gray-100 bg-gray-50/60 px-4 py-2.5">
                <summary className="cursor-pointer text-xs font-medium text-gray-600">{t.builtWith.optionalSummary}</summary>
                <p className="mb-3 mt-2 text-xs text-gray-500">{t.builtWith.hint}</p>
                <div className="flex flex-wrap gap-2">
                  {BUILT_WITH_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => toggleBuiltWith(opt.id)}
                      className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                        builtWithTools.includes(opt.id)
                          ? "border-brand-300 bg-brand-50 text-brand-700"
                          : "border-gray-200 text-gray-600 hover:border-gray-300"
                      }`}
                    >
                      {t.builtWith.tools[opt.labelKey]}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  value={builtWithOther}
                  onChange={(e) => setBuiltWithOther(e.target.value)}
                  placeholder={t.builtWith.otherPlaceholder}
                  className="input mt-3 text-sm"
                />
              </details>

              {/* 무엇으로 읽었는지 즉시 보여준다 — 저장소를 넣었는데 '앱 주소'로
                  읽혔다면 사용자가 바로 안다(조용한 오분류 방지). */}
              {parsedSubmission?.ok && (
                <p className="mt-2 text-xs text-gray-400">
                  {parsedSubmission.type === "github_repo"
                    ? t.branch.submitDetectedRepo
                    : t.branch.submitDetectedSite}
                  <span className="ml-1 font-mono text-gray-500">{parsedSubmission.reference}</span>
                </p>
              )}

              {parsedSubmission?.ok && parsedSubmission.type === "website" && (
                <>
                  <LoginIntake value={loginIntake} onChange={setLoginIntake} locale={locale === "en" ? "en" : "ko"} />
                  <WriteConsentCheckbox checked={writeConsent} onChange={setWriteConsent} locale={locale === "en" ? "en" : "ko"} />
                </>
              )}

              <button
                onClick={() => void handleSubmitArtifact()}
                disabled={isCreatingCode || !loginIntakeReady(loginIntake)}
                aria-busy={isCreatingCode}
                data-loading={isCreatingCode}
                className="btn btn-primary mt-6 w-full py-3"
              >
                {isCreatingCode ? (
                  <>
                    <Spinner /> {t.branch.submitWorking}
                  </>
                ) : (
                  `${t.branch.submitCta} →`
                )}
              </button>

              {submitError && (
                <div className="callout callout-error mt-4 text-sm">{submitError}</div>
              )}
              {rateLimitMsg && (
                <div className="callout mt-4 border-amber-200 bg-amber-50 text-amber-800">{rateLimitMsg}</div>
              )}

              <p className="mt-6 text-center text-xs text-gray-400">{t.branch.submitLater}</p>
            </div>
          )}

          {/* SPEC branch step 1 — paste the plan → one-shot conversion → preview. */}
          {entryPath === "spec" && step === 1 && (
            <div>
              <BackToChooserButton />
              <h1 className="text-2xl font-semibold tracking-tight text-gray-900">{t.branch.specStepTitle}</h1>
              <p className="mb-4 mt-2 text-sm text-gray-500">{t.branch.specStepSub}</p>
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <label className="btn btn-md btn-secondary cursor-pointer">
                  {t.branch.uploadFile}
                  <input
                    type="file"
                    multiple
                    accept={SUPPORTED_ACCEPT}
                    className="hidden"
                    onChange={(e) => void handleSpecFiles(e.target.files)}
                  />
                </label>
                <span className="text-xs text-gray-500">{t.branch.uploadHint}</span>
                {loadedFileName && (
                  <span className="rounded-full border border-green-200 bg-green-50 px-2.5 py-1 text-xs text-green-700">
                    ✓ {loadedFileName}
                  </span>
                )}
                {skippedFiles && (
                  <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs text-amber-700">
                    {t.dropzone.skippedNote.replace("{names}", skippedFiles)}
                  </span>
                )}
              </div>
              <textarea
                value={ideaText}
                onChange={(e) => { setIdeaText(e.target.value); setEmptyHint(null); }}
                placeholder={t.branch.specPastePlaceholder}
                rows={12}
                className="input mb-8 resize-none rounded-lg font-mono text-sm"
              />
              {emptyHint && <p role="alert" className="-mt-6 mb-6 text-sm text-amber-700">{emptyHint}</p>}
              <button
                onClick={handleGenerateFromSpec}
                disabled={isLoading}
                aria-busy={isLoading}
                data-loading={isLoading}
                className="btn btn-primary w-full py-3"
              >
                {isLoading ? (
                  <>
                    <Spinner /> {t.np.reading}
                  </>
                ) : (
                  `${t.branch.specGenerate} →`
                )}
              </button>
              {isLoading && waitLine && <WaitLine text={waitLine} />}
              {rateLimitMsg && <div className="callout mt-4 border-amber-200 bg-amber-50 text-amber-800">{rateLimitMsg}</div>}
              <p className="mt-3 text-center text-xs text-gray-500">{t.np.freeBeta}</p>
            </div>
          )}

          {entryPath === "idea" && step === 1 && (
            <div>
              <BackToChooserButton />
              <h1 className="text-2xl font-semibold tracking-tight text-gray-900">{t.np.step1Title}</h1>
              <p className="mb-8 mt-2 text-sm text-gray-500">{t.np.step1Sub}</p>
              <textarea
                value={ideaText}
                onChange={(e) => { setIdeaText(e.target.value); setEmptyHint(null); }}
                placeholder={t.np.ideaPlaceholder}
                rows={5}
                className="input resize-none rounded-lg"
              />
              {emptyHint && <p role="alert" className="mt-2 text-sm text-amber-700">{emptyHint}</p>}
              <div className="mt-4">
                <p className="mb-2 text-xs text-gray-500">{t.np.examplesLabel}</p>
                <div className="flex flex-col gap-2">
                  {t.np.examples.map((ex, i) => (
                    <button
                      key={i}
                      onClick={() => setIdeaText(ex)}
                      className="rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-left text-sm text-gray-600 transition-all hover:border-brand-300 hover:bg-brand-50"
                    >
                      {ex}
                    </button>
                  ))}
                </div>
              </div>
              {/* D2: extra context. Optional — a place for "I'm the only user",
                  "must work offline", references, so Simsa doesn't have to guess. */}
              <div className="mt-4">
                <label htmlFor="np-extra-context" className="mb-1.5 block text-xs font-medium text-gray-600">
                  {t.np.extraContextLabel}
                </label>
                <textarea
                  id="np-extra-context"
                  value={extraContext}
                  onChange={(e) => setExtraContext(e.target.value)}
                  placeholder={t.np.extraContextPlaceholder}
                  rows={2}
                  className="input resize-none rounded-lg"
                />
              </div>
              {/* #296 Phase 1: onboarding interview — compact, ALL optional.
                  The platform answer seeds the server's honest feasibility
                  verdict; the experience answers are captured for guidance
                  tuning (consumed in a later phase). Never an interrogation. */}
              <div className="mb-8 mt-4 rounded-lg border border-gray-100 bg-gray-50/60 p-4">
                <p className="mb-3 text-xs font-medium text-gray-600">{t.np.interviewTitle}</p>
                <InterviewChipRow
                  label={t.np.platformQ}
                  options={[
                    ["web", t.np.platformWeb],
                    ["mobile", t.np.platformMobile],
                    ["unknown", t.np.platformUnknown],
                  ]}
                  value={platform}
                  onChange={(v) => setPlatform(v as "web" | "mobile" | "unknown")}
                />
                {/* Train N (§8-1, D-17): the GitHub / AI-coding-tool / hosting /
                    data rows were removed from the DEFAULT flow — an idea-only
                    user has no infrastructure to describe, and the words
                    themselves (GitHub, Vercel, Supabase…) read as "you should
                    know this". The state vars stay (default unset) so the save
                    payload shape is unchanged; developer-mode users can still
                    describe their stack later on the prep/settings page. */}
              </div>
              <button
                onClick={handleGenerateUnderstanding}
                disabled={isLoading}
                aria-busy={isLoading}
                data-loading={isLoading}
                className="btn btn-primary w-full py-3"
              >
                {isLoading ? (
                  <>
                    <Spinner /> {t.np.reading}
                  </>
                ) : (
                  `${t.np.generateSpec} →`
                )}
              </button>
              {isLoading && waitLine && <WaitLine text={waitLine} />}
              {rateLimitMsg && <div className="callout mt-4 border-amber-200 bg-amber-50 text-amber-800">{rateLimitMsg}</div>}
              <p className="mt-3 text-center text-xs text-gray-500">{t.np.freeBeta}</p>
            </div>
          )}

          {/* Step 2: understanding */}
          {step === 2 && result && (
            <div>
              <div className="mb-6 flex items-center gap-2">
                <span className="rounded bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700">{t.brand.wordmark}</span>
                <span className="text-sm text-gray-500">{t.np.understood}</span>
                {isFallback && (
                  <span className="rounded border border-amber-100 bg-amber-50 px-2 py-0.5 text-xs text-amber-600">
                    {t.np.draftTag}
                  </span>
                )}
              </div>

              {isFallback && <div className="callout mb-5 border-amber-100 bg-amber-50 text-xs text-amber-700">{t.np.draftNote}</div>}

              {/* Honest heads-ups from the server (P0-A feasibility, coverage) —
                  the feasibility warning tells a non-dev up front when their idea
                  needs a native build the web tools can't fully deliver. */}
              {(result.warnings ?? []).map((w, i) => (
                <div key={i} className="callout mb-3 border-amber-200 bg-amber-50 text-sm leading-relaxed text-amber-800">
                  {w}
                </div>
              ))}

              <UnderstoodCard t={t} understood={result.understood} />

              <button onClick={() => setStep(3)} className="btn btn-primary w-full py-3">
                {t.np.confirmAnswer} →
              </button>
              <button onClick={() => setStep(1)} className="mt-3 w-full text-center text-xs text-gray-500 underline hover:text-gray-600">
                {t.np.editIdea}
              </button>
            </div>
          )}

          {/* Step 3: questions */}
          {step === 3 && (
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-gray-900">{t.np.step3Title}</h2>
              <p className="mb-8 mt-1 text-sm text-gray-500">{t.np.step3Sub}</p>

              {isRegenerating && (
                <div className="callout mb-4 border-brand-100 bg-brand-50 text-xs text-brand-700">{t.np.regenerating}</div>
              )}
              {/* Flow-audit A (2026-07-17): one click accepts every unanswered
                  recommendation — the per-question accept stays for overrides.
                  Cuts the beginner path from ~6 clicks to 1. */}
              {questions.some((q) => !answers[q.id] && q.recommendation) && (
                <button
                  onClick={() =>
                    setAnswers((prev) => {
                      const next = { ...prev };
                      for (const q of questions) {
                        if (!next[q.id] && q.recommendation) next[q.id] = q.recommendation;
                      }
                      return next;
                    })
                  }
                  disabled={isRegenerating}
                  className="btn btn-secondary mb-4 w-full py-2.5 text-sm"
                >
                  {t.np.useAllRecommendations}
                </button>
              )}
              <div className="mb-8 space-y-4" aria-busy={isRegenerating}>
                {questions.map((q, i) => (
                  <ApiQuestionCard
                    key={q.id}
                    t={t}
                    question={q}
                    index={i}
                    total={questions.length}
                    answer={answers[q.id]}
                    disabled={isRegenerating}
                    onAnswer={(val) => setAnswers((prev) => ({ ...prev, [q.id]: val }))}
                    onReject={(reason) => handleRejectQuestion(q, reason)}
                  />
                ))}
              </div>

              {rateLimitMsg && <div className="callout mb-4 border-amber-200 bg-amber-50 text-amber-800">{rateLimitMsg}</div>}
              <div className="flex gap-3">
                <button onClick={() => setStep(2)} className="btn btn-secondary flex-1 py-3">
                  ← {t.np.back}
                </button>
                <button
                  onClick={handleGenerateSpec}
                  disabled={isGeneratingSpec}
                  data-loading={isGeneratingSpec}
                  className="btn btn-primary flex-[2] py-3"
                >
                  {isGeneratingSpec ? (
                    <>
                      <SimsaStampThinking variant="compact" label={t.np.generating} /> {t.np.generating}
                    </>
                  ) : (
                    `${t.np.generateSpec} (${answeredCount}/${questions.length}) →`
                  )}
                </button>
              </div>
              {isGeneratingSpec && (
                <div className="mt-2 space-y-1 text-center">
                  {waitLine && <WaitLine text={waitLine} />}
                  <p className="text-xs text-gray-400">{t.loading.waitHint}</p>
                </div>
              )}
            </div>
          )}

          {/* Step 4: result */}
          {step === 4 && (specResult ?? result) && (
            <>
              {/* Train N (§8-3): the "which tool built this app?" picker used to
                  sit here — asked of people who have not built anything yet. It
                  now lives only on the existing-app (code) branch, collapsed. */}
              {/* Spec branch never visited the question steps — its back goes to
                  the paste screen (step 1). Sending it to step 3 stranded the
                  user on an empty-questions screen with a blank step 2 behind it. */}
              <SpecPreview
                t={t}
                data={(specResult ?? result)!}
                isFallback={isFallback}
                backLabel={entryPath === "spec" ? t.branch.backToPaste : t.np.editQuestions}
                onBack={() => setStep(entryPath === "spec" ? 1 : 3)}
                onSave={handleSave}
              />
            </>
          )}
        </div>
      </main>
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

/** Labelled stepper for the idea flow: "1 Idea → 2 Understand → 3 Questions →
 *  4 Done", current step emphasised. Replaces the bare progress bar. */
function WizardStepper({ t, step }: { t: Dictionary; step: number }) {
  const labels = [
    t.interaction.stepper.idea,
    t.interaction.stepper.understand,
    t.interaction.stepper.questions,
    t.interaction.stepper.done,
  ];
  const steps = buildStepper(step, labels);
  return (
    <div className="border-b border-gray-100 bg-white/60">
      <ol className="mx-auto flex max-w-2xl items-center gap-2 px-4 py-2.5 text-xs">
        {steps.map((s, i) => (
          <li key={s.id} className="flex items-center gap-2">
            <span
              className={`grid h-5 w-5 flex-shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${
                s.isDone
                  ? "bg-brand-600 text-white"
                  : s.isCurrent
                    ? "border-2 border-brand-500 bg-white text-brand-700"
                    : "border border-gray-200 bg-white text-gray-400"
              }`}
              aria-hidden
            >
              {s.isDone ? "✓" : s.index}
            </span>
            <span
              className={
                s.isCurrent
                  ? "font-semibold text-gray-900"
                  : s.isDone
                    ? "text-gray-600"
                    : "text-gray-400"
              }
              aria-current={s.isCurrent ? "step" : undefined}
            >
              {s.label}
            </span>
            {i < steps.length - 1 && <span className="text-gray-300" aria-hidden>→</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 스택 불가지 Phase 1 (D-1, design lock 2026-08-20): 호스팅/데이터 2축 질문.
 *  idea·code 두 갈래가 공용으로 쓴다. 칩 목록은 예시이지 강요가 아니며(D-4),
 *  "other" 선택 시 자유텍스트를 열어 모르는 벤더도 수집한다(D-3). 미응답이면
 *  아무것도 저장하지 않는다 — 소비자 쪽 중립 기본값(D-2)의 전제. */

function WaitLine({ text }: { text: string }) {
  return (
    <div className="mt-3 flex items-center justify-center gap-2 text-xs text-gray-500" role="status" aria-live="polite">
      <span className="relative flex h-2 w-2" aria-hidden>
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand-400 opacity-75 motion-reduce:animate-none" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-brand-500" />
      </span>
      {text}
    </div>
  );
}

function ApiQuestionCard({
  t,
  question,
  index,
  total,
  answer,
  disabled,
  onAnswer,
  onReject,
}: {
  t: Dictionary;
  question: WorkspaceQuestion;
  index: number;
  total: number;
  answer: string | undefined;
  disabled?: boolean;
  onAnswer: (v: string) => void;
  onReject: (reason: string) => void;
}) {
  // D3: local state for the "이 질문 안 맞아요" reason input.
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <div className={`card p-6${disabled ? " pointer-events-none opacity-60" : ""}`}>
      <div className="mb-4 flex items-center gap-2">
        <span className="font-mono text-xs text-gray-500">{index + 1} / {total}</span>
        {answer && answer !== "defer" && <span className="text-xs font-medium text-green-600">✓ {t.np.answered}</span>}
        {answer === "defer" && <span className="text-xs text-gray-500">{t.np.decideLater}</span>}
      </div>
      <p className="mb-4 text-base font-medium leading-snug text-gray-900">{question.question}</p>
      <div className="mb-3 rounded-lg bg-brand-50 px-4 py-3">
        <p className="mb-0.5 text-xs font-semibold text-brand-700">{t.np.recommended}: {question.recommendation}</p>
        <p className="text-xs leading-relaxed text-brand-600">{question.reason}</p>
      </div>
      {/* One-click accept of the already-generated recommendation — no new LLM
          call, no failure mode; the recommendation came honestly with the question. */}
      {question.recommendation && (
        <button
          onClick={() => onAnswer(question.recommendation)}
          className={`mb-5 w-full rounded-lg border px-4 py-2 text-sm font-medium transition-all ${
            answer === question.recommendation
              ? "border-brand-600 bg-brand-600 text-white"
              : "border-brand-200 bg-white text-brand-700 hover:bg-brand-50"
          }`}
        >
          {t.np.useRecommendation}
        </button>
      )}
      <div className="flex flex-wrap gap-2">
        {question.options.map((opt, i) => (
          <button
            key={i}
            onClick={() => onAnswer(opt)}
            className={`rounded-lg border px-4 py-2 text-sm transition-all ${
              answer === opt
                ? "border-brand-600 bg-brand-600 text-white"
                : "border-gray-200 bg-white text-gray-700 hover:border-brand-300 hover:bg-brand-50"
            }`}
          >
            {opt}
          </button>
        ))}
        {/* Freeform + skip are offered on every question — a chip set never
            covers every real answer, and users were getting stranded when none
            fit. The server flags (allowCustom / allowLater) only ever widened
            the choices, so always showing both is a superset that never
            regresses the flagged case. The answer representation ("custom" →
            freeform input, "defer" → skip) is unchanged. */}
        <button
          onClick={() => onAnswer("defer")}
          className={`rounded-lg border px-4 py-2 text-sm transition-all ${
            answer === "defer" ? "border-gray-300 bg-gray-200 text-gray-700" : "border-gray-200 bg-white text-gray-500 hover:bg-gray-50"
          }`}
        >
          {t.np.decideLater}
        </button>
        <button
          onClick={() => onAnswer("custom")}
          className={`rounded-lg border px-4 py-2 text-sm transition-all ${
            answer === "custom" ? "border-gray-800 bg-gray-800 text-white" : "border-gray-200 bg-white text-gray-500 hover:bg-gray-50"
          }`}
        >
          {t.np.customInput}
        </button>
      </div>
      {answer === "custom" && (
        <input
          autoFocus
          type="text"
          placeholder={t.np.typeYourOwn}
          className="input mt-3"
          onBlur={(e) => e.target.value && onAnswer(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const v = (e.target as HTMLInputElement).value;
              if (v) onAnswer(v);
            }
          }}
        />
      )}
      {/* D3: "this question doesn't fit my case". Opens a reason box; submitting
          feeds {question, reason} back so the next generation steers away and
          replaces it — instead of the user rewriting the whole idea. */}
      <div className="mt-4 border-t border-gray-100 pt-3">
        {!rejecting ? (
          <button
            onClick={() => setRejecting(true)}
            className="text-xs text-gray-400 underline hover:text-gray-600"
          >
            {t.np.rejectQuestion}
          </button>
        ) : (
          <div>
            <p className="mb-1.5 text-xs font-medium text-gray-600">{t.np.rejectReasonLabel}</p>
            <textarea
              autoFocus
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t.np.rejectReasonPlaceholder}
              rows={2}
              className="input resize-none rounded-lg text-sm"
            />
            <div className="mt-2 flex gap-2">
              <button
                onClick={() => reason.trim() && onReject(reason.trim())}
                disabled={!reason.trim()}
                className="btn btn-secondary px-3 py-1.5 text-xs"
              >
                {t.np.rejectSubmit}
              </button>
              <button
                onClick={() => { setRejecting(false); setReason(""); }}
                className="px-3 py-1.5 text-xs text-gray-500 hover:text-gray-600"
              >
                {t.np.cancel}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function SpecPreview({
  t,
  data,
  isFallback,
  backLabel,
  onBack,
  onSave,
}: {
  t: Dictionary;
  data: IdeaToSpecDraftResponse;
  isFallback: boolean;
  backLabel: string;
  onBack: () => void;
  onSave: () => void;
}) {
  return (
    <div>
      {/* One success moment: a check icon scale-in when the brief is ready. */}
      <div className="mb-3 flex items-center gap-2.5">
        <span
          className="grid h-8 w-8 flex-shrink-0 place-items-center rounded-full bg-green-500 text-base font-bold text-white simsa-check-in"
          aria-hidden
        >
          ✓
        </span>
        <h2 className="text-xl font-semibold tracking-tight text-gray-900">{t.np.specReady}</h2>
      </div>
      <p className="mb-6 mt-1 text-sm text-gray-500">{t.np.saveNote}</p>

      {isFallback && <div className="callout mb-5 border-amber-100 bg-amber-50 text-xs text-amber-700">{t.np.draftNote}</div>}

      <SpecDraftBody t={t} data={data} />

      <div className="flex gap-3">
        <button onClick={onBack} className="btn btn-secondary flex-1 py-3">
          ← {backLabel}
        </button>
        <button onClick={onSave} className="btn btn-primary flex-[2] py-3">
          {t.np.saveAndStart} →
        </button>
      </div>
    </div>
  );
}

