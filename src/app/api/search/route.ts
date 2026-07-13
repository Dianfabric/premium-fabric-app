import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase";
import { getHiddenFabricIds, getVisibleSupplierFabricIds, EK_SUPPLIERS } from "@/lib/visibility";

export const dynamic = "force-dynamic";

// 목록/검색 응답에 필요한 컬럼만 (임베딩·lab_clusters 제외 → 응답 20배 가벼움)
const LIST_COLS = "id,name,color_code,image_url,image_path,fabric_type,pattern_detail,width_mm,composition_note,price_per_yard,supplier,usage_types,co_percent,li_percent,wo_percent,is_curtain_eligible,created_at,is_active";
// 색상 경로는 정렬에 notes(색상명/RGB) 필요 → 추가
const COLOR_COLS = LIST_COLS + ",notes";
// 목록 캐시 (CDN 60초 + 5분 stale-while-revalidate) — 반복 로딩 즉시
const LIST_CACHE = { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" };

/**
 * 원단 유사도 검색 API
 *
 * 역할 분리:
 *   - 패턴: Gemini가 판단 (patternDetail, fabricType)
 *   - 색상: RGB 수치 비교 (K-means 클러스터)
 *
 * POST: CLIP 임베딩 + RGB 클러스터 + Gemini 패턴 → 검색
 * GET:  전체 원단 목록 (필터/페이지네이션)
 */

// 색상 클러스터 타입
type ColorCluster = { rgb: number[]; pct: number };

// RGB 거리 계산 (0~1, 0이 완전 같음)
function rgbDistance(rgb1: number[], rgb2: number[]): number {
  const dr = rgb1[0] - rgb2[0];
  const dg = rgb1[1] - rgb2[1];
  const db = rgb1[2] - rgb2[2];
  return Math.sqrt(dr * dr + dg * dg + db * db) / 441.67;
}

// notes에서 색상 클러스터 파싱
// 새 형식: "|rgb:R,G,B:PCT;R,G,B:PCT;R,G,B:PCT"
// 구 형식: "|rgb:R,G,B" (하위 호환)
function parseColorClusters(notes: string | null): ColorCluster[] | null {
  if (!notes) return null;
  const rgbPart = notes.match(/\|rgb:([^|]*)/)?.[1];
  if (!rgbPart) return null;

  // 새 형식: "R,G,B:PCT;R,G,B:PCT"
  if (rgbPart.includes(";") || rgbPart.match(/:\d+$/)) {
    const clusters: ColorCluster[] = [];
    for (const seg of rgbPart.split(";")) {
      const m = seg.match(/(\d+),(\d+),(\d+):(\d+)/);
      if (m) {
        clusters.push({
          rgb: [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])],
          pct: parseInt(m[4]),
        });
      }
    }
    return clusters.length > 0 ? clusters : null;
  }

  // 구 형식: "R,G,B"
  const m = rgbPart.match(/(\d+),(\d+),(\d+)/);
  if (!m) return null;
  return [{ rgb: [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])], pct: 100 }];
}

// 색상 분포 유사도 계산 (0~1, 1이 완전 같음)
function colorDistributionSimilarity(query: ColorCluster[], fabric: ColorCluster[]): number {
  let totalScore = 0;

  for (const qc of query) {
    let bestMatch = 0;
    for (const fc of fabric) {
      const dist = rgbDistance(qc.rgb, fc.rgb);
      const colorSim = Math.max(0, 1 - dist * 2.5);
      const pctSim = 1 - Math.abs(qc.pct - fc.pct) / 100;
      const match = colorSim * 0.7 + pctSim * 0.3;
      if (match > bestMatch) bestMatch = match;
    }
    totalScore += bestMatch * (qc.pct / 100);
  }

  return totalScore;
}

// notes에서 색상명 비율 파싱: "그레이:70,아이보리:30|rgb:..." → [{name:"그레이",pct:70},{name:"아이보리",pct:30}]
type ColorName = { name: string; pct: number };
function parseColorNames(notes: string | null): ColorName[] | null {
  if (!notes) return null;
  const colorPart = notes.split("|")[0];
  if (!colorPart || colorPart.startsWith("rgb:")) return null;
  const colors: ColorName[] = [];
  for (const seg of colorPart.split(",")) {
    const m = seg.match(/^(.+):(\d+)$/);
    if (m) colors.push({ name: m[1], pct: parseInt(m[2]) });
  }
  return colors.length > 0 ? colors : null;
}

