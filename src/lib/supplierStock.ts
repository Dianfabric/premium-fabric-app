// DIAN 4개 공급사(EK, RICKY, QBH, SYMPHONY) 통합 실시간 재고 게이트웨이 (서버 전용).
//
// ⚠️ 보안: EK_LOGIN_*, QBH_LOGIN_*, SYMPHONY_LOGIN_* 시크릿은 서버에서만 사용한다.
//    절대 클라이언트 번들 / API 응답 / 로그에 노출하지 않는다.
//    상단 업스트림 URL / 쿠키 / 토큰 / 인증 응답도 노출 금지.
//    이 모듈은 'server-only' 진입점(API route)에서만 import 되어야 한다.
//
// 단위: 각 공급사 원본 재고 수량은 미터(M) 기준으로 취급하고, 고객 사이트는
//   야드(Y)로도 표기하므로 정규화 item 은 M/Y 값을 모두 담는다.
//   1 meter = 1.0936132983377078 yard. 소수 2자리 반올림.
//   EK 는 기존 ekStock.queryStock() 이 이미 Y 로 변환한 값을 돌려주므로
//   Y 에서 M 을 역산한다.

import { queryStock, type RollBatch } from "./ekStock";

export type { RollBatch };

export type Supplier = "ek" | "ricky" | "qbh" | "symphony";
export type Unit = "Y" | "M";

export const SUPPLIERS: readonly Supplier[] = ["ek", "ricky", "qbh", "symphony"];

// 정규화된 재고 항목. 모든 수량 필드는 M/Y 쌍으로 제공한다.
export interface SupplierStockItem {
  supplier: Supplier;
  code: string; // 공급사 원단코드 (예: ABYSS-50, LD1906P-3)
  color: string; // 추출된 색상 (EK/RICKY/QBH: 마지막 dash 뒤, SYMPHONY: color.name)
  stockM: number | null;
  stockY: number | null;
  maxRollM: number | null;
  maxRollY: number | null;
  inTransitM: number | null;
  inTransitY: number | null;
  rolls: number | null; // 롤 개수 (SYMPHONY rollsInStock 등). 없으면 null
  inChinaM: number | null;
  inChinaY: number | null;
  rawUnit: Unit; // 공급사 원본 수량 단위 (모두 M 기준)
  sourceUpdatedAt?: string; // 업스트림이 제공하면 ISO 문자열
  rollBatches?: RollBatch[]; // Batch(LOT)별 롤 수량. detail=true 일 때만 채움
  sourceId?: string; // 내부 상세 조회용 업스트림 id. API 응답에는 노출하지 않는다.
}

export interface QueryParams {
  supplier: Supplier;
  q: string;
  color?: string;
  unit?: Unit;
  detail?: boolean; // true 면 롤/LOT(BATCH) 상세(rollBatches)까지 조회
  includeTransit?: boolean; // true 면 입고예정(inTransit)/중국재고(inChina) 필드 노출
}

// API 응답용 정리 item. 내부 sourceId 는 항상 제거되고, includeTransit=false 면
// 입고예정(inTransit*)/중국재고(inChina*) 필드가 아예 빠진다(고객 기본 응답).
export type ResponseStockItem = Omit<
  SupplierStockItem,
  "sourceId" | "inTransitM" | "inTransitY" | "inChinaM" | "inChinaY"
> & {
  inTransitM?: number | null;
  inTransitY?: number | null;
  inChinaM?: number | null;
  inChinaY?: number | null;
};

// all 조회 시 공급사별 결과. 개별 실패는 ok=false + sanitize된 error 로 담는다.
export interface SupplierOutcome {
  supplier: Supplier;
  ok: boolean;
  count: number;
  items: ResponseStockItem[];
  error?: string;
}

// ── 단위 변환 ────────────────────────────────────────────────────────────
const METERS_TO_YARDS = 1.0936132983377078;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// 미터 → 야드 (소수 2자리). null 은 그대로 null.
export function metersToYards(m: number | null | undefined): number | null {
  if (m === null || m === undefined) return null;
  return round2(m * METERS_TO_YARDS);
}

