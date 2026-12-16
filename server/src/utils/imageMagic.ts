// What an image file actually is, read from its first bytes. The declared
// MIME type and a server's Content-Type are just claims; an SVG or HTML page
// labelled image/jpeg would otherwise be saved and served from /uploads.

export interface ImageKind {
  ext: 'jpg' | 'png' | 'gif' | 'webp';
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
}

const startsWith = (buf: Uint8Array, sig: number[], offset = 0) =>
  buf.length >= offset + sig.length && sig.every((b, i) => buf[offset + i] === b);

const ascii = (s: string) => [...s].map(c => c.charCodeAt(0));

/** The image format the bytes really are, or null if not a supported image. */
export function detectImageType(buf: Uint8Array): ImageKind | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { ext: 'jpg', mediaType: 'image/jpeg' };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: 'png', mediaType: 'image/png' };
  if (startsWith(buf, ascii('GIF87a')) || startsWith(buf, ascii('GIF89a'))) return { ext: 'gif', mediaType: 'image/gif' };
  if (startsWith(buf, ascii('RIFF')) && startsWith(buf, ascii('WEBP'), 8)) return { ext: 'webp', mediaType: 'image/webp' };
  return null;
}
