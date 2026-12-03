import type { ImageContent } from "./types";

/**
 * An image block as pi-ai wrote it before the nested `source` shape: the
 * payload and its media type sat on the block itself. Sessions written by
 * older pi versions still carry those, so every reader handles both — one
 * helper instead of a cast at each call site.
 */
type FlatImageContent = { type: "image"; data?: string; mimeType?: string };

export type ImageBlock = ImageContent | FlatImageContent;

/**
 * The inline base64 payload and its media type of an image block, from
 * either shape. Undefined when the block carries no inline data (a URL
 * source, or a flat block nobody filled in).
 */
export function inlineImageFields(block: ImageBlock): { data: string; mimeType: string } | undefined {
  if ("source" in block) {
    const source = block.source;
    return source.type === "base64" && source.data !== undefined && source.media_type !== undefined
      ? { data: source.data, mimeType: source.media_type }
      : undefined;
  }
  return typeof block.data === "string" && typeof block.mimeType === "string"
    ? { data: block.data, mimeType: block.mimeType }
    : undefined;
}
