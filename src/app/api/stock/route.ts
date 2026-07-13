import { NextRequest, NextResponse } from "next/server";
import { queryStock } from "@/lib/ekStock";

// 서버 전용 env(EK_LOGIN_*) 사용 → 절대 정적 렌더/캐시 금지
export const dynamic = "force-dynamic";

// 원단명 기본 validation: 영문/숫자/공백/괄호/&/./-/# 1~40자
const FABRIC_RE = /^[A-Za-z0-9()&.\-#\s]{1,40}$/;
// 색상 코드: 영숫자/-/. 1~20자
const COLOR_RE = /^[A-Za-z0-9.\-]{1,20}$/;

/**
 * GET /api/stock?fabric=ABYSS         → 시리즈 전체 재고
 * GET /api/stock?fabric=ABYSS&color=50 → 해당 색상 항목만 반환 + matched 플래그
 *   (color 지정 시 items에는 그 색상 항목만 포함. 없으면 items=[], matched=false)
 *   발수((T)) 항목은 응답에서 제외한다.
 *
 * ⚠️ 단위: EK 원본 재고 수량은 미터(M)이지만, 응답의 모든 수량성 숫자
 *   (stock, maxRoll, inTransit, rollBatches quantities/total)는
 *   야드(Y)로 변환된 값이다 (1m = 1.0936132983377078yd, ekStock.ts 참고).
 *
 * 응답: { fabric, color?, matched?, cached, fetchedAt, count,
 *         items:[{code,color,stock,maxRoll,inTransit,isWaterproof,rawSeries?,rollBatches?}] }
 *   수량 단위는 모두 야드(Y). rollBatches: Batch 번호별 롤 수량 묶음
 *   [{batch,quantities,total}] (일반재고만). 내부용 chanpinId 는 응답에서 제외한다.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const fabric = (sp.get("fabric") || "").trim();
  const color = (sp.get("color") || "").trim();

  if (!fabric) {
    return NextResponse.json({ error: "fabric 파라미터가 필요합니다" }, { status: 400 });
  }
  if (!FABRIC_RE.test(fabric)) {
    return NextResponse.json({ error: "유효하지 않은 fabric 값입니다" }, { status: 400 });
  }
  if (color && !COLOR_RE.test(color)) {
    return NextResponse.json({ error: "유효하지 않은 color 값입니다" }, { status: 400 });
  }

  try {
    const { items, fetchedAt, cached } = await queryStock(fabric);

    // 발수((T)) 재고는 고객 화면에 노출하지 않는다. 색상 코드 없는 항목도 제외.
    const visible = items.filter((it) => !it.isWaterproof && it.color);

    let result = visible;
    let matched: boolean | undefined;
    if (color) {
      const c = color.toLowerCase();
      // color 지정 시 해당 색상 항목만 반환 (다른 색상 재고는 노출하지 않음)
      const hit = visible.filter((it) => it.color.toLowerCase() === c);
      matched = hit.length > 0;
      result = hit;
    }

    return NextResponse.json({
      fabric,
      color: color || undefined,
      matched,
      cached,
      fetchedAt: new Date(fetchedAt).toISOString(),
      count: result.length,
      items: result.slice(0, 50),
    });
  } catch {
    // secret 노출 방지: 상세 사유/원본 에러 메시지 노출 안 함
    return NextResponse.json(
      { error: "재고 정보를 불러오지 못했습니다" },
      { status: 500 }
    );
  }
}
