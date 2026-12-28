"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const NAV_ITEMS = [
  { href: "/", label: "Outreach" },
  { href: "/job-discovery", label: "Job Discovery Hub" },
  { href: "/jobs", label: "Job leads" },
  { href: "/linkedin-contacts", label: "LinkedIn Finder" },
  { href: "/resumes", label: "Resumes" },
  { href: "/insights", label: "Gmail insights" },
];

export default function WorkspaceNav() {
  const pathname = usePathname();

  return (
    <nav className="workspace-nav" aria-label="Workspace">
      {NAV_ITEMS.map((item) => {
        const isActive =
          item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={isActive ? "page" : undefined}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