// 야드 → 미터 (소수 2자리). EK 값 역산용. null 은 그대로 null.
export function yardsToMeters(y: number | null | undefined): number | null {
  if (y === null || y === undefined) return null;
  return round2(y / METERS_TO_YARDS);
}

// 문자열/숫자에서 첫 숫자(부호/소수/콤마 허용)를 추출. 없으면 null.
function parseNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, "").trim();
  if (s === "") return null;
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

// code 에서 색상 추출: 마지막 '-' 뒤. 예) "ABYSS(T)-50" -> "50".
function extractColor(code: string): string {
  const i = code.lastIndexOf("-");
  return i >= 0 ? code.slice(i + 1).trim() : "";
}

// 미터 기준 원본값으로 정규화 item 생성 (RICKY/QBH/SYMPHONY 공용).
function itemFromMeters(
  supplier: Supplier,
  code: string,
  color: string,
  m: {
    stock?: number | null;
    maxRoll?: number | null;
    inTransit?: number | null;
    inChina?: number | null;
    rolls?: number | null;
    updatedAt?: string;
  }
): SupplierStockItem {
  return {
    supplier,
    code,
    color,
    stockM: m.stock ?? null,
    stockY: metersToYards(m.stock ?? null),
    maxRollM: m.maxRoll ?? null,
    maxRollY: metersToYards(m.maxRoll ?? null),
    inTransitM: m.inTransit ?? null,
    inTransitY: metersToYards(m.inTransit ?? null),
    rolls: m.rolls ?? null,
    inChinaM: m.inChina ?? null,
    inChinaY: metersToYards(m.inChina ?? null),
    rawUnit: "M",
    sourceUpdatedAt: m.updatedAt,
  };
}

function buildUniformRollBatches(
  batch: string,
  totalM: number | null | undefined,
  rolls: number | null | undefined,
  putupM: number | null | undefined
): RollBatch[] {
  if (!totalM || !rolls || rolls <= 0) return [];
  const quantitiesM: number[] = [];
  if (putupM && putupM > 0 && rolls > 1) {
    const fullRollCount = Math.max(0, rolls - 1);
    const remainder = round2(totalM - fullRollCount * putupM);
    if (remainder > 0 && remainder <= putupM) {
      quantitiesM.push(...Array(fullRollCount).fill(putupM), remainder);
    } else {
      quantitiesM.push(...Array(rolls).fill(round2(totalM / rolls)));
    }
  } else {
    quantitiesM.push(...Array(rolls).fill(round2(totalM / rolls)));
  }
  const quantities = quantitiesM
    .map((m) => metersToYards(m))
    .filter((v): v is number => v !== null);
  if (!quantities.length) return [];
  return [{ batch, quantities, total: metersToYards(totalM) ?? round2(quantities.reduce((a, c) => a + c, 0)) }];
}

// ── 검증 helper ──────────────────────────────────────────────────────────
// 원단명/검색어: 영숫자/괄호/&/./-/#/공백 1~60자 (SYMPHONY 소문자 slug 포함).
const Q_RE = /^[A-Za-z0-9()&.\-#\s]{1,60}$/;
// 색상 코드: 영숫자/-/. 1~20자.
const COLOR_RE = /^[A-Za-z0-9.\-]{1,20}$/;

export function isSupplier(v: string): v is Supplier {
  return (SUPPLIERS as readonly string[]).includes(v);
}

export function isUnit(v: string): v is Unit {
  return v === "Y" || v === "M";
}

export function isValidQ(v: string): boolean {
  return Q_RE.test(v);
}

export function isValidColor(v: string): boolean {
  return COLOR_RE.test(v);
}

// 에러 메시지에서 URL/장문 토큰 제거 후 짧게 잘라 반환 (시크릿 노출 방지).
function sanitizeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/https?:\/\/\S+/gi, "upstream").slice(0, 120);
}

// set-cookie 헤더 목록 추출 (런타임별 API 차이 흡수).
function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

// 쿠키 목록에서 name 에 해당하는 값 추출. 없으면 null.
function cookieValue(cookies: string[], name: string): string | null {
  for (const c of cookies) {
    const first = c.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq).trim() === name) return first.slice(eq + 1).trim();
  }
  return null;
}