// 다중 패턴/타입 필터 — Gemini가 "헤링본,스트라이프" 같은 결합 값 반환 시 OR로 분리
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyCategoryFilter(q: any, patternDetail?: string, fabricType?: string) {
  if (patternDetail) {
    const parts = patternDetail.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 1) return q.ilike("pattern_detail", `%${parts[0]}%`);
    if (parts.length > 1) {
      return q.or(parts.map((p) => `pattern_detail.ilike.%${p}%`).join(","));
    }
  } else if (fabricType) {
    const parts = fabricType.split(",").map((t) => t.trim()).filter(Boolean);
    if (parts.length === 1) return q.ilike("fabric_type", `%${parts[0]}%`);
    if (parts.length > 1) {
      return q.or(parts.map((t) => `fabric_type.ilike.%${t}%`).join(","));
    }
  }
  return q;
}

// 색상명 비율 유사도 (0~1, 1이 완전 같음)
// 쿼리에 없는 색상이 원단에 있으면 페널티
function colorNameSimilarity(query: ColorName[], fabric: ColorName[]): number {
  let matchScore = 0;

  // 1. 쿼리 색상과 원단 색상 매칭 점수
  for (const qc of query) {
    const match = fabric.find(fc => fc.name === qc.name);
    if (match) {
      const pctSim = 1 - Math.abs(qc.pct - match.pct) / 100;
      matchScore += pctSim * (qc.pct / 100);
    }
  }

  // 2. 원단에만 있고 쿼리에 없는 색상 → 페널티
  let penalty = 0;
  for (const fc of fabric) {
    const inQuery = query.find(qc => qc.name === fc.name);
    if (!inQuery) {
      penalty += fc.pct / 100; // 없는 색상 비율만큼 감점
    }
  }

  return Math.max(0, matchScore - penalty * 0.8);
}

