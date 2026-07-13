// EK textile 포털 실시간 재고 조회 (서버 전용).
//
// ⚠️ 보안: EK_LOGIN_ID / EK_LOGIN_PW 는 서버에서만 사용한다.
//    절대 클라이언트 번들 / API 응답 / 로그에 노출하지 않는다.
//    이 모듈은 'server-only' 진입점에서만 import 되어야 한다 (API route).

const BASE = "http://en.online.ektextile.com";
const PAGE_SIZE = 300;
const MAX_PAGES = 20; // 안전장치 (무한 페이지 루프 방지)
const CACHE_TTL_MS = 5 * 60 * 1000; // 시리즈별 재고 캐시 5분
const SESSION_TTL_MS = 20 * 60 * 1000; // 로그인 세션 재사용 20분

// LOT(BATCH) 번호별 롤 수량 묶음. Product/Item 상세 HTML Batch 테이블에서 파싱.
// 예) { batch: "230708", quantities: [0.8, 8.8, 0.9], total: 10.5 }
export interface RollBatch {
  batch: string; // Batch 번호 (예: "230708")
  quantities: number[]; // 해당 batch 롤 수량들 (Y 단위, 등장 순서)
  total: number; // 수량 합계 (Y)
}

export interface StockItem {
  code: string; // Bianhao 예: ABYSS-50, ABYSS(T)-50
  color: string; // 마지막 dash 뒤 색상 코드
  stock: number | null; // Canshu11 재고
  maxRoll: number | null; // Canshu12 최대 롤
  inTransit: number | null; // Canshu13 입고중
  isWaterproof: boolean; // code/rawSeries 에 "(T)" 포함 → 발수 재고
  rawSeries?: string; // Xilie 시리즈명 (내부용)
  chanpinId?: string; // Chanpin_id — Product/Item 상세 조회용 (내부용)
  rollBatches?: RollBatch[]; // Batch별 롤 수량 (일반재고만, 상세 파싱 성공 시)
}

// code 또는 시리즈명에 "(T)" 가 포함되면 발수(waterproof) 항목.
// 예) "TUNDRA(T)-21" 또는 시리즈 "TUNDRA(T)" → true, "TUNDRA-21" → false
const WATERPROOF_RE = /\(t\)/i;
function detectWaterproof(code: string, rawSeries?: string): boolean {
  return WATERPROOF_RE.test(code) || WATERPROOF_RE.test(rawSeries ?? "");
}

export interface StockResult {
  items: StockItem[];
  fetchedAt: number; // epoch ms
  cached: boolean;
}

interface CacheEntry {
  fetchedAt: number;
  items: StockItem[];
}

// warm serverless instance 동안만 유지되는 인메모리 캐시
const stockCache = new Map<string, CacheEntry>();

let sessionCookie: string | null = null;
let sessionAt = 0;

// 문자열 안에서 첫 번째 숫자(부호/소수/콤마 허용)를 추출해 number 로 반환.
// 예: 'Stock QTY: 42.40' -> 42.4, 'Max Roll: 1,200.00' -> 1200, 'In-transit: 0.00' -> 0.
// 빈 문자열/숫자 없음은 null. ⚠️ 원본(EK) 그대로의 값 = 미터(M) 단위.
function parseNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (s === "") return null;
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

// ⚠️ 단위 변환: EK 원본 재고 수량은 미터(M) 단위이지만,
//    고객 사이트는 야드(Y) 단위로 표기하므로 숫자도 야드로 변환한다.
//    1 meter = 1.0936132983377078 yard.
//    UI 는 소수 1~2자리로 보여주므로 API 응답은 소수 2자리로 반올림한다.
//    예) 489.2M -> 535.0Y, 0.8M -> 0.87Y, 8.8M -> 9.62Y, 52M -> 56.87Y.
const METERS_TO_YARDS = 1.0936132983377078;

// 미터(M) 값을 야드(Y) 로 변환하고 소수 2자리로 반올림. null 은 그대로 null.
function metersToYards(m: number | null): number | null {
  if (m === null) return null;
  return Math.round(m * METERS_TO_YARDS * 100) / 100;
}

// 원본 문자열(미터)에서 숫자를 파싱해 야드로 변환한 값을 반환.
// = metersToYards(parseNum(v)). 재고성 숫자 필드 파싱에 사용.
function parseMetersAsYards(v: unknown): number | null {
  return metersToYards(parseNum(v));
}

