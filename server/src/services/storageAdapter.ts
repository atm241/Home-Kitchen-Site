// Pluggable image upload storage: local disk by default, or any S3-compatible
// object store (Cloudflare R2, Backblaze B2, MinIO, AWS S3) using zero external
// SDKs via Node's built-in crypto (AWS SigV4) and axios.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { UPLOADS_DIR, ensureUploadsDir } from '../config/uploads';

export interface StorageAdapter {
  save(buffer: Buffer, filename: string, contentType: string): Promise<string>;
  delete(imageUrl: string): Promise<void>;
}

export interface SigV4Params {
  method: 'PUT' | 'DELETE' | 'GET' | 'HEAD';
  url: string;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  body?: Buffer;
  contentType?: string;
  now?: Date;
}

export interface S3Config {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicUrl: string;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Build AWS Signature Version 4 headers for S3-compatible requests (PUT/DELETE/GET/HEAD).
 * Exported for deterministic unit testing.
 */
export function buildSigV4Headers(params: SigV4Params): Record<string, string> {
  const parsed = new URL(params.url);
  const service = params.service || 's3';
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = sha256Hex(params.body ?? Buffer.alloc(0));

  const canonicalHeaderMap: Record<string, string> = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (params.contentType) {
    canonicalHeaderMap['content-type'] = params.contentType;
  }

  const headerKeys = Object.keys(canonicalHeaderMap).sort();
  const canonicalHeaders = headerKeys
    .map((k) => `${k}:${canonicalHeaderMap[k].trim()}\n`)
    .join('');
  const signedHeaders = headerKeys.join(';');

  const canonicalUri =
    parsed.pathname
      .split('/')
      .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
      .join('/') || '/';

  const queryPairs: Array<[string, string]> = [];
  parsed.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const out: Record<string, string> = {
    Authorization: authorization,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
  };
  if (params.contentType) {
    out['Content-Type'] = params.contentType;
  }
  return out;
}

export function getS3Config(): S3Config | null {
  const bucket = (process.env.S3_BUCKET || '').trim();
  const endpoint = (process.env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const accessKeyId = (process.env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.S3_SECRET_ACCESS_KEY || '').trim();
  const publicUrl = (process.env.S3_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const region = (process.env.S3_REGION || '').trim() || 'auto';

  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey || !publicUrl) {
    return null;
  }
  return { bucket, endpoint, region, accessKeyId, secretAccessKey, publicUrl };
}

export class LocalStorageAdapter implements StorageAdapter {
  async save(buffer: Buffer, filename: string): Promise<string> {
    const safeName = path.basename(filename);
    ensureUploadsDir();
    await fs.promises.writeFile(path.join(UPLOADS_DIR, safeName), buffer);
    return `/uploads/${safeName}`;
  }

  async delete(imageUrl: string): Promise<void> {
    if (!imageUrl || !imageUrl.startsWith('/uploads/')) return;
    // basename() keeps a stored path from pointing outside the uploads folder.
    await fs.promises.unlink(path.join(UPLOADS_DIR, path.basename(imageUrl))).catch(() => {});
  }
}

export class S3StorageAdapter implements StorageAdapter {
  private readonly localFallback = new LocalStorageAdapter();

  constructor(private readonly config: S3Config) {}

  private objectUrl(filename: string): string {
    const safeName = path.basename(filename);
    return `${this.config.endpoint}/${encodeURIComponent(this.config.bucket)}/uploads/${encodeURIComponent(safeName)}`;
  }

  async save(buffer: Buffer, filename: string, contentType: string): Promise<string> {
    const safeName = path.basename(filename);
    const url = this.objectUrl(safeName);
    const headers = buildSigV4Headers({
      method: 'PUT',
      url,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      body: buffer,
      contentType,
    });

    await axios.put(url, buffer, {
      headers,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 30000,
    });

    return `${this.config.publicUrl}/uploads/${safeName}`;
  }

  async delete(imageUrl: string): Promise<void> {
    if (!imageUrl) return;
    if (imageUrl.startsWith('/uploads/')) {
      await this.localFallback.delete(imageUrl);
      return;
    }
    const prefix = `${this.config.publicUrl}/uploads/`;
    if (!imageUrl.startsWith(prefix)) return;

    const rest = imageUrl.slice(prefix.length).split(/[?#]/)[0];
    const safeName = path.basename(rest);
    if (!safeName || safeName === '.' || safeName === '..') return;

    const url = this.objectUrl(safeName);
    const headers = buildSigV4Headers({
      method: 'DELETE',
      url,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });

    await axios.delete(url, { headers, timeout: 15000 }).catch(() => {});
  }
}

function getStorageAdapter(): StorageAdapter {
  const s3 = getS3Config();
  return s3 ? new S3StorageAdapter(s3) : new LocalStorageAdapter();
}

/** True if `imageUrl` points to a file managed by local or configured S3/R2 storage. */
export function isManagedUploadUrl(imageUrl: string | null | undefined): boolean {
  if (!imageUrl) return false;
  if (imageUrl.startsWith('/uploads/')) return true;
  const s3 = getS3Config();
  return Boolean(s3 && imageUrl.startsWith(`${s3.publicUrl}/uploads/`));
}

export async function saveUploadedImage(
  buffer: Buffer,
  ext: string,
  contentType: string
): Promise<string> {
  const safeExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
  const filename = `recipe-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${safeExt}`;
  return getStorageAdapter().save(buffer, filename, contentType);
}

export async function deleteUploadedImage(imageUrl: string): Promise<void> {
  if (!imageUrl) return;
  await getStorageAdapter().delete(imageUrl);
}
