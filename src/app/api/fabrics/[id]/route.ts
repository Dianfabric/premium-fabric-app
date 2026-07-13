import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase";
import { EK_SUPPLIERS } from "@/lib/visibility";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const supabase = createServiceClient();
  // 고객 사이트 노출 대상 공급사 원단만 허용한다.
  const { data, error } = await supabase
    .from("fabrics")
    .select("*")
    .eq("id", id)
    .in("supplier", EK_SUPPLIERS)
    .single();

  if (error || !data) {
    return NextResponse.json(
      { error: "원단을 찾을 수 없습니다" },
      { status: 404 }
    );
  }

  // 같은 이름의 다른 컬러웨이 조회
  const { data: variants } = await supabase
    .from("fabrics")
    .select("id, name, color_code, image_url, price_per_yard")
    .eq("name", data.name)
    .in("supplier", EK_SUPPLIERS)
    .eq("is_active", true)
    .neq("id", id)
    .order("color_code", { ascending: true })
    .limit(50);

  const { embedding, ...fabric } = data;
  return NextResponse.json({ ...fabric, colorVariants: variants || [] });
}