// code 에서 color 추출: 마지막 '-' 뒤. name 부분에 괄호가 있어도 마지막 dash 기준.
// 예) "ABYSS(T)-50" -> "50", "ABYSS-50" -> "50"
function extractColor(code: string): string {
  const i = code.lastIndexOf("-");
  return i >= 0 ? code.slice(i + 1).trim() : "";
}

// EK 로그인 → 세션 쿠키 문자열 반환. 실패 시 throw (메시지에 secret 없음).
async function login(): Promise<string> {
  const id = process.env.EK_LOGIN_ID;
  const pw = process.env.EK_LOGIN_PW;
  if (!id || !pw) throw new Error("stock service not configured");

  const res = await fetch(`${BASE}/Login/Index`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: new URLSearchParams({ LoginId: id, Password: pw, ReturnUrl: "" }),
    redirect: "manual",
  });

  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : ([res.headers.get("set-cookie")].filter(Boolean) as string[]);
  // ASP.NET_SessionId + NOPCOMMERCE.AUTH 등 모든 쿠키의 name=value 부분만 사용
  const cookie = setCookies
    .filter(Boolean)
    .map((c) => c.split(";")[0])
    .join("; ");

  let ok = false;
  try {
    // EK 응답 status 는 boolean true 또는 문자열 "true" 로 올 수 있다.
    const status = (await res.json())?.status;
    ok = status === true || status === "true";
  } catch {
    ok = false;
  }
  if (!cookie || !ok) throw new Error("stock login failed");
  return cookie;
}

// 세션 쿠키 획득 (캐시 재사용). force=true면 강제 재로그인.
async function getCookie(force = false): Promise<string> {
  const now = Date.now();
  if (!force && sessionCookie && now - sessionAt < SESSION_TTL_MS) {
    return sessionCookie;
  }
  sessionCookie = await login();
  sessionAt = Date.now();
  return sessionCookie;
}

// 재고 목록 한 페이지 조회. non-2xx 또는 JSON 아님(=세션만료 HTML) 시 throw.
async function fetchPage(
  cookie: string,
  series: string,
  page: number
): Promise<{ Data?: unknown[]; Total?: number }> {
  const res = await fetch(`${BASE}/Product/List`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      Cookie: cookie,
    },
    body: new URLSearchParams({
      PageIndex: String(page),
      PageSize: String(PAGE_SIZE),
      Type: "",
      Series: "",
      Search: series,
    }),
  });
  if (!res.ok) throw new Error(`stock upstream ${res.status}`);
  const text = (await res.text()).trim();
  // 빈 응답: Search 가 없으면 안전하게 빈 결과로 처리.
  // Search 가 있으면 정상 JSON 이어야 하므로 throw → 상위에서 재로그인/실패.
  if (text === "") {
    if (series.trim() !== "") throw new Error("stock upstream empty");
    return { Data: [], Total: 0 };
  }
  return JSON.parse(text); // HTML(세션만료) 이면 throw → 상위에서 재로그인
}

function mapItems(data: unknown[] | undefined): StockItem[] {
  return (data || [])
    .map((raw) => {
      const d = raw as Record<string, unknown>;
      const code = String(d.Bianhao ?? "").trim();
      const rawSeries = d.Xilie ? String(d.Xilie) : undefined;
      const chanpinId = d.Chanpin_id ? String(d.Chanpin_id).trim() : undefined;
      return {
        code,
        color: extractColor(code),
        // EK 원본 M → 고객 표시 Y 변환 (미터 재고를 야드로)
        stock: parseMetersAsYards(d.Canshu11),
        maxRoll: parseMetersAsYards(d.Canshu12),
        inTransit: parseMetersAsYards(d.Canshu13),
        isWaterproof: detectWaterproof(code, rawSeries),
        rawSeries,
        chanpinId: chanpinId || undefined,
      };
    })
    .filter((it) => it.code);
}

// Product/Item 상세 HTML 조회. non-2xx 시 throw (세션만료/오류 → 상위에서 무시).
async function fetchItemHtml(cookie: string, chanpinId: string): Promise<string> {
  const res = await fetch(`${BASE}/Product/Item?id=${encodeURIComponent(chanpinId)}`, {
    headers: { Cookie: cookie },
  });
  if (!res.ok) throw new Error(`stock item upstream ${res.status}`);
  return res.text();
}

