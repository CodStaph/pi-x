/**
 * Shared JSON response helper.
 *
 * The body is served uncompressed and Next's own compression (compress: true
 * in production) is the single encoding layer. Do not gzip here: Next 16.5.1
 * re-compresses a response that already carries Content-Encoding (16.3.8
 * skipped already-encoded responses), which double-gzips the body while the
 * header declares one layer — the client then decodes once and hands
 * JSON.parse the remaining gzip bytes, breaking the sidebar's session list
 * ("Could not load conversations"). With compress: false Next instead
 * strips the header, which leaves an undecodable body. Either way the
 * manual layer cannot coexist with Next's response pipeline.
 */
export function jsonResponse(
  data: unknown,
  init: ResponseInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}
