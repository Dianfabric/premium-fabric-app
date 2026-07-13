import { NextRequest, NextResponse } from "next/server";
import {
  querySupplierStock,
  queryAllSupplierStock,
  isSupplier,
  isUnit,
  isValidQ,
  isValidColor,
  type Unit,
} from "@/lib/supplierStock";

// 서버 전용 env(EK_/QBH_/SYMPHONY_LOGIN_*) 사용 → 정적 렌더/캐시 금지
export const dynamic = "force-dynamic";

/**
 * GET /api/supplier-stock?supplier=ek|ricky|qbh|symphony|all&q=<query>&color=<opt>&unit=Y|M&detail=true
 *
 * - supplier: 생략 또는 "all" 이면 4개 공급사 병렬 조회. q 는 필수.
 * - color: 지정 시 추출 색상(EK/RICKY/QBH 마지막 dash 뒤, SYMPHONY color.name)이
 *   정확히 일치(대소문자 무시)하는 항목만 반환.
 * - unit: 응답 items 는 항상 M/Y 값을 모두 담으며 unit 은 요청 단위 표기용.
 * - detail: "true"/"1" 이면 롤/LOT(BATCH) 상세(items[].rollBatches)까지 조회. 기본은
 *   총 재고만 담은 가벼운 응답으로, rollBatches 를 포함하지 않는다(EK/RICKY/QBH/SYMPHONY 지원).
 * - includeTransit: "true"/"1" 이면 입고예정(inTransitM/Y)/중국재고(inChinaM/Y)까지 노출.
 *   기본(false)은 고객용 응답으로, 이 내부/가용성 필드를 items 에서 제외한다.
 *
 * 응답(단일): { query:{supplier,q,color,unit,detail,includeTransit}, fetchedAt, count, items }
 * 응답(all):  { query:{supplier:"all",...,detail,includeTransit}, fetchedAt,
 *              suppliers:[{supplier,ok,count,error?}], count, items }
 *
 * ⚠️ 업스트림 URL / 쿠키 / 토큰 / 원본 인증 응답 / 시크릿 파생 정보는 노출하지 않는다.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const supplierRaw = (sp.get("supplier") || "").trim().toLowerCase();
  const q = (sp.get("q") || "").trim();
  const color = (sp.get("color") || "").trim();
  const unitRaw = (sp.get("unit") || "Y").trim().toUpperCase();
  const detailRaw = (sp.get("detail") || "").trim().toLowerCase();
  const detail = detailRaw === "true" || detailRaw === "1";
  const includeTransitRaw = (sp.get("includeTransit") || "").trim().toLowerCase();
  const includeTransit = includeTransitRaw === "true" || includeTransitRaw === "1";

  if (!q) {
    return NextResponse.json({ error: "q 파라미터가 필요합니다" }, { status: 400 });
  }
  if (!isValidQ(q)) {
    return NextResponse.json({ error: "유효하지 않은 q 값입니다" }, { status: 400 });
  }
  if (color && !isValidColor(color)) {
    return NextResponse.json({ error: "유효하지 않은 color 값입니다" }, { status: 400 });
  }
  const unit: Unit = isUnit(unitRaw) ? unitRaw : "Y";

  // supplier 생략 → all (q 존재 시). "all" 명시도 동일.
  const supplier = supplierRaw === "" ? "all" : supplierRaw;
  if (supplier !== "all" && !isSupplier(supplier)) {
    return NextResponse.json({ error: "유효하지 않은 supplier 값입니다" }, { status: 400 });
  }

  const fetchedAt = new Date().toISOString();

  if (supplier === "all") {
    const outcomes = await queryAllSupplierStock({
      q,
      color: color || undefined,
      unit,
      detail,
      includeTransit,
    });
    const items = outcomes.flatMap((o) => o.items);
    return NextResponse.json({
      query: { supplier: "all", q, color: color || undefined, unit, detail, includeTransit },
      fetchedAt,
      suppliers: outcomes.map((o) => ({
        supplier: o.supplier,
        ok: o.ok,
        count: o.count,
        error: o.error,
      })),
      count: items.length,
      items,
    });
  }

  try {
    const items = await querySupplierStock({
      supplier,
      q,
      color: color || undefined,
      unit,
      detail,
      includeTransit,
    });
    return NextResponse.json({
      query: { supplier, q, color: color || undefined, unit, detail, includeTransit },
      fetchedAt,
      count: items.length,
      items,
    });
  } catch {
    // secret 노출 방지: 상세 사유 노출 안 함
    return NextResponse.json(
      { error: "재고 정보를 불러오지 못했습니다" },
      { status: 500 }
    );
  }
}
