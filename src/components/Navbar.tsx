"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

export default function Navbar() {
  const pathname = usePathname();
  const isFabrics = pathname === "/" || pathname === "/fabrics" || pathname.startsWith("/fabric/");

  return (
    <header
      className="sticky top-0 z-50 border-b"
      style={{
        background: "rgba(255,255,255,.94)",
        backdropFilter: "blur(8px)",
        borderColor: "var(--line)",
      }}
    >
      <div className="max-w-[1320px] mx-auto h-[64px] sm:h-[70px] px-4 sm:px-8 flex items-center justify-between gap-3">
        <Link
          href="/"
          aria-label="PREMIUM FABRIC"
          className="flex items-end shrink-0"
          onClick={(e) => {
            // 로고 = 홈: 저장된 필터/스크롤 전부 해제하고 깨끗한 원단목록으로
            e.preventDefault();
            try {
              sessionStorage.removeItem("premium-fabrics-state");
              sessionStorage.removeItem("premium-fabrics-scrollY");
            } catch {}
            window.location.href = "/fabrics";
          }}
        >
          <span
            className="leading-none text-[24px] sm:text-[28px] uppercase"
            style={{ fontFamily: "'Jost', sans-serif", fontWeight: 700, letterSpacing: ".14em", color: "#16181d" }}
          >
            PREMIUM FABRIC
          </span>
        </Link>

        <nav className="flex gap-[18px] sm:gap-[30px] text-[13px] sm:text-[14px] tracking-[.02em]" style={{ color: "var(--navy2)" }}>
          <Link
            href="/fabrics"
            className={`py-2 relative hover:text-[var(--navy)] transition-colors ${
              isFabrics ? "font-semibold text-[var(--navy)]" : ""
            }`}
          >
            원단 컬렉션
            {isFabrics && (
              <span
                className="absolute left-0 right-0 -bottom-px h-[2px]"
                style={{ background: "var(--navy)" }}
              />
            )}
          </Link>
        </nav>
      </div>
    </header>
  );
}
