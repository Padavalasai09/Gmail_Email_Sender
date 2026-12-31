import { NextRequest, NextResponse } from "next/server";
import { FreshJobExpMode, FreshJobSourceId, runFreshJobsScanCloud } from "@/lib/fresh-jobs-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const role = typeof body.role === "string" ? body.role.trim() : "";
  if (!role) {
    return NextResponse.json({ error: "Target role is required." }, { status: 400 });
  }
  const minExp = Math.max(0, Math.min(30, Number(body.min_experience ?? 0) || 0));
  const maxExp = Math.max(minExp, Math.min(30, Number(body.max_experience ?? 2) || minExp));
  const hours = Math.max(1, Math.min(720, Math.round(Number(body.hours ?? 24) || 24)));
  const expModeRaw = String(body.exp_mode ?? "include-unspecified");
  const expMode: FreshJobExpMode =
    expModeRaw === "strict" || expModeRaw === "overlap" || expModeRaw === "include-unspecified"
      ? expModeRaw
      : "include-unspecified";

  const result = await runFreshJobsScanCloud({
    role,
    min_experience: minExp,
    max_experience: maxExp,
    hours,
    location: typeof body.location === "string" ? body.location.trim() : "India",
    include_remote_global: body.include_remote_global !== false,
    strict_title_match: body.strict_title_match !== false,
    exp_mode: expMode,
    small_orgs_only: body.small_orgs_only !== false,
    sources: Array.isArray(body.sources) ? (body.sources.filter((x): x is FreshJobSourceId => typeof x === "string")) : [],
    skills: Array.isArray(body.skills) ? body.skills.filter((x): x is string => typeof x === "string") : [],
  });

  return NextResponse.json(result);
}