// RGB 클러스터 기반 색상 필터 (임계값 이상이면 통과)
function passesColorFilter(queryColors: ColorCluster[], fabricNotes: string, threshold = 0.35): boolean {
  const fabricClusters = parseColorClusters(fabricNotes);
  if (!fabricClusters) return false;
  return colorDistributionSimilarity(queryColors, fabricClusters) >= threshold;
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { embedding, matchCount = 12, matchThreshold = 0.1, fabricType, patternDetail } = body;
    // Gemini 색상명 비율 (예: [{name:"그레이",pct:70},{name:"아이보리",pct:30}])
    const queryColorNames: ColorName[] | null = body.colorNames || null;
    // RGB 색상 클러스터 (Gemini 대신 색상 담당)
    const rawRGB = body.rgb;
    let queryColors: ColorCluster[] | null = null;
    if (rawRGB) {
      if (Array.isArray(rawRGB) && rawRGB.length > 0 && typeof rawRGB[0] === "object") {
        queryColors = rawRGB as ColorCluster[];
      } else if (Array.isArray(rawRGB) && rawRGB.length === 3 && typeof rawRGB[0] === "number") {
        queryColors = [{ rgb: rawRGB as number[], pct: 100 }];
      }
    }

    // 임베딩 벡터 검증
    if (!embedding || !Array.isArray(embedding)) {
      return NextResponse.json(
        { error: "임베딩 벡터가 필요합니다" },
        { status: 400 }
      );
    }

    if (embedding.length !== 512) {
      return NextResponse.json(
        {
          error: `임베딩 차원 오류: ${embedding.length}차원 (512차원 필요)`,
        },
        { status: 400 }
      );
    }

    const supabase = createServiceClient();
    const vectorString = `[${embedding.join(",")}]`;
    const hiddenIds = await getHiddenFabricIds(supabase);
    // RPC(search_fabrics)는 supplier 필터가 불가능하므로 노출 대상 ID 집합으로 최종 안전망 필터
    const visibleIds = await getVisibleSupplierFabricIds(supabase);
    const visible = (rows: Record<string, unknown>[]) =>
      rows.filter((r) => !hiddenIds.has(r.id as string) && visibleIds.has(r.id as string));

    // ─── 단계별 검색: 1.Gemini필터 → 2.CLIP텍스처 → 3.RGB+GPT-4o ───
    const dominantColor = body.dominantColor as string | undefined;
    const hasColorNames = queryColorNames && queryColorNames.length > 0;
    const hasPatternFilter = patternDetail || fabricType;
    const hasRGBData = queryColors && queryColors.length > 0;
    const hasTextColor = !!dominantColor && !hasRGBData;

    if (hasColorNames || hasPatternFilter || hasRGBData || hasTextColor) {
      let allCandidates: Record<string, unknown>[] = [];
      const seenIds = new Set<string>();

      const addResults = (data: Record<string, unknown>[] | null) => {
        if (!data) return;
        for (const item of data) {
          const id = item.id as string;
          if (!seenIds.has(id)) {
            seenIds.add(id);
            allCandidates.push(item);
          }
        }
      };

      // ═══ STEP 1: Gemini 색상비율 + 패턴으로 1차 필터 ═══
      if (hasColorNames) {
        // 색상명 비율로 DB 필터 — 쿼리의 주요 색상 포함 원단만 (EK 노출 대상 한정)
        let q = supabase.from("fabrics").select("*")
          .in("supplier", EK_SUPPLIERS)
          .not("embedding", "is", null).not("image_url", "is", null);

        // 쿼리의 상위 색상으로 필터 (AND 조건)
        for (const cn of queryColorNames) {
          if (cn.pct >= 20) { // 20% 이상 색상만 필터
            q = q.ilike("notes", `%${cn.name}%`);
          }
        }
        // 패턴 필터 (다중 패턴은 OR로 분리)
        q = applyCategoryFilter(q, patternDetail, fabricType);

        const { data } = await q;
        addResults(data);
      } else if (hasPatternFilter) {
        // 색상명 없으면 패턴만 필터 (텍스트 검색 등) (EK 노출 대상 한정)
        let q = supabase.from("fabrics").select("*")
          .in("supplier", EK_SUPPLIERS)
          .not("embedding", "is", null).not("image_url", "is", null);
        q = applyCategoryFilter(q, patternDetail, fabricType);
        if (hasTextColor) q = q.ilike("notes", `%${dominantColor}%`);
        const { data } = await q;
        addResults(data);
      } else if (hasTextColor) {
        const { data } = await supabase.from("fabrics").select("*")
          .in("supplier", EK_SUPPLIERS)
          .not("embedding", "is", null).not("image_url", "is", null)
          .ilike("notes", `%${dominantColor}%`);
        addResults(data);
      }

      // 1차 필터 부족하면 CLIP으로 확장
      if (allCandidates.length < matchCount) {
        const { data } = await supabase.rpc("search_fabrics", {
          query_embedding: vectorString,
          match_threshold: matchThreshold,
          match_count: 300,
        });
        addResults(data as Record<string, unknown>[] | null);
      }

      // ═══ STEP 2: 색상명 비율로 정밀 필터 (불일치 제거) ═══
      if (hasColorNames && allCandidates.length > matchCount) {
        const colorScored = allCandidates.map(fabric => {
          const fabricColorNames = parseColorNames((fabric.notes as string) || "");
          const score = fabricColorNames ? colorNameSimilarity(queryColorNames!, fabricColorNames) : 0;
          return { fabric, score };
        });
        colorScored.sort((a, b) => b.score - a.score);
        // 색상 매칭 상위만 유지 (최소 matchCount개)
        allCandidates = colorScored
          .filter(c => c.score > 0.3)
          .slice(0, Math.max(matchCount * 3, 300))
          .map(c => c.fabric);
      }

      if (allCandidates.length > 0) {
        // ═══ STEP 3: CLIP 텍스처 유사도로 100개 추출 ═══
        const queryVec = embedding as number[];

        const scored = allCandidates.map((fabric: Record<string, unknown>) => {
          const embStr = fabric.embedding as string;
          let fabVec: number[];
          try {
            fabVec = typeof embStr === "string" ? JSON.parse(embStr) : embStr as number[];
          } catch {
            return null;
          }
          if (!fabVec || fabVec.length !== 512) return null;

          // CLIP 코사인 유사도 (텍스처 비교)
          let dot = 0, normA = 0, normB = 0;
          for (let i = 0; i < 512; i++) {
            dot += queryVec[i] * fabVec[i];
            normA += queryVec[i] * queryVec[i];
            normB += fabVec[i] * fabVec[i];
          }
          const clipSim = dot / (Math.sqrt(normA) * Math.sqrt(normB));

          // RGB 색상 점수 (톤 세밀 정렬)
          let rgbSim = 0;
          if (queryColors) {
            const fabricClusters = parseColorClusters((fabric.notes as string) || "");
            if (fabricClusters) {
              rgbSim = colorDistributionSimilarity(queryColors, fabricClusters);
            }
          }

          // CLIP 텍스처 60% + RGB 톤 40%
          // (색상은 이미 STEP 1-2에서 필터됨, 여기서는 텍스처+톤만)
          const similarity = clipSim * 0.6 + rgbSim * 0.4;

          const { embedding: _, ...rest } = fabric;
          return { ...rest, similarity, category_match: true };
        }).filter(Boolean) as Record<string, unknown>[];

        scored.sort((a, b) => (b.similarity as number) - (a.similarity as number));

        // → 이 100개가 GPT-4o 랭킹으로 넘어감 (텍스처+패턴 최종 비교)
        const visibleScored = visible(scored);
        return NextResponse.json({
          results: visibleScored.slice(0, matchCount),
          total: visibleScored.length,
          detectedCategory: patternDetail || fabricType || null,
          filteredCount: visibleScored.length,
        });
      }
    }

    // 필터 없거나 필터 결과 0 → 일반 CLIP 검색
    const { data: results, error } = await supabase.rpc("search_fabrics", {
      query_embedding: vectorString,
      match_threshold: matchThreshold,
      match_count: matchCount,
    });

    if (error) {
      console.error("Supabase search error:", error);
      return NextResponse.json(
        { error: "검색 중 오류가 발생했습니다: " + error.message },
        { status: 500 }
      );
    }

    const visibleResults = visible(
      (results || []).map(({ embedding, ...rest }: Record<string, unknown>) => rest)
    );
    return NextResponse.json({
      results: visibleResults.slice(0, matchCount),
      total: visibleResults.length,
      detectedCategory: null,
    });
  } catch (err) {
    console.error("Search API error:", err);
    return NextResponse.json(
      { error: "서버 오류가 발생했습니다" },
      { status: 500 }
    );
  }
}