// JSON 응답에서 항목 배열을 방어적으로 추출.
function extractArray(json: unknown): Record<string, unknown>[] {
  if (Array.isArray(json)) return json as Record<string, unknown>[];
  const o = json as Record<string, unknown> | null;
  if (o) {
    for (const k of [
      "data",
      "Data",
      "colorStockLevels",
      "customers",
      "list",
      "List",
      "rows",
      "Rows",
      "result",
      "items",
    ]) {
      if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[];
    }
    // QBH shape: { Code:0, Data:{ data:[...] } }
    const nested = o.Data ?? o.data;
    if (nested && typeof nested === "object") {
      return extractArray(nested);
    }
  }
  return [];
}

// ── EK ───────────────────────────────────────────────────────────────────
// 기존 ekStock.queryStock() 재사용 (자체 5분 캐시 + 세션 20분 캐시 보유).
// 값은 이미 Y 이므로 M 을 역산한다. 발수((T)) 항목은 /api/stock 처럼 기본 제외.
async function fetchEk(q: string): Promise<SupplierStockItem[]> {
  let items: Awaited<ReturnType<typeof queryStock>>["items"];
  try {
    ({ items } = await queryStock(q));
  } catch (e) {
    // EK는 존재하지 않는 검색어에서 빈 응답을 줄 수 있다. 통합 API에서는
    // "해당 공급처 매칭 없음"을 장애가 아니라 0건으로 다룬다.
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("stock upstream empty")) return [];
    throw e;
  }
  return items
    .filter((it) => !it.isWaterproof && it.color)
    .map((it) => ({
      supplier: "ek" as const,
      code: it.code,
      color: it.color,
      stockY: it.stock,
      stockM: yardsToMeters(it.stock),
      maxRollY: it.maxRoll,
      maxRollM: yardsToMeters(it.maxRoll),
      inTransitY: it.inTransit,
      inTransitM: yardsToMeters(it.inTransit),
      rolls: null,
      inChinaM: null,
      inChinaY: null,
      rawUnit: "M" as const,
      rollBatches: it.rollBatches,
    }));
}

// ── RICKY (buyizaixian 조회 API, 인증 불필요) ─────────────────────────────
async function fetchRicky(q: string): Promise<SupplierStockItem[]> {
  const url = `http://queryapi.buyizaixian.com/fabrics/list?companyId=3450&searchkey=${encodeURIComponent(
    q
  )}&openid=dian`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`ricky upstream ${res.status}`);
  const json = await res.json().catch(() => {
    throw new Error("ricky upstream parse error");
  });
  return extractArray(json)
    .map((r) => {
      const code = String(r.bianhao ?? "").trim();
      const item = itemFromMeters("ricky", code, extractColor(code), {
        stock: parseNum(r.Zongkucun),
        maxRoll: parseNum(r.ZuidaJuan),
        inTransit: parseNum(r.CanshuA),
      });
      const id = r.id != null ? String(r.id).trim() : "";
      if (id) item.sourceId = id; // 상세(rollBatches) 조회용, 응답 미노출
      return item;
    })
    .filter((it) => it.code);
}

// RICKY 개별 원단 상세 → Batch(LOT)별 롤 수량(rollBatches). 미터를 야드로 변환한다.
// detail 행: { Lie1:"1.80 米"(수량), Lie2/Lie3:배치코드, ... }. 실패/무데이터 → 빈 배열.
async function fetchRickyRollBatches(id: string): Promise<RollBatch[]> {
  const url = `http://queryapi.buyizaixian.com/fabrics/detail?companyId=3450&Id=${encodeURIComponent(
    id
  )}&openid=dian`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`ricky detail upstream ${res.status}`);
  const json = await res.json().catch(() => {
    throw new Error("ricky detail parse error");
  });
  const order: string[] = [];
  const groups = new Map<string, number[]>();
  for (const r of extractArray(json)) {
    const qty = metersToYards(parseNum(r.Lie1));
    if (qty === null) continue;
    const lie3 = String(r.Lie3 ?? "").trim();
    const lie2 = String(r.Lie2 ?? "").trim();
    const batch = lie3 || lie2 || "UNKNOWN";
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
    const total = round2(quantities.reduce((a, c) => a + c, 0));
    return { batch, quantities, total };
  });
}

