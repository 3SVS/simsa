// build-fingerprint.mjs — 이 컨테이너가 **어떤 코드로** 돌고 있는지의 지문 (2026-12-06).
//
// 왜: 배포 직후의 검수가 수정 전과 똑같이 틀렸는데(2026-12-06 s-lovable), 그 실행을 옛 컨테이너가 처리했는지
// 새 컨테이너가 처리했는지 기록으로 가릴 수 없었다. RUNNER_REV는 사람이 올려야 해서 빠뜨린 적도 있다(#639·#640).
// 그래서 실행 중인 파일 내용 자체로 지문을 만든다 — 러너 스크립트(*.mjs)와 이미지에 복사된 판단 모듈(src/*.ts).
// 같은 커밋에서 저장소로 계산한 값(repoFingerprint)과 같으면 그 커밋의 코드다.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/** 파일 이름·내용 → 12자 지문. 이름순으로 고정해 순서에 흔들리지 않는다. */
export function fingerprintOf(files) {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    h.update(f.name);
    h.update("\0");
    h.update(f.bytes);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

const read = (dir, names) => names.map((n) => ({ name: basename(n), bytes: readFileSync(join(dir, n)) }));

/** 이미지 안에서: /runner/*.mjs + /runner/src/*.ts. */
export function containerFingerprint(dir) {
  const mjs = readdirSync(dir).filter((n) => n.endsWith(".mjs"));
  const srcDir = join(dir, "src");
  const ts = existsSync(srcDir) ? readdirSync(srcDir).filter((n) => n.endsWith(".ts")) : [];
  return fingerprintOf([...read(dir, mjs), ...read(srcDir, ts)]);
}

/** 저장소에서: Dockerfile이 이미지에 복사하는 바로 그 파일들(같은 커밋이면 containerFingerprint와 같은 값). */
export function repoFingerprint(centralPlaneDir) {
  const docker = readFileSync(join(centralPlaneDir, "inspector-container", "Dockerfile"), "utf8");
  const copied = docker.split("\n").filter((l) => /^\s*COPY\s/.test(l)).join(" ");
  const mjs = [...copied.matchAll(/apps\/central-plane\/inspector-container\/([\w.-]+\.mjs)/g)].map((m) => m[1]);
  const ts = [...copied.matchAll(/apps\/central-plane\/src\/([\w.-]+\.ts)/g)].map((m) => m[1]);
  return fingerprintOf([...read(join(centralPlaneDir, "inspector-container"), [...new Set(mjs)]), ...read(join(centralPlaneDir, "src"), [...new Set(ts)])]);
}
