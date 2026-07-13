# PREMIUM FABRIC — 프리미엄 원단 컬렉션

인테리어 디자이너를 위한 프리미엄 원단 컬렉션 웹앱입니다.
사진 한 장으로 원하는 원단의 대체 원단을 찾아주는 **AI 대체 원단찾기**를 제공합니다.

## 주요 기능

- **원단 컬렉션** — 프리미엄 원단 목록. 색상 필터, 정렬, 페이지네이션.
- **AI 대체 원단찾기** — 이미지 업로드(또는 Ctrl+V 붙여넣기)로 유사 텍스처·패턴·색상의 대체 원단 검색. CLIP / DINOv2 임베딩 + RGB·LAB 색상 매칭 + Gemini·GPT-4o 랭킹.
- **상세 페이지** — 컬러웨이 갤러리(호버 프리뷰), 스펙, 카카오톡 문의 연결.

## 노출 범위 (프리미엄 원단 전체)

이 앱은 지정 공급사 원단 전체를 고객에게 노출합니다. 노출 기준:

```
노출 대상 = fabrics.supplier IN ('EK','EK UNIQUE')
```

- 노출 필터는 `src/lib/visibility.ts` (`applySupplierFilter`, `getVisibleSupplierFabricIds`, `getHiddenFabricIds`)에서 관리.
- 목록/상세/검색(텍스트·이미지·RPC)의 모든 경로에 동일하게 적용되며 total/count도 같은 기준이다.
- 고객-facing UI에는 공급사명을 직접 표기하지 않고 **PREMIUM FABRIC**만 표기한다.

## 시작하기

```bash
npm install
npm run dev
```

[http://localhost:3000](http://localhost:3000) 접속.

빌드:

```bash
npm run build
npm run start
```

## 환경 변수

`.env.local`:

```
NEXT_PUBLIC_SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
# AI 검색 (임베딩·랭킹)에 사용
OPENAI_API_KEY=...
GEMINI_API_KEY=...
# 실시간 재고 조회 (서버 전용 — 클라이언트 노출 금지)
EK_LOGIN_ID=...
EK_LOGIN_PW=...
```

## 스택

- **Next.js** (App Router) + React + TypeScript + Tailwind
- **Supabase** (Postgres + pgvector RPC 검색)
- **CLIP / DINOv2** 이미지 임베딩, **Gemini · GPT-4o** 색상·패턴 분류/랭킹, **Sharp** 이미지 처리

## 디렉터리

- `src/lib/visibility.ts` — 노출 필터 (지정 supplier + 숨김 제외)
- `src/app/api/search/route.ts` — 검색 API (GET: 목록/필터, POST: CLIP 이미지검색)
- `src/app/api/search-dino/route.ts` — DINOv2 이미지검색
- `src/app/api/search-v3/route.ts` — Soft Scoring(글로벌+크롭+LAB) 검색
- `src/app/api/fabrics/[id]/route.ts` — 원단 상세 + 컬러웨이 variants
- `src/lib/ekStock.ts` · `src/app/api/stock/route.ts` — 실시간 재고 조회 (서버 전용)
- `src/app/fabrics/page.tsx` — 목록 페이지, `src/app/search*/page.tsx` — 검색 페이지

## Roadmap

- [x] 실시간 재고 체크 (상세 페이지 — `GET /api/stock?fabric=&color=`)
- [ ] 로그인 (회원 계정)
- [ ] 장바구니
- [ ] 결제
