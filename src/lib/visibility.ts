import type { createServiceClient } from "@/lib/supabase";

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * 고객 사이트에서 노출 가능한 공급사(supplier). fabrics 테이블의 supplier 컬럼 기준.
 *
 * EK가 소유한 원단은 DB에 두 가지 supplier 값으로 저장돼 있다.
 *   - supplier='EK'        = EK 전체 카탈로그
 *   - supplier='EK UNIQUE' = EK 세부 컬렉션
 * 이 사이트는 EK 소유 전체를 노출하므로 두 값을 모두 허용한다.
 *   노출 대상 = supplier IN ('EK','EK UNIQUE') AND is_active AND image_url 존재
 * 직접 쿼리에는 applySupplierFilter(), RPC 후처리에는 getVisibleSupplierFabricIds()의 ID 집합 사용.
 */
export const EK_SUPPLIERS = ["EK", "EK UNIQUE"];

/**
 * Supabase 쿼리 빌더에 노출 조건(supplier IN ('EK','EK UNIQUE'))을 적용한다.
 * .select() 이후 체이닝하면 되며, 이후 다른 필터를 계속 체이닝할 수 있다.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySupplierFilter<Q extends { in: (...a: any[]) => Q }>(
  query: Q
): Q {
  return query.in("supplier", EK_SUPPLIERS);
}

/**
 * 숨김(비활성) 원단 ID 집합.
 * 테이블 쿼리는 .eq("is_active", true)로 거르지만, RPC(search_fabrics / search_fabrics_dino)는
 * is_active를 반환하지 않으므로 RPC 후보를 후처리로 제외할 때 사용한다.
 * 숨김 원단은 소수라 매 요청 1회 조회해도 가볍다.
 */
export async function getHiddenFabricIds(
  supabase: ServiceClient
): Promise<Set<string>> {
  const { data } = await supabase
    .from("fabrics")
    .select("id")
    .eq("is_active", false);
  return new Set((data || []).map((r) => (r as { id: string }).id));
}

/**
 * 노출 허용(supplier IN ('EK','EK UNIQUE') AND is_active AND image_url) 원단 ID 집합.
 * RPC(search_fabrics / search_fabrics_dino / search_fabrics_soft)는 supplier 파라미터가 없고
 * 결과에 그 컬럼이 없을 수 있으므로, RPC 후보를 후처리로 노출 대상만 남길 때 사용한다.
 */
export async function getVisibleSupplierFabricIds(
  supabase: ServiceClient
): Promise<Set<string>> {
  const ids = new Set<string>();
  // PostgREST 기본 1000행 제한을 넘길 수 있으므로 페이지네이션으로 전부 수집
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("fabrics")
      .select("id")
      .in("supplier", EK_SUPPLIERS)
      .eq("is_active", true)
      .not("image_url", "is", null)
      .range(from, from + PAGE - 1);
    if (error || !data || data.length === 0) break;
    for (const r of data) ids.add((r as { id: string }).id);
    if (data.length < PAGE) break;
  }
  return ids;
}
