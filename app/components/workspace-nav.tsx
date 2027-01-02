"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isOwnerEmail } from "@/lib/owner-access";

type NavItem = {
  href: string;
  label: string;
  ownerOnly?: boolean;
  icon: JSX.Element;
};

const NAV_ITEMS: NavItem[] = [
  {
    href: "/",
    label: "Outreach",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11Zm2.3.5 5.7 4.3L17.7 7H6.3Zm11.7 2.2-5.4 4.1a1 1 0 0 1-1.2 0L6 9.2v8.3c0 .3.2.5.5.5h11c.3 0 .5-.2.5-.5V9.2Z" />
      </svg>
    ),
  },
  {
    href: "/job-discovery",
    label: "Job Discovery",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm3.9 6.1-2.2 5.6a1.5 1.5 0 0 1-.8.8l-5.6 2.2 2.2-5.6a1.5 1.5 0 0 1 .8-.8l5.6-2.2ZM12 11a1 1 0 1 0 1 1 1 1 0 0 0-1-1Z" />
      </svg>
    ),
  },
  {
    href: "/linkedin-contacts",
    label: "LinkedIn Finder",
    ownerOnly: true,
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M10.5 3a7.5 7.5 0 0 1 6 12l4.2 4.3a1 1 0 0 1-1.4 1.4l-4.3-4.2a7.5 7.5 0 1 1-4.5-13.5Zm0 2a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z" />
      </svg>
    ),
  },
  {
    href: "/workday",
    label: "Workday Auto-Fill",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m13 2-8 12h6l-1 8 8-12h-6l1-8Z" />
      </svg>
    ),
  },
  {
    href: "/naukri",
    label: "Naukri Auto-Apply",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1h4a2 2 0 0 1 2 2v4H3V6a2 2 0 0 1 2-2h4Zm2 0h2V3h-2v1Zm10 8v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7h7v2h4v-2h7Z" />
      </svg>
    ),
  },
  {
    href: "/resumes",
    label: "Resumes",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 2v5h5l-5-5ZM8 12v2h8v-2H8Zm0 4v2h6v-2H8Z" />
      </svg>
    ),
  },
  {
    href: "/insights",
    label: "Insights",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 19h16v2H4v-2Zm1-3h3v-6H5v6Zm5 0h3V5h-3v11Zm5 0h3v-9h-3v9Z" />
      </svg>
    ),
  },
];

let cachedIsOwner: boolean | null = null;

export default function WorkspaceNav() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement | null>(null);
  const linkRefs = useRef<Record<string, HTMLAnchorElement | null>>({});
  const [isOwner, setIsOwner] = useState<boolean>(cachedIsOwner ?? false);
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useEffect(() => {
    let active = true;
    fetch("/api/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { connected?: boolean; email?: string } | null) => {
        const next = Boolean(d?.connected && isOwnerEmail(d.email));
        cachedIsOwner = next;
        if (active) setIsOwner(next);
      })
      .catch(() => {
        cachedIsOwner = false;
        if (active) setIsOwner(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const visibleItems = useMemo(
    () => NAV_ITEMS.filter((item) => !item.ownerOnly || isOwner),
    [isOwner],
  );

  const activeHref =
    visibleItems.find((item) =>
      item.href === "/" ? pathname === "/" : pathname.startsWith(item.href),
    )?.href ?? "/";

  const measure = useCallback(() => {
    const navEl = navRef.current;
    const linkEl = linkRefs.current[activeHref];
    if (!navEl || !linkEl) return;
    const navRect = navEl.getBoundingClientRect();
    const linkRect = linkEl.getBoundingClientRect();
    setIndicator({
      left: linkRect.left - navRect.left + navEl.scrollLeft,
      width: linkRect.width,
      ready: true,
    });
  }, [activeHref]);

  useLayoutEffect(() => {
    measure();
  }, [measure, isOwner]);

  useEffect(() => {
    window.addEventListener("resize", measure);
    const id = window.setTimeout(measure, 120);
    return () => {
      window.removeEventListener("resize", measure);
      window.clearTimeout(id);
    };
  }, [measure]);

  return (
    <nav ref={navRef} className="workspace-nav" aria-label="Workspace">
      <span
        className={`wx-nav-pill ${indicator.ready ? "is-visible" : ""}`}
        style={{
          transform: `translate3d(${indicator.left}px, 0, 0)`,
          width: `${indicator.width}px`,
        }}
        aria-hidden="true"
      />
      {visibleItems.map((item) => {
        const isActive = item.href === activeHref;
        return (
          <Link
            key={item.href}
            ref={(el) => {
              linkRefs.current[item.href] = el;
            }}
            href={item.href}
            className={isActive ? "is-active" : undefined}
            aria-current={isActive ? "page" : undefined}
          >
            <span className="wx-nav-icon">{item.icon}</span>
            <span>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