// 색상명 → 대표 RGB 매핑 (색상 비율 정렬용)
const COLOR_RGB_MAP: Record<string, number[]> = {
  "아이보리": [245, 240, 225],
  "베이지": [210, 180, 140],
  "브라운": [139, 90, 43],
  "그레이": [150, 150, 150],
  "블랙": [30, 30, 30],
  "네이비": [27, 42, 74],
  "블루": [50, 100, 200],
  "그린": [50, 150, 50],
  "레드": [200, 50, 50],
  "핑크": [230, 150, 170],
  "옐로우": [230, 200, 50],
  "오렌지": [230, 130, 50],
  "퍼플": [130, 60, 180],
  "민트": [100, 200, 180],
  "차콜": [70, 70, 70],
};

// 원단의 notes에서 특정 색상의 RGB 유사도 점수 계산
function getColorRelevanceScore(notes: string | null, colorName: string): number {
  if (!notes) return 0;

  // 1. notes에서 색상명 비율 추출 (예: "그린:40,베이지:30")
  const colorPctMatch = notes.match(new RegExp(colorName + ":(\\d+)"));
  const textPct = colorPctMatch ? parseInt(colorPctMatch[1]) : 0;

  // 2. RGB 클러스터에서 해당 색상과의 유사도 계산
  const targetRgb = COLOR_RGB_MAP[colorName];
  if (!targetRgb) return textPct;

  const clusters = parseColorClusters(notes);
  if (!clusters) return textPct;

  let bestMatch = 0;
  for (const c of clusters) {
    const dist = rgbDistance(targetRgb, c.rgb);
    const sim = Math.max(0, 1 - dist * 2) * c.pct;
    if (sim > bestMatch) bestMatch = sim;
  }

  // 텍스트 비율 + RGB 유사도 합산
  return textPct * 0.5 + bestMatch * 0.5;
}

