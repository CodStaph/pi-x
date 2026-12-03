import { NextRequest, NextResponse } from "next/server";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { filterFileEntries } from "@/lib/file-fuzzy";
import { getProjectFileIndex, MAX_INDEX_FILES } from "@/lib/project-file-index";
import fs from "fs";

/** Hard cap on a query's match limit */
const MAX_MATCH_LIMIT = 200;
const DEFAULT_MATCH_LIMIT = 20;
const MAX_QUERY_LENGTH = 500;

// GET /api/file-index?cwd=/abs/path[&q=query]
// Without q: { files: string[] (relative to cwd, capped at MAX_INDEX_FILES),
// truncated: boolean } — the client-side index for local filtering.
// With q: { matches: { path, isDir }[] } — ranked against the FULL listing so
// repos larger than MAX_INDEX_FILES still find deep files (cap applied after
// matching, like the TUI passing the query to fd).
// Guarded by the same allow-list as /api/files.
//
// The listing itself lives in lib/project-file-index.ts, because the context
// retriever needs the same index without an HTTP round-trip to this route.
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd")?.trim() ?? "";
    if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const query = req.nextUrl.searchParams.get("q")?.slice(0, MAX_QUERY_LENGTH) ?? "";
    const parsedLimit = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "", 10);
    const matchLimit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), MAX_MATCH_LIMIT)
      : DEFAULT_MATCH_LIMIT;

    const allowedRoots = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const index = await getProjectFileIndex(cwd);

    if (query) {
      return NextResponse.json({ matches: filterFileEntries(index.entries(), query, matchLimit) });
    }

    return NextResponse.json({
      files: index.files.slice(0, MAX_INDEX_FILES),
      truncated: index.hardTruncated || index.files.length > MAX_INDEX_FILES,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
