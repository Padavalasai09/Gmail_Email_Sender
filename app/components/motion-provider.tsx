"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

/**
 * Lightweight 60fps ambient motion layer for the whole workspace:
 * 1) Razor-thin glowing route transition bar on tab switches.
 * 2) Pointer-tracked radial spotlight variables (--mx, --my) on interactive cards.
 */
export default function MotionProvider() {
  const pathname = usePathname();
  const [routeKey, setRouteKey] = useState(0);
  const [showBar, setShowBar] = useState(false);

  useEffect(() => {
    setRouteKey((k) => k + 1);
    setShowBar(true);
    const timer = window.setTimeout(() => setShowBar(false), 620);
    return () => window.clearTimeout(timer);
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let rafId = 0;
    let lastEvent: PointerEvent | null = null;

    const updateSpotlight = () => {
      rafId = 0;
      const ev = lastEvent;
      if (!ev) return;
      const target = ev.target instanceof Element
        ? ev.target.closest<HTMLElement>(
            ".jdh-card, .ljs-job-card, .jdh-kpi, .jdh-history-card, .feature-card, .hero-panel, .li-post-kpi, .wd-audit-card",
          )
        : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--mx", `${(ev.clientX - rect.left).toFixed(1)}px`);
      target.style.setProperty("--my", `${(ev.clientY - rect.top).toFixed(1)}px`);
    };

    const handleMove = (ev: PointerEvent) => {
      lastEvent = ev;
      if (!rafId) rafId = window.requestAnimationFrame(updateSpotlight);
    };

    document.addEventListener("pointermove", handleMove, { passive: true });
    return () => {
      document.removeEventListener("pointermove", handleMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, []);

  if (!showBar) return null;

  return (
    <div key={routeKey} className="wx-route-bar" aria-hidden="true">
      <span className="wx-route-bar-fill" />
    </div>
  );
}
