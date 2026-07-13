/**
 * CLIP 벡터 기반 원단 자동 분류 스크립트
 *
 * 각 원단의 임베딩 벡터를 카테고리/색상 텍스트 임베딩과 비교하여
 * pattern_detail(패턴 상세), category(색상) 컬럼을 자동 업데이트
 *
 * 실행: node scripts/classify-fabrics.mjs
 */

import { createClient } from "@supabase/supabase-js";
import { AutoTokenizer, CLIPTextModelWithProjection, env } from "@huggingface/transformers";

env.allowLocalModels = false;

// ─── Supabase 설정 (.env.local에서 읽기) ───
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
const envContent = readFileSync(envPath, "utf-8");
const envVars = {};
envContent.split("\n").forEach((line) => {
  const [key, ...vals] = line.split("=");
  if (key && vals.length) envVars[key.trim()] = vals.join("=").trim();
});

const SUPABASE_URL = envVars.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = envVars.SUPABASE_SERVICE_KEY;
if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("❌ .env.local에서 Supabase 키를 찾을 수 없습니다");
  process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ─── 분류 라벨 정의 (강화된 프롬프트) ───
// 각 카테고리에 5~8개 프롬프트로 앙상블. 시각적 특징을 구체적으로 묘사.
const PATTERN_LABELS = {
  "무지": [
    "a solid color fabric with no pattern, smooth uniform single tone",
    "plain monochrome upholstery fabric, flat even texture without any design",
    "single color fabric swatch, no stripes no checks no motifs",
    "uniform dyed textile, one solid color throughout",
    "simple plain fabric with consistent color and no visible pattern",
  ],
  "벨벳": [
    "velvet fabric with soft pile texture, luxurious sheen and depth",
    "plush velvet upholstery with light reflecting off soft dense fibers",
    "crushed velvet textile showing light and shadow on pile surface",
    "rich velvet material with characteristic soft nap and luster",
    "velvety smooth fabric with dense short pile giving shimmer effect",
  ],
  "스웨이드": [
    "suede fabric with matte brushed texture like soft leather",
    "microfiber suede textile with fine napped surface, no shine",
    "suede-like fabric with soft matte finish resembling brushed animal hide",
    "faux suede material with characteristic velvety matte hand feel",
  ],
  "인조가죽": [
    "faux leather fabric with smooth glossy surface and slight texture",
    "synthetic leather material, artificial leather grain visible",
    "PU leather fabric with smooth surface imitating real leather",
    "vinyl leatherette upholstery with leather-like grain pattern",
  ],
  "린넨": [
    "linen fabric with natural slub texture and visible fiber weave",
    "natural linen textile with irregular woven threads showing",
    "linen-like fabric with organic rough texture and breathable weave",
    "woven linen material showing natural flax fiber irregularities",
  ],
  "자카드": [
    "jacquard woven fabric with intricate raised pattern woven into textile",
    "damask jacquard upholstery with tone-on-tone woven design",
    "jacquard fabric showing complex woven geometric or floral motif",
    "brocade jacquard material with elaborate interwoven decorative pattern",
  ],
  "시어": [
    "sheer transparent lightweight fabric you can see through",
    "translucent thin curtain fabric with light passing through",
    "voile organza sheer textile that is semi-transparent and airy",
    "gauzy lightweight see-through fabric for curtains",
  ],
  "부클": [
    "boucle fabric with three-dimensional bumpy looped surface texture, no geometric pattern",
    "nubby boucle textile with raised curly loops protruding from surface, bubbly popcorn-like",
    "thick boucle weave with irregular small round knots and curled fibers, plush cushioned uneven terrain",
    "soft pillowy boucle material with visible raised loop texture, not flat not patterned with lines",
    "boucle upholstery with characteristic protruding loops creating bumpy pebbly surface, purely textural",
  ],
  "하운드투스": [
    "houndstooth pattern with jagged four-pointed star checks in high contrast two-tone",
    "broken check pattern with tooth-shaped notched edges, abstract checkerboard",
    "two-tone tessellated pattern with diagonal jagged teeth, not smooth squares",
    "classic houndstooth dogstooth motif with pointed angular shapes repeating",
    "high-contrast black and white jagged check pattern with star-like motifs, not zigzag lines",
  ],
  "스트라이프": [
    "striped fabric with parallel lines running in one direction only, no crossing grid",
    "vertical or horizontal stripe pattern with alternating color bands, unidirectional",
    "pinstripe or wide stripe with straight continuous parallel lines, not a plaid grid",
    "bold striped textile with evenly spaced linear bands, lines go one way only",
    "linear stripe pattern with consistent parallel lines, no perpendicular crossing",
  ],
  "체크": [
    "checkered plaid fabric with perpendicular grid of crossing vertical and horizontal lines forming squares",
    "tartan plaid pattern with intersecting colored stripes creating layered grid of squares",
    "gingham buffalo check with clean straight-edged squares, no jagged tooth notches",
    "plaid grid pattern with both vertical and horizontal bands crossing to form rectangles",
    "checked pattern with smooth square blocks from intersecting perpendicular lines, not one-direction stripes",
  ],
  "헤링본": [
    "herringbone pattern with broken staggered V-shaped zigzag columns, low contrast tonal",
    "fish bone weave pattern with parallel diagonal lines reversing direction column by column",
    "subtle herringbone twill with offset V-shapes, not star checks, not smooth zigzag",
    "tonal two-color herringbone with staggered broken zigzag, softer than houndstooth",
    "herringbone weave showing rows of slanted lines that reverse at staggered break points, not continuous chevron",
  ],
  "추상": [
    "abstract artistic pattern fabric with non-representational creative design",
    "modern abstract print textile with irregular shapes and artistic composition",
    "contemporary abstract fabric with geometric or organic artistic motifs",
    "artistic abstract pattern material with creative non-figurative design",
  ],
  "자연": [
    "nature-inspired scenic pattern fabric with landscape mountain water imagery",
    "natural landscape print textile showing trees sky clouds nature scenes",
    "nature themed fabric pattern with outdoor scenery and natural elements",
    "scenic nature print material with realistic natural world imagery",
  ],
  "동물": [
    "animal print fabric with leopard spots, zebra stripes, or snake skin pattern",
    "animal skin pattern textile showing leopard cheetah spots or tiger stripes",
    "wild animal print material with safari-style predator skin patterns",
    "faux animal hide pattern fabric like leopard, zebra, crocodile, or python",
  ],
  "식물": [
    "floral botanical print fabric with flowers leaves and plant designs",
    "flower pattern textile with roses, petals, botanical garden imagery",
    "botanical leaf and flower printed fabric with natural plant motifs",
    "tropical or garden floral fabric showing detailed flower and foliage designs",
    "plant pattern material with leaf vine flower botanical illustrations",
  ],
  "큰패턴": [
    "large scale bold pattern fabric with big oversized decorative motifs",
    "dramatic large print textile with prominent big repeated design elements",
    "oversized pattern material with large eye-catching graphic designs",
    "bold large motif fabric with statement-making big pattern repeats",
  ],
};