// Product/Item 상세 HTML의 Batch 테이블(class="order_list")을 파싱해 RollBatch[] 반환.
// 셀은 (수량, Batch) 쌍으로 순서대로 등장한다. 빈 셀/헤더/비정상 쌍은 건너뛴다.
// Batch 번호별로 묶고 등장 순서를 보존한다. 파싱 실패/데이터 없음 → 빈 배열.
function parseRollBatches(html: string): RollBatch[] {
  const table = html.match(
    /<table[^>]*class="[^"]*order_list[^"]*"[^>]*>([\s\S]*?)<\/table>/i
  );
  if (!table) return [];

  // td 셀을 등장 순서대로 추출. 닫는 태그가 "</td >" 처럼 공백을 포함할 수 있다.
  const cells: string[] = [];
  const cellRe = /<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = cellRe.exec(table[1])) !== null) {
    cells.push(
      m[1]
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/gi, " ")
        .trim()
    );
  }

  const order: string[] = [];
  const groups = new Map<string, number[]>();
  for (let i = 0; i + 1 < cells.length; i += 2) {
    // EK 원본 M → 고객 표시 Y 변환. 예) 0.8M -> 0.87Y, 8.8M -> 9.62Y, 52M -> 56.87Y.
    const qty = parseMetersAsYards(cells[i]);
    const batch = cells[i + 1].trim();
    // 수량이 숫자이고 batch가 숫자코드(3자리+)인 쌍만 유효. 헤더/빈 셀은 걸러진다.
    if (qty === null || !/^\d{3,}$/.test(batch)) continue;
    let arr = groups.get(batch);
    if (!arr) {
      arr = [];
      groups.set(batch, arr);
      order.push(batch);
    }
    arr.push(qty);
  }

  return order.map((batch) => {
    const quantities = groups.get(batch)!;
    const total = Math.round(quantities.reduce((a, c) => a + c, 0) * 100) / 100;
    return { batch, quantities, total };
  });
}

// 일반재고(비발수) 항목들에 대해 Product/Item 상세를 조회해 rollBatches 를 채운다.
// 개별 상세 실패는 무시(rollBatches 미첨부). 동시 요청 수를 제한해 상단 서버 부하 완화.
async function attachRollBatches(cookie: string, items: StockItem[]): Promise<void> {
  const targets = items.filter((it) => !it.isWaterproof && it.chanpinId);
  if (targets.length === 0) return;

  const CONCURRENCY = 6;
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const it = targets[cursor++];
      try {
        const html = await fetchItemHtml(cookie, it.chanpinId!);
        const rb = parseRollBatches(html);
        if (rb.length) it.rollBatches = rb;
      } catch {
        // 개별 상세 실패는 무시 — 전체 조회는 계속 진행
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker())
  );
}

/**
 * 시리즈(원단명)로 재고 전체 조회. 여러 페이지면 모두 합산.
 * 5분 TTL 인메모리 캐시. warm instance 동안만 유효.
 */
export async function queryStock(seriesName: string): Promise<StockResult> {
  const key = seriesName.trim().toUpperCase();
  const cachedEntry = stockCache.get(key);
  const now = Date.now();
  if (cachedEntry && now - cachedEntry.fetchedAt < CACHE_TTL_MS) {
    return { items: cachedEntry.items, fetchedAt: cachedEntry.fetchedAt, cached: true };
  }

  let cookie = await getCookie();
  let first: { Data?: unknown[]; Total?: number };
  try {
    first = await fetchPage(cookie, seriesName, 1);
  } catch {
    // 세션 만료 가능 → 1회 재로그인 후 재시도
    cookie = await getCookie(true);
    first = await fetchPage(cookie, seriesName, 1);
  }

  const totalPages = Math.min(Number(first?.Total) || 1, MAX_PAGES);
  let items = mapItems(first?.Data);
  for (let p = 2; p <= totalPages; p++) {
    const pd = await fetchPage(cookie, seriesName, p);
    items = items.concat(mapItems(pd?.Data));
  }

  // 일반재고(비발수) 항목에 대해 Product/Item 상세를 조회해 Batch별 롤 수량 첨부.
  // on-demand 실시간 조회이며 결과는 아래 5분 TTL 캐시에 함께 저장된다.
  await attachRollBatches(cookie, items);

  const fetchedAt = Date.now();
  stockCache.set(key, { items, fetchedAt });
  return { items, fetchedAt, cached: false };
}
