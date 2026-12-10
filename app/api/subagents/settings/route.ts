import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  readCodeReviewSettings,
  readSubagentSettings,
  MAX_CODE_REVIEW_MAX_ROUNDS,
  MAX_SUBAGENT_MAX_CONCURRENT,
  writeBuiltInSubagentsEnabled,
  writeCodeReviewSettings,
  writeSubagentMaxConcurrent,
} from "@/lib/subagent-settings";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const settings = readSubagentSettings();
    const codeReview = readCodeReviewSettings();
    return NextResponse.json({
      enabled: settings.builtInEnabled,
      maxConcurrent: settings.maxConcurrent,
      codeReview: { enabled: codeReview.enabled, model: codeReview.model ?? null, maxRounds: codeReview.maxRounds },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as {
      enabled?: unknown;
      maxConcurrent?: unknown;
      codeReview?: unknown;
    };
    if (body.enabled === undefined && body.maxConcurrent === undefined && body.codeReview === undefined) {
      return NextResponse.json({ error: "enabled, maxConcurrent or codeReview is required" }, { status: 400 });
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    if (body.maxConcurrent !== undefined && (
      typeof body.maxConcurrent !== "number"
      || !Number.isInteger(body.maxConcurrent)
      || body.maxConcurrent < 1
      || body.maxConcurrent > MAX_SUBAGENT_MAX_CONCURRENT
    )) {
      return NextResponse.json({ error: `maxConcurrent must be an integer between 1 and ${MAX_SUBAGENT_MAX_CONCURRENT}` }, { status: 400 });
    }
    let codeReview: { enabled?: boolean; model?: string | null; maxRounds?: number } | undefined;
    if (body.codeReview !== undefined) {
      if (typeof body.codeReview !== "object" || body.codeReview === null || Array.isArray(body.codeReview)) {
        return NextResponse.json({ error: "codeReview must be an object" }, { status: 400 });
      }
      const review = body.codeReview as Record<string, unknown>;
      if (review.enabled !== undefined && typeof review.enabled !== "boolean") {
        return NextResponse.json({ error: "codeReview.enabled must be a boolean" }, { status: 400 });
      }
      if (review.model !== undefined && typeof review.model !== "string" && review.model !== null) {
        return NextResponse.json({ error: "codeReview.model must be a string or null" }, { status: 400 });
      }
      if (review.maxRounds !== undefined && (
        typeof review.maxRounds !== "number"
        || !Number.isInteger(review.maxRounds)
        || review.maxRounds < 1
        || review.maxRounds > MAX_CODE_REVIEW_MAX_ROUNDS
      )) {
        return NextResponse.json({ error: `codeReview.maxRounds must be an integer between 1 and ${MAX_CODE_REVIEW_MAX_ROUNDS}` }, { status: 400 });
      }
      codeReview = {
        ...(review.enabled !== undefined ? { enabled: review.enabled } : {}),
        ...(review.model !== undefined ? { model: review.model } : {}),
        ...(review.maxRounds !== undefined ? { maxRounds: review.maxRounds } : {}),
      };
    }
    let settings = readSubagentSettings();
    if (body.enabled !== undefined) settings = writeBuiltInSubagentsEnabled(body.enabled);
    if (body.maxConcurrent !== undefined) settings = writeSubagentMaxConcurrent(body.maxConcurrent);
    const storedCodeReview = codeReview ? writeCodeReviewSettings(codeReview) : readCodeReviewSettings();
    return NextResponse.json({
      enabled: settings.builtInEnabled,
      maxConcurrent: settings.maxConcurrent,
      codeReview: { enabled: storedCodeReview.enabled, model: storedCodeReview.model ?? null, maxRounds: storedCodeReview.maxRounds },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
