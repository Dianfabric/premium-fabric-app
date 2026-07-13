"use client";

import { useEffect, useState, useCallback } from "react";
import { useParams, useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import ImageLightbox from "@/components/ImageLightbox";
import type { Fabric } from "@/lib/types";

interface ColorVariant {
  id: string;
  name: string;
  color_code: string;
  image_url: string | null;
  price_per_yard: number | null;
}

interface RollBatch {
  batch: string;
  quantities: number[];
  total: number;
}

interface StockItem {
  code: string;
  color: string;
  stock: number | null;
  maxRoll: number | null;
  inTransit: number | null;
  isWaterproof?: boolean;
  rollBatches?: RollBatch[];
}

// 수량 표시(야드 단위): null/undefined → "-", 아니면 숫자 뒤 "Y".
// API 응답은 이미 M→Y 변환된 값(소수 2자리). 롤 상세 정확도를 위해 최대 2자리까지
// 표시하고 불필요한 trailing zero 는 제거한다 (예: 535Y, 0.87Y, 9.62Y).
function fmtQty(n: number | null | undefined): string {
  if (n === null || n === undefined) return "-";
  const s = Number.isInteger(n)
    ? n.toLocaleString()
    : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return `${s}Y`;
}

// 재고 요약 카드 — 재고 수량 하나만 넓게 표시
function StockSummary({ item }: { item: StockItem }) {
  return (
    <div className="bg-[rgba(30,42,58,0.04)] rounded-xl px-4 py-4 text-center">
      <div className="text-[11px] text-gray-500 mb-1">재고 수량</div>
      <div className="text-2xl font-extrabold text-[#1E2A3A]">{fmtQty(item.stock)}</div>
    </div>
  );
}

// 원단 롤수량 상세 리스트 — 현재 컬러 일반재고의 실제 Batch별 롤 야드 수량.
// 오른쪽 "원단 롤수량 확인하기" 버튼을 누르면 왼쪽 이미지 영역 아래 카드로 렌더된다.
// 발수((T)) 재고는 API에서 이미 제외되어 넘어오지 않는다.
// EK `/Product/Item?id={Chanpin_id}` 상세 HTML의 Batch 테이블을 파싱해 표시한다.
function RollDetails({ items, colorCode }: { items: StockItem[]; colorCode?: string | null }) {
  const batches = items.flatMap((it) => it.rollBatches ?? []);

  return (
    <div className="mt-4 rounded-2xl border border-amber-300 bg-amber-50 overflow-hidden">
      <div className="px-4 py-3 border-b border-amber-200 bg-amber-100/60">
        <h3 className="font-bold text-[14px] text-[#1E2A3A]">
          원단 롤수량{colorCode ? ` — #${colorCode}` : ""}
        </h3>
      </div>
      <div className="divide-y divide-amber-200/70">
        {batches.length > 0 ? (
          batches.map((b) => (
            <div key={b.batch} className="px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3 mb-1">
                <span className="text-[11px] font-bold text-gray-500">LOT(BATCH)</span>
                <span className="font-extrabold text-[#1E2A3A] tabular-nums">{b.batch}</span>
              </div>
              <div className="text-[#1E2A3A] font-bold tabular-nums leading-relaxed break-words">
                {b.quantities.map((q) => fmtQty(q)).join(" + ")}
              </div>
              <div className="mt-1 text-[11px] text-gray-500 text-right">
                합계 {fmtQty(b.total)}
              </div>
            </div>
          ))
        ) : (
          <div className="px-4 py-3 text-sm text-gray-500">
            롤수량 상세 정보가 없습니다.
          </div>
        )}
      </div>
    </div>
  );
}

export default function FabricDetailPage() {
  const { id } = useParams();
  const router = useRouter();
  const [fabric, setFabric] = useState<Fabric | null>(null);
  const [colorVariants, setColorVariants] = useState<ColorVariant[]>([]);
  const [loading, setLoading] = useState(true);
  const [showLightbox, setShowLightbox] = useState(false);
  const [hoverImage, setHoverImage] = useState<string | null>(null);
  const [hoverColor, setHoverColor] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null); // 현재 선택된 컬러 (페이지 이동 없이 교체)
  // 실시간 재고 (원단명 단위로 1회 조회 후, 컬러 전환 시 클라이언트에서 재필터)
  const [stockItems, setStockItems] = useState<StockItem[]>([]);
  const [stockLoading, setStockLoading] = useState(false);
  const [stockError, setStockError] = useState(false);
  const [stockFetchedAt, setStockFetchedAt] = useState<string | null>(null);
  const [showRollDetails, setShowRollDetails] = useState(false); // 원단 롤수량 상세 펼침 여부

  useEffect(() => {
    if (!id) return;
    fetch(`/api/fabrics/${id}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) throw new Error(data.error);
        const { colorVariants: variants, ...fabricData } = data;
        setFabric(fabricData);
        setColorVariants(variants || []);
      })
      .catch(() => setFabric(null))
      .finally(() => setLoading(false));
  }, [id]);

  // 현재 선택된 컬러의 색상코드 (selId 우선, 없으면 원단 자신)
  const fabricName = fabric?.name;
  let selColorCode: string | null = null;
  if (fabric) {
    if (selId && selId !== fabric.id) {
      selColorCode = colorVariants.find((v) => v.id === selId)?.color_code ?? fabric.color_code;
    } else {
      selColorCode = fabric.color_code;
    }
  }

  // 원단명 + 현재 컬러 기준으로 실시간 재고 조회 (컬러 전환 시 재조회)
  useEffect(() => {
    if (!fabricName) return;
    let alive = true;
    setStockLoading(true);
    setStockError(false);
    setStockItems([]);
    setStockFetchedAt(null);
    const q = new URLSearchParams({ fabric: fabricName });
    if (selColorCode) q.set("color", selColorCode);
    fetch(`/api/stock?${q.toString()}`)
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((data) => {
        if (!alive) return;
        setStockItems(Array.isArray(data.items) ? data.items : []);
        setStockFetchedAt(data.fetchedAt || null);
      })
      .catch(() => {
        if (alive) setStockError(true);
      })
      .finally(() => {
        if (alive) setStockLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [fabricName, selColorCode]);

  if (loading) {
    return (
      <div className="pt-14 pb-16 flex justify-center">
        <div className="w-8 h-8 border-3 border-[#1E2A3A] border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!fabric) {
    return (
      <div className="pt-14 pb-16 text-center">
        <p className="text-gray-500 mb-4">원단을 찾을 수 없습니다</p>
        <Link href="/fabrics" className="text-[#1E2A3A] underline">
          원단 목록으로 돌아가기
        </Link>
      </div>
    );
  }

  // 조성 문자열 만들기
  const compositions: string[] = [];
  if (fabric.pl_percent > 0) compositions.push(`${fabric.pl_percent}%polyester`);
  if (fabric.co_percent > 0) compositions.push(`${fabric.co_percent}%cotton`);
  if (fabric.li_percent > 0) compositions.push(`${fabric.li_percent}%linen`);
  if (fabric.other_percent > 0) compositions.push(`${fabric.other_percent}%other`);
  const compositionStr =
    fabric.composition_note || compositions.join(" ") || "-";

  // 같은 디자인의 전체 컬러 (자기 + 변형). 컬러 클릭 시 페이지 이동 없이 이걸로 교체.
  const allColors = [
    { id: fabric.id, color_code: fabric.color_code, image_url: fabric.image_url, price_per_yard: fabric.price_per_yard },
    ...colorVariants.map((v) => ({ id: v.id, color_code: v.color_code, image_url: v.image_url, price_per_yard: v.price_per_yard })),
  ];
  const current = allColors.find((c) => c.id === selId) || allColors[0];
  // 표시 이미지/색번호: hover(임시 미리보기) 우선, 없으면 선택된 컬러
  const dispImage = hoverImage || current.image_url;
  const dispColor = hoverColor || current.color_code;
  const pricePerMeter = current.price_per_yard
    ? Math.round(current.price_per_yard * 1.094)
    : null;

  // stockItems는 이미 현재 컬러로 필터되어 있음 (API color 파라미터).
  // 발수((T)) 재고는 API에서 이미 제외되어 넘어오지 않는다.
  const regularItems = stockItems;
  const curColorKey = (current.color_code || "").trim().toLowerCase();
  // 현재 컬러의 재고 → 아무 재고 → 없으면 null
  const currentStock =
    regularItems.find((it) => it.color.toLowerCase() === curColorKey) ||
    regularItems[0] ||
    null;

  return (
    <div className="pt-14 pb-16 max-w-5xl mx-auto px-4">
      {/* 뒤로가기 */}
      <button
        onClick={() => router.back()}
        className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-900 mb-6 transition-colors"
      >
        <span>←</span> 원단 목록
      </button>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-10">
        {/* 라이트박스 */}
        {showLightbox && current.image_url && (
          <ImageLightbox
            images={[{
              src: current.image_url,
              name: fabric.name,
              colorCode: current.color_code,
              patternDetail: fabric.pattern_detail || undefined,
              fabricType: fabric.fabric_type || undefined,
              price: current.price_per_yard || undefined,
            }]}
            currentIndex={0}
            onClose={() => setShowLightbox(false)}
          />
        )}

        {/* 왼쪽: 이미지 + 컬러웨이 */}
        <div>
          <div
            className="relative aspect-square bg-gray-100 rounded-2xl overflow-hidden cursor-pointer hover:opacity-90 transition-opacity"
            onClick={() => setShowLightbox(true)}
          >
            {dispImage ? (
              <Image
                src={dispImage}
                alt={`${fabric.name}-${dispColor}`}
                fill
                className="object-cover"
                sizes="(max-width: 768px) 100vw, 50vw"
                priority
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-gray-400">
                No Image
              </div>
            )}
            {dispColor && (
              <span className="absolute top-3 left-3 bg-black/70 text-white text-xs font-semibold px-3 py-1 rounded-lg">
                {dispColor}
              </span>
            )}
          </div>

          {/* 원단 롤수량 리스트 — 오른쪽 버튼(showRollDetails)으로 펼침. 현재 컬러 일반재고만 표시 */}
          {showRollDetails && currentStock && regularItems.length > 0 && (
            <RollDetails items={regularItems} colorCode={current.color_code} />
          )}
        </div>

        {/* 오른쪽: 정보 */}
        <div className="flex flex-col gap-5">
          {/* 제목 */}
          <div>
            <h1 className="text-2xl font-extrabold mb-1">
              {fabric.name}
              {current.color_code && (
                <span className="text-gray-400 font-bold ml-2">#{current.color_code}</span>
              )}
            </h1>
            <p className="text-sm text-gray-500">
              {fabric.fabric_type || "원단"} · {compositionStr}
            </p>
            {/* 태그 */}
            <div className="flex gap-2 flex-wrap mt-3">
              {fabric.fabric_type && (
                <span className="text-xs font-semibold text-[#1E2A3A] bg-[rgba(30,42,58,0.06)] px-3 py-1 rounded-lg">
                  {fabric.fabric_type}
                </span>
              )}
              {fabric.pattern_detail && (
                <span className="text-xs font-semibold text-white bg-[#1E2A3A] px-3 py-1 rounded-lg">
                  {fabric.pattern_detail}
                </span>
              )}
              {fabric.usage_types?.map((u) => (
                <span
                  key={u}
                  className="text-xs font-semibold text-[#1E2A3A] bg-[rgba(30,42,58,0.06)] px-3 py-1 rounded-lg"
                >
                  {u}
                </span>
              ))}
            </div>
          </div>

          {/* 다른 컬러웨이 — 제목 바로 아래 */}
          {colorVariants.length > 0 && (
            <div>
              <p className="text-xs font-bold text-gray-500 mb-2">
                다른 컬러 ({colorVariants.length + 1}개)
              </p>
              <div className="flex gap-2 flex-wrap">
                {/* 같은 디자인 컬러 — 클릭 시 페이지 이동 없이 이미지/번호/단가 교체 */}
                {allColors.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => setSelId(c.id)}
                    onMouseEnter={() => { setHoverImage(c.image_url); setHoverColor(c.color_code); }}
                    onMouseLeave={() => { setHoverImage(null); setHoverColor(null); }}
                    className={`relative w-14 h-14 rounded-lg overflow-hidden transition-all ${
                      current.id === c.id ? "ring-2 ring-[#1E2A3A]" : "border border-gray-200 hover:ring-2 hover:ring-[#1E2A3A]"
                    }`}
                  >
                    {c.image_url ? (
                      <Image src={c.image_url} alt={c.color_code} fill className="object-cover" sizes="56px" />
                    ) : (
                      <div className="w-full h-full bg-gray-200" />
                    )}
                    <span className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-[9px] text-center py-0.5 leading-tight">
                      {c.color_code}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 상세 정보 */}
          <div className="bg-white rounded-2xl border border-gray-100 p-6">
            <h3 className="font-bold text-[15px] text-[#1E2A3A] mb-4">
              상세 정보
            </h3>
            <div className="space-y-3 text-sm">
              <div className="flex justify-between">
                <span className="text-gray-500">폭</span>
                <span className="font-medium">
                  {fabric.width_mm ? `${(fabric.width_mm / 10).toFixed(0)}cm` : "-"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">조성</span>
                <span className="font-medium">{compositionStr}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">용도</span>
                <span className="font-medium">
                  {fabric.usage_types?.join(", ") || "-"}
                </span>
              </div>
              {fabric.is_curtain_eligible && (
                <div className="flex justify-between">
                  <span className="text-gray-500">커튼 가능</span>
                  <span className="font-medium text-green-600">Yes</span>
                </div>
              )}
              {fabric.is_flame_retardant && (
                <div className="flex justify-between">
                  <span className="text-gray-500">방염</span>
                  <span className="font-medium text-green-600">방염 인증</span>
                </div>
              )}
            </div>
          </div>

          {/* 실시간 재고 */}
          <div className="bg-white rounded-2xl border border-gray-100 p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-[15px] text-[#1E2A3A]">실시간 재고</h3>
              {stockFetchedAt && (
                <span className="text-[11px] text-gray-400">
                  {new Date(stockFetchedAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })} 기준
                </span>
              )}
            </div>

            {stockLoading ? (
              <div className="flex items-center gap-2 text-sm text-gray-400 py-2">
                <div className="w-4 h-4 border-2 border-gray-200 border-t-[#1E2A3A] rounded-full animate-spin" />
                재고 확인 중…
              </div>
            ) : stockError ? (
              <p className="text-sm text-gray-400 py-2">재고 정보를 불러오지 못했습니다</p>
            ) : stockItems.length === 0 ? (
              <p className="text-sm text-gray-400 py-2">재고 정보가 없습니다</p>
            ) : (
              <div className="space-y-4">
                {currentStock ? (
                  <StockSummary item={currentStock} />
                ) : (
                  <p className="text-sm text-gray-400">
                    #{current.color_code} 재고 정보가 없습니다.
                  </p>
                )}

                {/* 원단 롤수량 확인하기 — 오른쪽은 토글 버튼만. QTY/LOT 리스트는 왼쪽 이미지 영역에 표시 */}
                {currentStock && (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowRollDetails((v) => !v)}
                      className="flex items-center justify-between w-full px-4 py-3 text-sm font-bold text-[#1E2A3A] hover:bg-amber-100/70 transition-colors"
                      aria-expanded={showRollDetails}
                    >
                      <span>원단 롤수량 확인하기</span>
                      <span className="text-amber-600 text-xs">
                        {showRollDetails ? "▲" : "▼"}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 가격 정보 */}
          {pricePerMeter && (
            <div className="bg-white rounded-2xl border border-gray-100 p-6">
              <div className="flex justify-between items-end">
                <span className="text-sm text-gray-500">야드 단가</span>
                <span className="text-xl font-extrabold text-gradient">
                  &#8361;{current.price_per_yard!.toLocaleString()}/Y
                </span>
              </div>
            </div>
          )}

          {/* 가격 계산기/주문 영역은 추후 정식 오픈 시 추가 예정 */}
        </div>
      </div>
    </div>
  );
}
