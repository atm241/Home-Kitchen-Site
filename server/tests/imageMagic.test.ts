// Upload and thumbnail validation: the bytes decide the type, not the label.
import { describe, expect, it } from 'vitest';
import { detectImageType } from '../src/utils/imageMagic';

const bytes = (...parts: Array<number[] | string>) =>
  Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

describe('detectImageType', () => {
  it.each([
    ['JPEG', bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF'), 'jpg', 'image/jpeg'],
    ['PNG', bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d], 'IHDR'), 'png', 'image/png'],
    ['GIF87a', bytes('GIF87a', [1, 0, 1, 0]), 'gif', 'image/gif'],
    ['GIF89a', bytes('GIF89a', [1, 0, 1, 0]), 'gif', 'image/gif'],
    ['WebP', bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 '), 'webp', 'image/webp'],
  ])('recognizes %s', (_name, buf, ext, mediaType) => {
    expect(detectImageType(buf)).toEqual({ ext, mediaType });
  });

  it.each([
    ['empty', bytes()],
    ['half a JPEG marker', bytes([0xff, 0xd8])],
    ['PNG cut short', bytes([0x89, 0x50, 0x4e, 0x47])],
    ['GIF without version', bytes('GIF8')],
    ['RIFF header only', bytes('RIFF', [0x24, 0, 0, 0])],
    ['RIFF that is not WebP (WAV)', bytes('RIFF', [0x24, 0, 0, 0], 'WAVEfmt ')],
  ])('rejects truncated or wrong data: %s', (_name, buf) => {
    expect(detectImageType(buf)).toBeNull();
  });

  // What an attacker would send labelled mediaType: 'image/jpeg'.
  it.each([
    ['SVG', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'],
    ['SVG with XML prolog', '<?xml version="1.0"?><svg></svg>'],
    ['HTML', '<!DOCTYPE html><html><script>alert(1)</script></html>'],
    ['plain text', 'just some text pretending to be a photo'],
    ['base64 text of a JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')],
  ])('rejects spoofed %s', (_name, content) => {
    expect(detectImageType(Buffer.from(content))).toBeNull();
  });
});