const COLOR_LABELS = {
  "화이트": [
    "pure white bright clean fabric, snow white color",
    "white colored textile material, bright and clean without any tint",
    "crisp white fabric, bright pure white tone",
  ],
  "아이보리": [
    "ivory cream off-white fabric with warm yellowish white tone",
    "ivory colored textile, slightly warm white with cream undertone",
    "off-white cream fabric, warmer than pure white with subtle yellow",
  ],
  "베이지": [
    "beige tan sand colored fabric, warm neutral light brown tone",
    "beige fabric with sandy warm neutral color, between cream and light brown",
    "tan khaki beige textile, muted warm earthy light tone",
  ],
  "브라운": [
    "brown chocolate coffee colored fabric, dark warm earth tone",
    "deep brown fabric, rich chocolate or walnut colored textile",
    "dark brown material, warm chestnut or espresso brown shade",
  ],
  "그레이": [
    "gray grey colored fabric, neutral cool medium tone between black and white",
    "grey fabric, silver charcoal or medium neutral grey tone",
    "gray textile material in cool neutral tone, not warm not cool",
  ],
  "차콜": [
    "dark charcoal grey fabric, very dark grey almost black",
    "charcoal colored textile, deep dark grey with subtle warmth",
    "dark grey nearly black fabric, anthracite charcoal shade",
  ],
  "블랙": [
    "pure black dark fabric, deep solid black color",
    "jet black colored textile, darkest black tone material",
    "solid black fabric, dark as night without any color tint",
  ],
  "네이비": [
    "navy dark blue fabric, deep dark midnight blue color",
    "navy blue textile, very dark blue like deep ocean at night",
    "dark navy fabric, deep rich blue darker than royal blue",
  ],
  "블루": [
    "blue colored fabric, medium bright blue sky or cobalt tone",
    "blue textile material, clear blue like sky or ocean surface",
    "bright blue fabric, vivid medium blue color",
  ],
  "그린": [
    "green colored fabric, forest emerald or olive green tone",
    "green textile, natural green like leaves grass or moss",
    "green material in emerald olive sage or forest shade",
  ],
  "레드": [
    "red colored fabric, bright crimson scarlet or burgundy tone",
    "red textile material, vivid warm red from cherry to wine",
    "deep red fabric, rich red crimson or dark wine shade",
  ],
  "핑크": [
    "pink colored fabric, soft rose blush or salmon pink tone",
    "pink textile, light feminine pink from pastel to hot pink",
    "pink material, gentle rosy blush colored fabric",
  ],
  "옐로우": [
    "yellow colored fabric, bright sunny golden yellow tone",
    "yellow textile material, warm bright cheerful yellow shade",
    "golden yellow fabric, from pale lemon to rich mustard",
  ],
  "오렌지": [
    "orange colored fabric, warm tangerine amber or rust tone",
    "orange textile material, warm between red and yellow",
    "orange fabric, from bright tangerine to muted terracotta",
  ],
  "퍼플": [
    "purple violet colored fabric, rich plum lavender or aubergine",
    "purple textile material, from light lavender to deep plum",
    "violet purple fabric, regal deep purple or soft lilac shade",
  ],
  "민트": [
    "mint green aqua turquoise colored fabric, cool light blue-green",
    "mint teal textile, fresh light green with blue undertone",
    "turquoise aqua fabric, cool refreshing blue-green pastel",
  ],
};

