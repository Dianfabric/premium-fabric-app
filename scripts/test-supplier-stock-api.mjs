// 통합 재고 API 스모크 테스트. 시크릿 불필요 — 실행 중인 API 를 호출한다.
//
// 사용:
//   node scripts/test-supplier-stock-api.mjs [BASE_URL]
//   BASE_URL=https://dian-fabric-app.vercel.app node scripts/test-supplier-stock-api.mjs
//
// 기본 BASE: http://localhost:3000 (npm run dev 실행 중이어야 함)
// 각 케이스는 200 응답 + 올바른 형태(query/count/items)를 확인한다.
// items 가 0개여도(서버 env 미설정 등) 형태만 맞으면 통과로 본다.

const BASE = (process.argv[2] || process.env.BASE_URL || "http://localhost:3000").replace(
  /\/$/,
  ""
);

// rollBatches 기대: "yes" = 상세 있으면 rollBatches 포함, "no" = 절대 미포함.
// includeTransit 없으면 기본(false): inTransitY/inTransitM 노출 금지.
// includeTransit=true: 항목이 있으면 inTransitY 노출.
const CASES = [
  { supplier: "ricky", q: "LD1906P" },
  { supplier: "qbh", q: "83100" },
  { supplier: "symphony", q: "arctic" },
  { supplier: "ek", q: "KOSHER" },
  { supplier: "all", q: "arctic" },
  // 기본(detail 없음): rollBatches 노출 금지
  { supplier: "ricky", q: "LD1906P", color: "01", rollBatches: "no" },
  // detail=true: 매칭 색상 항목에 rollBatches 채움 (항목 존재 시).
  // detail 단독으로는 inTransit 을 강제 노출하지 않는다(기본 규칙 유지).
  { supplier: "ricky", q: "LD1906P", color: "01", detail: true, rollBatches: "yes" },
  { supplier: "qbh", q: "G1950", color: "01", detail: true, rollBatches: "yes" },
  { supplier: "symphony", q: "alpine", color: "900", detail: true, rollBatches: "yes" },
  // includeTransit=true: SYMPHONY 항목이 있으면 inTransitY 노출.
  { supplier: "symphony", q: "arctic", includeTransit: true },
];

function isShape(json, supplier) {
  if (!json || typeof json !== "object") return false;
  if (!json.query || typeof json.count !== "number" || !Array.isArray(json.items)) return false;
  if (supplier === "all" && !Array.isArray(json.suppliers)) return false;
  return true;
}

// items 에 id/sourceId 가 노출되면 안 되고, rollBatches 기대치를 검사한다.
function checkDetail(json, c) {
  const items = Array.isArray(json?.items) ? json.items : [];
  for (const it of items) {
    if ("id" in it || "sourceId" in it) return "leaks id/sourceId";
  }
  if (c.rollBatches === "no") {
    if (items.some((it) => it.rollBatches)) return "unexpected rollBatches";
  }
  if (c.rollBatches === "yes" && items.length > 0) {
    if (!items.some((it) => Array.isArray(it.rollBatches) && it.rollBatches.length)) {
      return "missing rollBatches";
    }
  }
  return null;
}

// includeTransit 기대 검사. 기본은 inTransit/inChina 내부 필드 노출 금지,
// includeTransit=true 는 항목이 있으면 inTransitY 노출(값이 null 이어도 키 존재).
function checkTransit(json, c) {
  const items = Array.isArray(json?.items) ? json.items : [];
  if (c.includeTransit) {
    if (items.length > 0 && !items.some((it) => "inTransitY" in it)) {
      return "missing inTransitY";
    }
  } else {
    if (items.some((it) => "inTransitY" in it || "inTransitM" in it)) {
      return "leaks inTransit";
    }
    if (items.some((it) => "inChinaY" in it || "inChinaM" in it)) {
      return "leaks inChina";
    }
  }
  return null;
}

let failures = 0;

for (const c of CASES) {
  let url = `${BASE}/api/supplier-stock?supplier=${c.supplier}&q=${encodeURIComponent(c.q)}`;
  if (c.color) url += `&color=${encodeURIComponent(c.color)}`;
  if (c.detail) url += `&detail=true`;
  if (c.includeTransit) url += `&includeTransit=true`;
  const label = `${c.supplier}${c.color ? `/${c.color}` : ""}${c.detail ? "/detail" : ""}${
    c.includeTransit ? "/transit" : ""
  }`;
  try {
    const res = await fetch(url);
    const json = await res.json().catch(() => null);
    const detailErr =
      res.status === 200 ? checkDetail(json, c) || checkTransit(json, c) : "non-200";
    const ok = res.status === 200 && isShape(json, c.supplier) && !detailErr;
    const first = json && Array.isArray(json.items) ? json.items[0] : null;
    const batchMeta = first?.rollBatches
      ? ` rollBatches=${first.rollBatches.length}(${first.rollBatches[0]?.batch})`
      : "";
    const sample = first ? ` e.g. ${first.code} stockY=${first.stockY}${batchMeta}` : "";
    const supMeta =
      c.supplier === "all" && json?.suppliers
        ? " [" + json.suppliers.map((s) => `${s.supplier}:${s.ok ? s.count : "ERR"}`).join(" ") + "]"
        : "";
    console.log(
      `${ok ? "✅" : "❌"} ${label.padEnd(18)} q=${c.q.padEnd(10)} status=${res.status} count=${
        json?.count ?? "?"
      }${supMeta}${sample}${detailErr ? ` ← ${detailErr}` : ""}`
    );
    if (!ok) failures++;
  } catch (e) {
    console.log(`❌ ${label.padEnd(18)} q=${c.q.padEnd(10)} FETCH FAILED: ${e.message}`);
    failures++;
  }
}

console.log(`\n${failures === 0 ? "모든 케이스 통과" : `${failures}개 케이스 실패`}`);
process.exit(failures === 0 ? 0 : 1);
