import { createHash } from 'crypto';

/**
 * Version tag of a text file's content, shared by the knowledge note API (`etag` /
 * `base_etag` body fields, #711) and the workspace file API (HTTP `ETag` / `If-Match`,
 * #718), so the same content carries the same tag in both. The workspace API sends it
 * as a quoted HTTP entity-tag; the note API sends it bare.
 */
export function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}