// ── QBH (buyizaixian SaaS, 로그인 후 token 쿠키 사용) ─────────────────────
const QBH_TTL_MS = 20 * 60 * 1000; // token/cookie 20분 캐시
let qbhToken: string | null = null;
let qbhTokenAt = 0;

async function qbhLogin(): Promise<string> {
  const id = process.env.QBH_LOGIN_ID;
  const pw = process.env.QBH_LOGIN_PW;
  if (!id || !pw) throw new Error("qbh not configured");
  const res = await fetch("http://m.saas.buyizaixian.com/Login/Account", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: new URLSearchParams({ LoginId: id, Password: pw }),
    redirect: "manual",
  });
  const token = cookieValue(getSetCookies(res), "mobile.token");
  if (!token) throw new Error("qbh login failed");
  return token;
}

async function getQbhToken(force = false): Promise<string> {
  const now = Date.now();
  if (!force && qbhToken && now - qbhTokenAt < QBH_TTL_MS) return qbhToken;
  qbhToken = await qbhLogin();
  qbhTokenAt = Date.now();
  return qbhToken;
}

async function qbhFetchList(token: string, q: string): Promise<Record<string, unknown>[]> {
  const url = `http://api.saas.buyizaixian.com/Stock/MyCompanyList?pageIndex=1&pageSize=100&searchkey=${encodeURIComponent(
    q
  )}&token=${encodeURIComponent(token)}&source=mobile`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`qbh upstream ${res.status}`);
  const json = await res.json().catch(() => {
    throw new Error("qbh upstream parse error");
  });
  return extractArray(json);
}

async function fetchQbhRollBatches(sourceId: string): Promise<RollBatch[]> {
  let token = await getQbhToken();
  let res = await fetch(
    `http://api.saas.buyizaixian.com/Stock/MyCompanyProduct?productid=${encodeURIComponent(
      sourceId
    )}&token=${encodeURIComponent(token)}&source=mobile`,
    { headers: { Accept: "application/json" } }
  );
  if (!res.ok) {
    token = await getQbhToken(true);
    res = await fetch(
      `http://api.saas.buyizaixian.com/Stock/MyCompanyProduct?productid=${encodeURIComponent(
        sourceId
      )}&token=${encodeURIComponent(token)}&source=mobile`,
      { headers: { Accept: "application/json" } }
    );
  }
  if (!res.ok) return [];
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const data = json?.Data as Record<string, unknown> | undefined;
  const product = data?.data as Record<string, unknown> | undefined;
  const details = Array.isArray(product?.ProductDetail)
    ? (product.ProductDetail as Record<string, unknown>[])
    : [];
  const order: string[] = [];
  const groups = new Map<string, number[]>();
  for (const row of details) {
    const qty = metersToYards(parseNum(row.MingxiMishu));
    if (qty === null) continue;
    const batch = String(row.pihao ?? "UNKNOWN").trim() || "UNKNOWN";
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
    return { batch, quantities, total: round2(quantities.reduce((a, c) => a + c, 0)) };
  });
}

async function fetchQbh(q: string): Promise<SupplierStockItem[]> {
  let token = await getQbhToken();
  let rows: Record<string, unknown>[];
  try {
    rows = await qbhFetchList(token, q);
  } catch {
    // 토큰 만료 가능 → 1회 재로그인 후 재시도
    token = await getQbhToken(true);
    rows = await qbhFetchList(token, q);
  }
  return rows
    .map((r) => {
      const code = String(r.bianhao ?? "").trim();
      return {
        ...itemFromMeters("qbh", code, extractColor(code), {
          stock: parseNum(r.Canshu11),
          maxRoll: parseNum(r.Canshu12),
          inTransit: parseNum(r.Canshu13),
        }),
        sourceId: r.id ? String(r.id) : undefined,
      };
    })
    .filter((it) => it.code);
}

