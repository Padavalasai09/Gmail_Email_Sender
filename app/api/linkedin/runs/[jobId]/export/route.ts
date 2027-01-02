import { NextRequest, NextResponse } from "next/server";
import { getLinkedInScraperBaseUrl, getScraperAuthHeaders, isValidJobId } from "@/lib/linkedin-scraper";
import { requireOwner } from "@/lib/require-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { jobId: string } },
) {
  const owner = await requireOwner(request);
  if ("response" in owner) return owner.response;
  const { jobId } = context.params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }

  const format = request.nextUrl.searchParams.get("format") === "json" ? "json" : "csv";
  const onlyContact = request.nextUrl.searchParams.get("only_contact") === "false" ? "false" : "true";
  const baseUrl = getLinkedInScraperBaseUrl();

  try {
    const upstream = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(jobId)}/export?format=${format}&only_contact=${onlyContact}`,
      { cache: "no-store", headers: getScraperAuthHeaders() },
    );

    if (!upstream.ok) {
      return NextResponse.json(
        { error: `Export failed (${upstream.status}).` },
        { status: upstream.status },
      );
    }

    const contentType =
      upstream.headers.get("content-type") ||
      (format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8");
    const disposition =
      upstream.headers.get("content-disposition") ||
      `attachment; filename="linkedin_contacts.${format}"`;

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": disposition,
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Local LinkedIn scraper backend is not running." },
      { status: 503 },
    );
  }
}