// ─── 유틸 ───
function cosineSimilarity(a, b) {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function l2Normalize(vec) {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm > 0 ? vec.map((v) => v / norm) : vec;
}

async function getTextEmbedding(tokenizer, model, text) {
  const inputs = tokenizer(text, { padding: true, truncation: true });
  const output = await model(inputs);
  const rawData = output.text_embeds?.data || output.text_embeddings?.data;
  if (!rawData) throw new Error("텍스트 임베딩 추출 실패");
  return l2Normalize(Array.from(rawData));
}

// ─── 메인 ───
async function main() {
  console.log("=== CLIP 벡터 기반 원단 자동 분류 ===\n");

  // 1. CLIP 텍스트 모델 로드
  console.log("[1/4] CLIP 텍스트 모델 로딩...");
  const tokenizer = await AutoTokenizer.from_pretrained("Xenova/clip-vit-base-patch32");
  const model = await CLIPTextModelWithProjection.from_pretrained(
    "Xenova/clip-vit-base-patch32",
    { dtype: "q8" }
  );
  console.log("  ✓ 모델 로드 완료\n");

  // 2. 카테고리/색상 텍스트 임베딩 생성
  console.log("[2/4] 카테고리 & 색상 텍스트 임베딩 생성...");

  const patternEmbeddings = {};
  for (const [label, texts] of Object.entries(PATTERN_LABELS)) {
    // 여러 텍스트의 임베딩 평균으로 더 정확하게
    const embeddings = await Promise.all(
      texts.map((t) => getTextEmbedding(tokenizer, model, t))
    );
    const avg = embeddings[0].map((_, i) =>
      embeddings.reduce((sum, emb) => sum + emb[i], 0) / embeddings.length
    );
    patternEmbeddings[label] = l2Normalize(avg);
  }
  console.log(`  ✓ 패턴 ${Object.keys(patternEmbeddings).length}개 라벨 준비`);

  const colorEmbeddings = {};
  for (const [label, texts] of Object.entries(COLOR_LABELS)) {
    const embeddings = await Promise.all(
      texts.map((t) => getTextEmbedding(tokenizer, model, t))
    );
    const avg = embeddings[0].map((_, i) =>
      embeddings.reduce((sum, emb) => sum + emb[i], 0) / embeddings.length
    );
    colorEmbeddings[label] = l2Normalize(avg);
  }
  console.log(`  ✓ 색상 ${Object.keys(colorEmbeddings).length}개 라벨 준비\n`);

  // 3. Supabase에서 원단 데이터 가져오기
  console.log("[3/4] Supabase에서 원단 데이터 로드...");

  let allFabrics = [];
  let page = 0;
  const pageSize = 1000; // Supabase 최대 1000

  while (true) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    console.log(`  로딩 중... (${from}~${to})`);

    const { data, error } = await supabase
      .from("fabrics")
      .select("id, name, color_code, embedding, fabric_type, pattern_detail, category")
      .not("embedding", "is", null)
      .range(from, to);

    if (error) {
      console.error("  DB 오류:", error.message);
      break;
    }
    if (!data || data.length === 0) break;
    allFabrics = allFabrics.concat(data);
    console.log(`  → ${data.length}개 로드 (총 ${allFabrics.length}개)`);
    if (data.length < pageSize) break; // 마지막 페이지
    page++;
  }

  console.log(`  ✓ 총 ${allFabrics.length}개 원단 로드 완료\n`);

  // 4. 분류 실행
  console.log("[4/4] 분류 시작...\n");

  let updated = 0;
  let errors = 0;

  for (let i = 0; i < allFabrics.length; i++) {
    const fabric = allFabrics[i];

    // embedding은 string으로 올 수 있음 (pgvector)
    let embedding = fabric.embedding;
    if (typeof embedding === "string") {
      embedding = JSON.parse(embedding.replace(/^\[/, "[").replace(/\]$/, "]"));
    }
    if (!Array.isArray(embedding) || embedding.length !== 512) {
      console.log(`  ⚠ ${fabric.name}: 임베딩 형식 오류 (스킵)`);
      errors++;
      continue;
    }

    const normalizedEmb = l2Normalize(embedding);

    // 패턴 분류
    let bestPattern = "";
    let bestPatternScore = -1;
    for (const [label, textEmb] of Object.entries(patternEmbeddings)) {
      const score = cosineSimilarity(normalizedEmb, textEmb);
      if (score > bestPatternScore) {
        bestPatternScore = score;
        bestPattern = label;
      }
    }

    // 색상 분류 (다중 태깅: 1등 대비 95% 이상이면 모두 포함, 최대 3개)
    const colorScores = [];
    for (const [label, textEmb] of Object.entries(colorEmbeddings)) {
      const score = cosineSimilarity(normalizedEmb, textEmb);
      colorScores.push({ label, score });
    }
    colorScores.sort((a, b) => b.score - a.score);

    const topColorScore = colorScores[0].score;
    const COLOR_THRESHOLD_RATIO = 0.95; // 1등 대비 95% 이상이면 포함
    const MAX_COLORS = 3;
    const matchedColors = colorScores
      .filter((c) => c.score >= topColorScore * COLOR_THRESHOLD_RATIO)
      .slice(0, MAX_COLORS)
      .map((c) => c.label);

    // DB CHECK 제약조건:
    //   fabric_type: 무지, 벨벳, 패턴, 스웨이드, 인조가죽 (5개만)
    //   pattern_detail: 제한 없음
    //   notes: 제한 없음 → 색상 저장용 (쉼표 구분 다중 태깅)
    const ALLOWED_TYPES = ["무지", "벨벳", "패턴", "스웨이드", "인조가죽"];
    const SUB_PATTERNS = [
      "부클", "하운드투스", "스트라이프", "체크", "헤링본",
      "추상", "자연", "동물", "식물", "큰패턴"
    ];

    const isSubPattern = SUB_PATTERNS.includes(bestPattern);
    let fabricType = isSubPattern ? "패턴" : bestPattern;
    if (!ALLOWED_TYPES.includes(fabricType)) {
      fabricType = "무지";
    }
    const patternDetail = isSubPattern ? bestPattern : null;
    const colorStr = matchedColors.join(","); // "베이지,브라운" 형식

    const updateData = {
      fabric_type: fabricType,
      pattern_detail: patternDetail,
      notes: colorStr,
      auto_classified: true,
    };

    const { error: updateError } = await supabase
      .from("fabrics")
      .update(updateData)
      .eq("id", fabric.id);

    if (updateError) {
      console.log(`  ✗ ${fabric.name}: 업데이트 실패 - ${updateError.message}`);
      errors++;
    } else {
      updated++;
      const progress = `[${i + 1}/${allFabrics.length}]`;
      console.log(
        `  ${progress} ${fabric.name} → 종류: ${fabricType}${patternDetail ? ` (${patternDetail})` : ""} | 색상: ${colorStr} (${(bestPatternScore * 100).toFixed(1)}%)`
      );
    }
  }

  console.log(`\n=== 분류 완료 ===`);
  console.log(`  ✓ 업데이트: ${updated}개`);
  console.log(`  ✗ 오류: ${errors}개`);
  console.log(`  총: ${allFabrics.length}개\n`);
}

main().catch(console.error);