// ── SYMPHONY (lovehomefabrics, JWT + customer context) ────────────────────
const SYM_BASE = "https://api.lovehomefabrics.com";
const SYM_TTL_MS = 6 * 60 * 60 * 1000; // token 6시간 캐시
const SYM_DEFAULT_CUSTOMER = "100533";
let symToken: string | null = null;
let symCustomerId: string | null = null;
let symTokenAt = 0;

function symHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "BRAND-CONTEXT": "symphonymills",
    "HUB-CONTEXT": "asia_pacific",
    "Accept-Language": "en",
    Accept: "application/json",
    ...extra,
  };
}

async function symAuthenticate(): Promise<string> {
  const email = process.env.SYMPHONY_LOGIN_ID;
  const password = process.env.SYMPHONY_LOGIN_PW;
  if (!email || !password) throw new Error("symphony not configured");
  const res = await fetch(`${SYM_BASE}/authenticate`, {
    method: "POST",
    headers: symHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`symphony auth ${res.status}`);
  const json = (await res.json().catch(() => {
    throw new Error("symphony auth parse error");
  })) as Record<string, unknown>;
  const token =
    json?.token ?? json?.accessToken ?? (json?.data as Record<string, unknown>)?.token;
  if (!token) throw new Error("symphony login failed");
  return String(token);
}

async function symGetCustomerId(token: string): Promise<string> {
  try {
    const res = await fetch(`${SYM_BASE}/customers`, {
      headers: symHeaders({ "LOVEHOMEFABRICS-ACCESSTOKEN": token }),
    });
    if (res.ok) {
      const json = await res.json();
      const arr = extractArray(json);
      const id = arr[0]?.id ?? (json as Record<string, unknown>)?.id;
      if (id) return String(id);
    }
  } catch {
    // customer 조회 실패 시 기본 id 로 폴백
  }
  return SYM_DEFAULT_CUSTOMER;
}

async function getSymAuth(force = false): Promise<{ token: string; customerId: string }> {
  const now = Date.now();
  if (!force && symToken && symCustomerId && now - symTokenAt < SYM_TTL_MS) {
    return { token: symToken, customerId: symCustomerId };
  }
  symToken = await symAuthenticate();
  symCustomerId = await symGetCustomerId(symToken);
  symTokenAt = Date.now();
  return { token: symToken, customerId: symCustomerId };
}

async function symColorStock(
  slug: string,
  auth: { token: string; customerId: string }
): Promise<Response> {
  return fetch(`${SYM_BASE}/articles/${encodeURIComponent(slug)}/colorstock`, {
    headers: symHeaders({
      "LOVEHOMEFABRICS-ACCESSTOKEN": auth.token,
      "CUSTOMER-CONTEXT": auth.customerId,
    }),
  });
}

async function symConfig(slug: string, auth: { token: string; customerId: string }): Promise<Response> {
  return fetch(`${SYM_BASE}/articles/${encodeURIComponent(slug)}/config`, {
    headers: symHeaders({
      "LOVEHOMEFABRICS-ACCESSTOKEN": auth.token,
      "CUSTOMER-CONTEXT": auth.customerId,
    }),
  });
}

async function fetchSymphonyRollBatches(slug: string, color: string): Promise<RollBatch[]> {
  let auth = await getSymAuth();
  let res = await symConfig(slug, auth);
  if (res.status === 403) {
    auth = await getSymAuth(true);
    res = await symConfig(slug, auth);
  }
  if (!res.ok) return [];
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const colorOptions = Array.isArray(json?.colorOptions)
    ? (json.colorOptions as Record<string, unknown>[])
    : [];
  const option = colorOptions.find((o) => {
    const c = o.color as Record<string, unknown> | undefined;
    return String(c?.name ?? "").trim().toLowerCase() === color.toLowerCase();
  });
  if (!option) return [];
  const rollStock = option.rollStockLevel as Record<string, unknown> | null | undefined;
  const lotStock = option.lotStockLevel as Record<string, unknown> | null | undefined;
  if (rollStock) {
    const total = parseNum((rollStock.totalStock as Record<string, unknown> | undefined)?.value);
    const rolls = parseNum(rollStock.rollsInStock);
    const putup = parseNum((rollStock.putup as Record<string, unknown> | undefined)?.value);
    return buildUniformRollBatches("ROLL", total, rolls, putup);
  }
  if (lotStock) {
    const rolls = parseNum(lotStock.rollsInLot);
    const putup = parseNum((lotStock.putup as Record<string, unknown> | undefined)?.value);
    const total = rolls && putup ? round2(rolls * putup) : null;
    return buildUniformRollBatches("LOT", total, rolls, putup);
  }
  return [];
}

async function fetchSymphony(q: string): Promise<SupplierStockItem[]> {
  const slug = q.trim().toLowerCase();
  let auth = await getSymAuth();
  let res = await symColorStock(slug, auth);
  if (res.status === 403) {
    // 토큰 만료 → 강제 재인증 후 재시도
    auth = await getSymAuth(true);
    res = await symColorStock(slug, auth);
  }
  if (res.status === 404) return []; // 존재하지 않는 slug → 빈 결과
  if (!res.ok) throw new Error(`symphony upstream ${res.status}`);
  const json = await res.json().catch(() => {
    throw new Error("symphony upstream parse error");
  });
  return extractArray(json)
    .map((r) => {
      const colorObj = r.color as Record<string, unknown> | undefined;
      const color = String(colorObj?.name ?? "").trim();
      const level = r.stockLevel as Record<string, unknown> | undefined;
      const transit = r.stockLevelInTransit as Record<string, unknown> | undefined;
      const china = r.stockLevelInChina as Record<string, unknown> | undefined;
      const code = color ? `${slug.toUpperCase()}-${color}` : slug.toUpperCase();
      return {
        ...itemFromMeters("symphony", code, color, {
          stock: parseNum((level?.totalStock as Record<string, unknown>)?.value),
          inTransit: parseNum((transit?.totalStock as Record<string, unknown>)?.value),
          inChina: parseNum((china?.totalStock as Record<string, unknown>)?.value),
          rolls: parseNum(level?.rollsInStock),
        }),
        sourceId: slug,
      };
    })
    .filter((it) => it.color);
}

// ── 캐시 (supplier+q 단위, 5분 TTL, 성공만 저장) ──────────────────────────
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_ITEMS = 50;

interface CacheEntry {
  at: number;
  items: SupplierStockItem[];
}
const itemsCache = new Map<string, CacheEntry>();

const FETCHERS: Record<Supplier, (q: string) => Promise<SupplierStockItem[]>> = {
  ek: fetchEk,
  ricky: fetchRicky,
  qbh: fetchQbh,
  symphony: fetchSymphony,
};

// supplier+q 전체 목록 조회 (색상 필터 적용 전). 실패는 캐시하지 않는다.
async function getItems(supplier: Supplier, q: string): Promise<SupplierStockItem[]> {
  const key = `${supplier}:${q.trim().toUpperCase()}`;
  const hit = itemsCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items;
  const items = await FETCHERS[supplier](q); // throw 시 캐시 미저장
  itemsCache.set(key, { at: Date.now(), items });
  return items;
}

// API 응답용 정리본을 만든다. 캐시 객체를 변형하지 않도록 얕은 복사본을 반환하며
// 내부 sourceId 는 항상 제거하고, detail 이 아니면 rollBatches 도 제거한다.
// includeTransit=false(고객 기본)면 입고예정(inTransit*)/중국재고(inChina*)는 내부/가용성
// 컨텍스트이므로 응답에서 제외한다. detail 여부는 inTransit 노출에 영향을 주지 않는다.
function toResponseItem(
  it: SupplierStockItem,
  detail: boolean,
  includeTransit: boolean
): ResponseStockItem {
  const { sourceId: omittedSourceId, ...rest } = it;
  void omittedSourceId;
  const copy: ResponseStockItem = { ...rest };
  if (!detail) delete copy.rollBatches;
  if (!includeTransit) {
    delete copy.inTransitM;
    delete copy.inTransitY;
    delete copy.inChinaM;
    delete copy.inChinaY;
  }
  return copy;
}

/**
 * 단일 공급사 재고 조회. color 지정 시 추출 색상이 정확히 일치(대소문자 무시)하는
 * 항목만 반환. 최대 50개. 실패 시 sanitize된 메시지로 throw.
 *
 * detail=true 면 롤/LOT(BATCH) 상세(rollBatches)까지 채운다. 색상 필터를 먼저 적용한
 * 뒤(RICKY 는 매칭 항목만) 상세를 조회하므로 detail 이어도 불필요한 업스트림 호출은 없다.
 * 기본(detail=false)은 rollBatches 없이 가벼운 응답을 돌려준다.
 */
export async function querySupplierStock(params: QueryParams): Promise<ResponseStockItem[]> {
  const { supplier, q, color, detail } = params;
  const includeTransit = params.includeTransit === true;
  const all = await getItems(supplier, q);
  let result = all;
  if (color) {
    const c = color.toLowerCase();
    result = all.filter((it) => it.color.toLowerCase() === c);
  }
  result = result.slice(0, MAX_ITEMS);

  // RICKY 는 상세 조회 API 가 있어 색상 필터 후 매칭 항목만 rollBatches 를 채운다.
  // 개별 상세 실패는 무시(해당 항목 rollBatches 미첨부).
  if (detail && supplier === "ricky") {
    return Promise.all(
      result.map(async (it) => {
        const base = toResponseItem(it, false, includeTransit);
        if (!it.sourceId) return base;
        try {
          const rollBatches = await fetchRickyRollBatches(it.sourceId);
          return rollBatches.length ? { ...base, rollBatches } : base;
        } catch {
          return base;
        }
      })
    );
  }

  // QBH 는 MyCompanyList 목록 row 의 ProductDetail 은 비어 있지만,
  // /Stock/MyCompanyProduct?productid={id} 상세 endpoint 에서 MingxiMishu/pihao
  // 형태로 롤 수량 + 批号(BATCH)가 내려온다.
  if (detail && supplier === "qbh") {
    return Promise.all(
      result.map(async (it) => {
        const base = toResponseItem(it, false, includeTransit);
        if (!it.sourceId) return base;
        try {
          const rollBatches = await fetchQbhRollBatches(it.sourceId);
          return rollBatches.length ? { ...base, rollBatches } : base;
        } catch {
          return base;
        }
      })
    );
  }

  // SYMPHONY 는 LOT 번호는 제공하지 않지만 주문 config API 에서
  // rollsInStock + putup + totalStock 을 제공한다. detail=true 때 고객이 볼 수 있는
  // 롤 수량 리스트를 ROLL 그룹으로 만든다(추정 Batch 번호는 만들지 않는다).
  if (detail && supplier === "symphony") {
    return Promise.all(
      result.map(async (it) => {
        const base = toResponseItem(it, false, includeTransit);
        const slug = it.sourceId;
        if (!slug) return base;
        try {
          const rollBatches = await fetchSymphonyRollBatches(slug, it.color);
          return rollBatches.length ? { ...base, rollBatches } : base;
        } catch {
          return base;
        }
      })
    );
  }

  // EK 는 목록 조회 시 이미 rollBatches 를 담고 있어 detail 이면 그대로 노출한다.
  // 그 외 공급사는 rollBatches 가 없으므로 detail 이어도 미첨부된다.
  return result.map((it) => toResponseItem(it, detail === true, includeTransit));
}

/**
 * 4개 공급사를 병렬 조회. 개별 공급사 실패는 ok=false + sanitize된 error 로 담고
 * 나머지 결과는 그대로 반환한다 (부분 성공 허용).
 */
export async function queryAllSupplierStock(
  params: Omit<QueryParams, "supplier">
): Promise<SupplierOutcome[]> {
  const settled = await Promise.allSettled(
    SUPPLIERS.map((supplier) => querySupplierStock({ ...params, supplier }))
  );
  return settled.map((r, i) => {
    const supplier = SUPPLIERS[i];
    if (r.status === "fulfilled") {
      return { supplier, ok: true, count: r.value.length, items: r.value };
    }
    return {
      supplier,
      ok: false,
      count: 0,
      items: [],
      error: sanitizeError(r.reason),
    };
  });
}
