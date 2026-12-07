/**
 * Value boundary for the SDK's frontmatter parser (REQ-03): the pi dialect
 * parser skills use, so modules that only parse frontmatter never import the
 * SDK for it. Distinct from ./frontmatter (the js-yaml markdown parser for
 * file display); types live in ./pi-types.
 */
export { parseFrontmatter } from "@earendil-works/pi-coding-agent";
