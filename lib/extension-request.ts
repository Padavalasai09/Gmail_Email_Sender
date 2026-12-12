import { NextRequest, NextResponse } from "next/server";

export function extensionCorsHeaders(request: NextRequest) {
  const origin = request.headers.get("origin") || "";
  const extensionId = process.env.CHROME_EXTENSION_ID?.trim();
  const allowed = origin.startsWith("chrome-extension://")
    && (!extensionId || origin === `chrome-extension://${extensionId}`);

  return {
    "Access-Control-Allow-Origin": allowed ? origin : "",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Content-Type, X-Extension-Request",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  };
}

export function isExtensionRequest(request: NextRequest) {
  if (request.headers.get("x-extension-request") !== "1") return false;
  const origin = request.headers.get("origin") || "";
  const extensionId = process.env.CHROME_EXTENSION_ID?.trim();
  if (!origin.startsWith("chrome-extension://")) return false;
  return !extensionId || origin === `chrome-extension://${extensionId}`;
}

export function withExtensionCors(response: NextResponse, request: NextRequest) {
  for (const [name, value] of Object.entries(extensionCorsHeaders(request))) {
    if (value) response.headers.set(name, value);
  }
  return response;
}