// GET: 전체 원단 목록 (필터/페이지네이션)
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get("page") || "1");
  const limit = parseInt(searchParams.get("limit") || "20");
  const type = searchParams.get("type") || "";
  const subtype = searchParams.get("subtype") || "";
  const usage = searchParams.get("usage") || "";
  // '월커버링' 라벨 → 기존 '벽패널' 데이터로 조회 (라벨↔컬럼 분리)
  const usageCol = usage === "월커버링" ? "벽패널" : usage;
  const color = searchParams.get("color") || "";
  const search = searchParams.get("search") || "";
  const wide = searchParams.get("wide") === "1"; // 대폭만 (width_mm >= 2000 = 200cm)
  const WIDE_MIN_MM = 2000;
  const sort = searchParams.get("sort") || "newest"; // newest | name | price_high | price_low
  // 소재 최소 함량 필터 (%): 0이면 미적용
  const coMin = parseFloat(searchParams.get("co_min") || "0") || 0; // 면
  const liMin = parseFloat(searchParams.get("li_min") || "0") || 0; // 린넨
  const woMin = parseFloat(searchParams.get("wo_min") || "0") || 0; // 울
  // (feat/seed 대표모드 파라미터는 사용하지 않음 — supplier IN ('EK','EK UNIQUE') 직접 쿼리만 처리)

  // 색상 필터 경로용 JS 정렬 비교자
  const sortCmp = (a: Record<string, unknown>, b: Record<string, unknown>): number => {
    switch (sort) {
      case "name": return String(a.name || "").localeCompare(String(b.name || ""));
      case "price_high": return Number(b.price_per_yard || 0) - Number(a.price_per_yard || 0);
      case "price_low": return Number(a.price_per_yard ?? 1e12) - Number(b.price_per_yard ?? 1e12);
      case "newest":
      default: return new Date(String(b.created_at || 0)).getTime() - new Date(String(a.created_at || 0)).getTime();
    }
  };

  const supabase = createServiceClient();

  // 검색어 → PostgREST or-필터. 이름에 공백/하이픈 있는 원단(SUEDE PU, BARON 01-04)도 잡히게:
  //   ① 전체를 이름으로 (디자인명 검색·하이픈 이름)  OR  ② 마지막 구분자로 쪼갠 이름+색번호
  let searchOr: string | null = null;
  if (search) {
    const s = search.trim().replace(/[(),]/g, " ").replace(/\s+/g, " ").trim();
    const m = s.match(/^(.+)[\s\-#]+(.+)$/); // 그리디 → 마지막 구분자 기준
    if (m) {
      const nm = m[1].trim(), cc = m[2].trim();
      searchOr = `name.ilike.%${s}%,and(name.ilike.%${nm}%,color_code.ilike.%${cc}%)`;
    } else {
      searchOr = `name.ilike.%${s}%,color_code.ilike.%${s}%`;
    }
  }

  const colors = color ? color.split(",").filter(Boolean) : [];

  // ─── 노출 대상: supplier IN ('EK','EK UNIQUE') 원단만 노출 ───
  // 대표모드 RPC(list_design_groups)는 supplier 파라미터가 없어 비-EK가 섞일 수 있으므로
  // 사용하지 않고, supplier IN ('EK','EK UNIQUE')를 명시한 직접 쿼리(개별모드)로만 처리한다.
  // (feat/seed 등 대표모드 전용 파라미터는 무시된다.)

  // 색상 필터 있으면 → 전체 가져와서 RGB 비율순 정렬
  if (colors.length > 0) {
    let query = supabase
      .from("fabrics")
      .select(COLOR_COLS)
      .in("supplier", EK_SUPPLIERS)
      .eq("is_active", true)
      .not("image_url", "is", null);

    if (wide) query = query.gte("width_mm", WIDE_MIN_MM);
    if (coMin > 0) query = query.gte("co_percent", coMin);
    if (liMin > 0) query = query.gte("li_percent", liMin);
    if (woMin > 0) query = query.gte("wo_percent", woMin);

    // 모든 선택 색상을 포함하는 원단 필터 (AND 조건)
    for (const c of colors) {
      query = query.ilike("notes", `%${c}%`);
    }

    if (searchOr) query = query.or(searchOr);
    if (subtype) {
      const subtypes = subtype.split(",").map(s => s.trim()).filter(Boolean);
      if (subtypes.length === 1) {
        query = query.ilike("pattern_detail", `%${subtypes[0]}%`);
      } else if (subtypes.length > 1) {
        query = query.or(subtypes.map(s => `pattern_detail.ilike.%${s}%`).join(","));
      }
      if (type === "커튼") query = query.eq("is_curtain_eligible", true);
      else if (type && type !== "패턴") query = query.ilike("fabric_type", `%${type}%`);
    } else if (type) {
      if (type === "패턴") query = query.not("pattern_detail", "is", null).neq("pattern_detail", "무지");
      else if (type === "커튼") query = query.eq("is_curtain_eligible", true);
      else query = query.ilike("fabric_type", `%${type}%`);
    }
    if (usageCol) query = query.contains("usage_types", [usageCol]);

    const { data, error } = await query;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // 선택한 정렬 우선, 동점 시 색상 일치도
    const sorted = ((data || []) as unknown as Record<string, unknown>[])
      .map((fabric) => ({
        ...fabric,
        _colorScore: colors.reduce((sum, c) => sum + getColorRelevanceScore(fabric.notes as string | null, c), 0),
      }))
      .sort((a, b) => sortCmp(a, b) || b._colorScore - a._colorScore);

    const total = sorted.length;
    const from = (page - 1) * limit;
    const paged = sorted.slice(from, from + limit);

    const fabrics = paged.map(
      ({ embedding, _colorScore, ...rest }: Record<string, unknown>) => rest
    );

    return NextResponse.json({
      fabrics,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      mode: "individual",
    }, { headers: LIST_CACHE });
  }

  // ─── 검색어 있고 색상 필터 없음 → 빠른 직접 쿼리(개별모드) ───
  // 텍스트 검색은 name/color_code 부분일치라 전체를 JS로 그룹핑할 필요가 없다.
  // DB에서 바로 페이지네이션+정렬+정확한 카운트 → Enter 즉시 응답.
  // 디자인/컬러 히트를 개별 카드로 바로 노출한다.
  if (searchOr) {
    let query = supabase
      .from("fabrics")
      .select(LIST_COLS, { count: "exact" })
      .in("supplier", EK_SUPPLIERS)
      .eq("is_active", true)
      .not("image_url", "is", null)
      .or(searchOr);

    if (wide) query = query.gte("width_mm", WIDE_MIN_MM);
    if (coMin > 0) query = query.gte("co_percent", coMin);
    if (liMin > 0) query = query.gte("li_percent", liMin);
    if (woMin > 0) query = query.gte("wo_percent", woMin);
    // type/subtype/usage 필터는 프론트에서 더는 전송하지 않지만, 하위호환으로 유지
    if (subtype) {
      const subtypes = subtype.split(",").map(s => s.trim()).filter(Boolean);
      if (subtypes.length === 1) {
        query = query.ilike("pattern_detail", `%${subtypes[0]}%`);
      } else if (subtypes.length > 1) {
        query = query.or(subtypes.map(s => `pattern_detail.ilike.%${s}%`).join(","));
      }
      if (type === "커튼") query = query.eq("is_curtain_eligible", true);
      else if (type && type !== "패턴") query = query.ilike("fabric_type", `%${type}%`);
    } else if (type) {
      if (type === "패턴") query = query.not("pattern_detail", "is", null).neq("pattern_detail", "무지");
      else if (type === "커튼") query = query.eq("is_curtain_eligible", true);
      else query = query.ilike("fabric_type", `%${type}%`);
    }
    if (usageCol) query = query.contains("usage_types", [usageCol]);

    // 정렬 (색상 점수가 없으므로 DB 정렬로 충분)
    switch (sort) {
      case "name": query = query.order("name", { ascending: true }); break;
      case "price_high": query = query.order("price_per_yard", { ascending: false, nullsFirst: false }); break;
      case "price_low": query = query.order("price_per_yard", { ascending: true, nullsFirst: false }); break;
      case "newest":
      default: query = query.order("created_at", { ascending: false }); break;
    }

    const from = (page - 1) * limit;
    query = query.range(from, from + limit - 1);

    const { data, error, count } = await query;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const total = count ?? (data?.length || 0);
    return NextResponse.json({
      fabrics: (data || []) as unknown as Record<string, unknown>[],
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      mode: "individual",
    }, { headers: LIST_CACHE });
  }

  // ─── 색상 필터 없음 → 디자인명(name) 그룹 대표모드 ───
  // 검색어/기타 조건이 있어도 색상 필터가 없으면 같은 디자인명을 1개 대표 카드로 묶는다.
  // 노출 조건(supplier IN ('EK','EK UNIQUE'))으로 매칭 원단을 전부 가져와 JS에서 name별 그룹핑.
  // (RPC list_design_groups는 supplier 파라미터가 없어 사용하지 않는다.)
  const allRows: Record<string, unknown>[] = [];
  const FETCH_PAGE = 1000;
  for (let start = 0; ; start += FETCH_PAGE) {
    let q = supabase
      .from("fabrics")
      .select(LIST_COLS)
      .in("supplier", EK_SUPPLIERS)
      .eq("is_active", true)
      .not("image_url", "is", null)
      .order("created_at", { ascending: false }) // 최신 컬러웨이가 그룹 대표
      .range(start, start + FETCH_PAGE - 1);

    if (wide) q = q.gte("width_mm", WIDE_MIN_MM);
    if (searchOr) q = q.or(searchOr);
    // type/subtype/usage 필터는 프론트에서 더는 전송하지 않지만, 하위호환으로 유지
    if (subtype) {
      const subtypes = subtype.split(",").map(s => s.trim()).filter(Boolean);
      if (subtypes.length === 1) {
        q = q.ilike("pattern_detail", `%${subtypes[0]}%`);
      } else if (subtypes.length > 1) {
        q = q.or(subtypes.map(s => `pattern_detail.ilike.%${s}%`).join(","));
      }
      if (type === "커튼") q = q.eq("is_curtain_eligible", true);
      else if (type && type !== "패턴") q = q.ilike("fabric_type", `%${type}%`);
    } else if (type) {
      if (type === "패턴") q = q.not("pattern_detail", "is", null).neq("pattern_detail", "무지");
      else if (type === "커튼") q = q.eq("is_curtain_eligible", true);
      else q = q.ilike("fabric_type", `%${type}%`);
    }
    if (usageCol) q = q.contains("usage_types", [usageCol]);

    const { data, error } = await q;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data || data.length === 0) break;
    allRows.push(...(data as unknown as Record<string, unknown>[]));
    if (data.length < FETCH_PAGE) break;
  }

  // name별 그룹핑 — created_at desc 정렬 상태 → 첫 등장 = 최신 대표
  const groups = new Map<string, { rep: Record<string, unknown>; count: number }>();
  for (const row of allRows) {
    const key = String(row.name || "");
    const g = groups.get(key);
    if (g) g.count += 1;
    else groups.set(key, { rep: row, count: 1 });
  }

  const designs = Array.from(groups.values())
    .map(({ rep, count }) => {
      const { embedding, ...rest } = rep;
      return { ...rest, color_count: count };
    })
    .sort(sortCmp);

  const total = designs.length;          // 디자인 그룹 수
  const totalFabrics = allRows.length;   // 전체 컬러웨이 수
  const gFrom = (page - 1) * limit;
  const paged = designs.slice(gFrom, gFrom + limit);

  return NextResponse.json({
    fabrics: paged,
    total,
    totalFabrics,
    page,
    totalPages: Math.ceil(total / limit),
    mode: "design",
  }, { headers: LIST_CACHE });
}
