import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  readRetrievalSettings,
  writeRetrievalSettings,
  type RetrievalSettingsPatch,
} from "@/lib/context-retrieval/retrieval-settings";

export const dynamic = "force-dynamic";

// GET /api/context-retrieval/settings
// PUT /api/context-retrieval/settings  { mode?, auxiliary? }
//
// The switch for phases 3/4: `mode` decides whether retrieval runs at all
// (off/shadow/on) and `auxiliary` decides whether a second model may reorder the
// candidate list. Defaults are off/none; a non-loopback endpoint needs an
// explicit `allowRemote`.
export async function GET() {
  const settings = readRetrievalSettings();
  return NextResponse.json({
    ...settings,
    /** True when a non-loopback endpoint is configured without consent. */
    remoteBlocked: settings.auxiliary.provider === "remote" && !settings.auxiliary.allowRemote,
  });
}

const MODES = new Set(["off", "shadow", "on"]);
const PROVIDERS = new Set(["none", "local", "remote"]);

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  let body: RetrievalSettingsPatch;
  try {
    body = await req.json() as RetrievalSettingsPatch;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected an object" }, { status: 400 });
  }
  if (body.mode !== undefined && !MODES.has(body.mode as string)) {
    return NextResponse.json({ error: "mode must be off, shadow or on" }, { status: 400 });
  }
  if (body.auxiliary !== undefined && (body.auxiliary === null || typeof body.auxiliary !== "object")) {
    return NextResponse.json({ error: "auxiliary must be an object" }, { status: 400 });
  }
  const auxiliary = body.auxiliary ?? {};
  if (auxiliary.provider !== undefined && !PROVIDERS.has(auxiliary.provider as string)) {
    return NextResponse.json({ error: "auxiliary.provider must be none, local or remote" }, { status: 400 });
  }
  if (auxiliary.endpoint !== undefined && typeof auxiliary.endpoint !== "string") {
    return NextResponse.json({ error: "auxiliary.endpoint must be a string" }, { status: 400 });
  }
  if (auxiliary.model !== undefined && typeof auxiliary.model !== "string") {
    return NextResponse.json({ error: "auxiliary.model must be a string" }, { status: 400 });
  }
  if (auxiliary.timeoutMs !== undefined && typeof auxiliary.timeoutMs !== "number") {
    return NextResponse.json({ error: "auxiliary.timeoutMs must be a number" }, { status: 400 });
  }
  if (auxiliary.allowRemote !== undefined && typeof auxiliary.allowRemote !== "boolean") {
    return NextResponse.json({ error: "auxiliary.allowRemote must be a boolean" }, { status: 400 });
  }

  try {
    return NextResponse.json(writeRetrievalSettings(body));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
