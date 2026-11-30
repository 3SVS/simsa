"use client";

import { useEffect, useState } from "react";

/**
 * 브라우저에 올라온 뒤에만 자식을 그린다.
 *
 * 2026-11-30 라이브 실측: 프로젝트 화면들이 그리는 도중에 localStorage(이 브라우저에 저장된 프로젝트)를
 * 읽는다. 서버는 저장소가 없어 "불러오는 중"을 그리고 브라우저는 첫 그리기부터 내용을 그려서, 프로젝트
 * 화면을 열 때마다 React가 "서버가 그린 것과 다르다"(#418) 오류를 내고 화면 전체를 다시 그렸다.
 * 서버와 브라우저의 첫 그리기를 같은 것(불러오는 중)으로 맞춘다 — 화면마다 고치지 않고 한 곳에서.
 */
export function ClientOnly({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) {
    return (
      <div className="flex justify-center py-16" aria-busy="true">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-gray-200 border-t-gray-500" />
      </div>
    );
  }
  return <>{children}</>;
}
