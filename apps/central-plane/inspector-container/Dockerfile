# Stage 263 — SimsaInspector container: Playwright + Chromium visual runner.
#
# Spawned by the Worker (apps/central-plane/src/inspector-container.ts) via the
# INSPECTOR Durable-Object binding when POST /workspace/projects/:id/
# visual-checks/run fires. Executes the Simsa deep-flow visual completion
# check (same logic as tools/simsa-completion-loop-spike/visual-run.mjs) in a
# real headless Chromium, uploads screenshots + video to the Stage 261
# evidence endpoint, then reports the verdict to /internal/visual-check-done.
#
# Build context: repo root (wrangler.toml image_build_context = "../.."), same
# as the autofix sandbox container. Built in CI by deploy-central-plane.yml.
#
# BASE IMAGE: the mcr playwright tag MUST match the `playwright` npm version
# installed below AND the version pinned in
# tools/simsa-completion-loop-spike/package.json — the browsers baked into the
# image at /ms-playwright are only guaranteed compatible with that exact
# library version. test/inspector-invariants.test.mjs pins this alignment.
#
# CODE-IN STRATEGY: unlike the sandbox container (full pnpm workspace build),
# this image compiles ONLY the canonical, dependency-free Simsa modules
# (src/visual-flow-plan.ts + src/nondev-report.ts + src/signup-plan.ts) with a
# standalone tsc.
# Why not mirror the full workspace build: (1) the playwright base is already
# ~2 GB and a full monorepo node_modules would push the image past the 4 GB
# disk of the "basic" container instance; (2) the runner needs exactly these
# two pure modules — nothing else from central-plane runs in the container.
# The sources are the SAME files the Worker builds, so logic stays lock-step.
#
# IMAGE LAYOUT:
#   /runner                  — app root (package.json type:module)
#   /runner/server.mjs       — HTTP entry (the container's only API)
#   /runner/inspector-run.mjs— Playwright deep-flow executor
#   /runner/safety.mjs       — forbidden-action classifier (from the spike)
#   /runner/signup-run.mjs   — 일회용 계정 가입 실행(로그인 뒤 검수)
#   /runner/dist/            — compiled visual-flow-plan.js + nondev-report.js + signup-plan.js
#
# RUNTIME: job payload arrives over POST /run (no secrets baked into the
# image); evidence + callbacks use the URLs/token carried in the payload.

FROM mcr.microsoft.com/playwright:v1.60.0-jammy

WORKDIR /runner

# package.json first (type:module + pinned playwright/typescript versions).
COPY apps/central-plane/inspector-container/package.json ./package.json
RUN npm install --no-package-lock --loglevel=error

# Canonical Simsa modules — compiled in-image from apps/central-plane/src so
# the container always runs the exact logic the repo ships.
# 2026-10-23 v2 S4~S7: 턴 프롬프트·파서(v2-agent) · 판정 후처리·원인(v2-judge) · 리포트 변환(v2-report).
# 2026-10-21 v2 S1·S2·S3: 증거물 저장소·기계 검증기(evidence-chain) · 정찰 판단(recon) · AC 선행 조건(ac-semantics) · 가설·계획(v2-plan) — S4에서 실행기가 쓴다.
COPY apps/central-plane/src/visual-flow-plan.ts apps/central-plane/src/nondev-report.ts apps/central-plane/src/signup-plan.ts apps/central-plane/src/agent-inspection.ts apps/central-plane/src/evidence-chain.ts apps/central-plane/src/recon.ts apps/central-plane/src/ac-semantics.ts apps/central-plane/src/v2-plan.ts apps/central-plane/src/v2-agent.ts apps/central-plane/src/v2-judge.ts apps/central-plane/src/v2-report.ts ./src/
RUN npx tsc src/visual-flow-plan.ts src/nondev-report.ts src/signup-plan.ts src/agent-inspection.ts src/evidence-chain.ts src/recon.ts src/ac-semantics.ts src/v2-plan.ts src/v2-agent.ts src/v2-judge.ts src/v2-report.ts \
    --outDir dist --module nodenext --moduleResolution nodenext \
    --target es2022 --skipLibCheck

# Runner scripts (plain .mjs — no TS build step for the runtime shell).
COPY apps/central-plane/inspector-container/server.mjs ./server.mjs
# 2026-12-06: 실행 중인 코드의 지문(검수 기록에 남는다).
COPY apps/central-plane/inspector-container/build-fingerprint.mjs ./build-fingerprint.mjs
COPY apps/central-plane/inspector-container/inspector-run.mjs ./inspector-run.mjs
COPY apps/central-plane/inspector-container/safety.mjs ./safety.mjs
# 일회용 계정으로 로그인 뒤까지 들어가는 실행 모듈(판단은 dist/signup-plan.js에 있다).
COPY apps/central-plane/inspector-container/signup-run.mjs ./signup-run.mjs
# A5.2: AC then 대조(순수, 의존성 0).
COPY apps/central-plane/inspector-container/acceptance-observe.mjs ./acceptance-observe.mjs
COPY apps/central-plane/inspector-container/click-target.mjs ./click-target.mjs
# 2026-12-04: 칸이 여러 개인 양식을 끝까지 채워 내 보는 실행 모듈(판단은 dist/visual-flow-plan.js).
COPY apps/central-plane/inspector-container/form-drive.mjs ./form-drive.mjs
# 2026-10-05 agent 엔진(수용 기준 실행기): 실행기 · Playwright 드라이버 · Worker LLM 프록시 클라이언트.
COPY apps/central-plane/inspector-container/agent-run.mjs ./agent-run.mjs
COPY apps/central-plane/inspector-container/agent-driver.mjs ./agent-driver.mjs
COPY apps/central-plane/inspector-container/agent-llm.mjs ./agent-llm.mjs
COPY apps/central-plane/inspector-container/single-file-fix.mjs ./single-file-fix.mjs
# 2026-10-21 v2 S2 정찰 수집기(같은 출처 GET만, 실행 없음).
COPY apps/central-plane/inspector-container/recon-collect.mjs ./recon-collect.mjs
# 2026-10-23 v2 S7 실행기(장비 키 전용, V-8) — server.mjs가 agent.version "v2"일 때만 읽는다.
COPY apps/central-plane/inspector-container/agent-v2-run.mjs ./agent-v2-run.mjs

# Writable scratch space for per-run screenshots/video.
RUN mkdir -p /var/lib/simsa && chmod 770 /var/lib/simsa

EXPOSE 8080

CMD ["node", "/runner/server.mjs"]
