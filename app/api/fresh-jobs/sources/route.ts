import { NextResponse } from "next/server";
import { listFreshJobSources } from "@/lib/fresh-jobs-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(listFreshJobSources());
}
