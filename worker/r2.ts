import { HttpError } from './http.js';
import { openPassword } from './secret.js';

export interface StorageBackend {
  put(key: string, body: BodyInit | null, contentType: string, length?: string | null): Promise<void>;
  get(key: string, range?: string | null): Promise<Response>;
  delete(key: string): Promise<void>;
  listFolders(key: string): Promise<string[]>;
  listObjects?(key: string): Promise<string[]>;
  check(): Promise<{ ok: boolean; message: string }>;
}

const cleanJoin = (prefix: string, key: string): string => {
  const parts = key.split('/').filter(Boolean);
  if (parts.some((s) => s === '.' || s === '..')) throw new HttpError(400, 'invalid storage key');
  const p = prefix.replace(/^\/+|\/+$/g, '');
  const k = key.replace(/^\/+/, '');
  return p ? (k ? `${p}/${k}` : `${p}/`) : k;
};

/** Parses HTTP `Range: bytes=start-end` into R2 range parameters. */
function parseRange(range: string | null | undefined): { parsed: R2Range; invalid?: false } | { invalid: true } | undefined {
  if (!range) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!m) return { invalid: true };
  const [, a, b] = m;
  if (a === '' && b !== '') {
    const suffix = Number(b);
    return Number.isFinite(suffix) && suffix > 0 ? { parsed: { suffix } } : { invalid: true };
  }
  if (a !== '' && b === '') {
    const offset = Number(a);
    return Number.isFinite(offset) && offset >= 0 ? { parsed: { offset } } : { invalid: true };
  }
  if (a !== '' && b !== '') {
    const start = Number(a);
    const end = Number(b);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return { parsed: { offset: start, length: end - start + 1 } };
    }
  }
  return { invalid: true };
}

/**
 * Native Cloudflare R2 Worker binding (`env.R2`). Costs zero external fetch subrequests and
 * uses the prefix (`rootPath`) inside the bound bucket.
 */
export class R2BindingBackend implements StorageBackend {
  constructor(private readonly bucket: R2Bucket, private readonly prefix: string) {}

  private fullKey(key: string): string {
    return cleanJoin(this.prefix, key);
  }

  async put(key: string, body: BodyInit | null, contentType: string): Promise<void> {
    await this.bucket.put(this.fullKey(key), body as ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null, {
      httpMetadata: { contentType },
    });
  }

  async get(key: string, range?: string | null): Promise<Response> {
    const rangeCheck = parseRange(range);
    if (rangeCheck?.invalid) return new Response(null, { status: 416 });
    const parsedRange = rangeCheck?.parsed;
    const obj = await this.bucket.get(this.fullKey(key), parsedRange ? { range: parsedRange } : undefined);
    if (!obj) return new Response(null, { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
    headers.set('etag', obj.httpEtag);
    headers.set('accept-ranges', 'bytes');
    if (obj.range && 'offset' in obj.range && 'length' in obj.range) {
      const offset = obj.range.offset ?? 0;
      const len = obj.range.length ?? 0;
      if (obj.size === 0 || offset >= obj.size || len <= 0) {
        await obj.body?.cancel?.().catch(() => undefined);
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${obj.size}` } });
      }
      headers.set('content-length', String(len));
      headers.set('content-range', `bytes ${offset}-${Math.min(obj.size - 1, offset + len - 1)}/${obj.size}`);
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('content-length', String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  }

  async delete(key: string): Promise<void> {
    const target = this.fullKey(key);
    if (key.endsWith('/') || target.endsWith('/')) {
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await this.bucket.list({ prefix: target, cursor, limit: 1000 });
        if (page.objects.length) await this.bucket.delete(page.objects.map((o) => o.key));
        if (!page.truncated || !page.cursor) break;
        cursor = page.cursor;
      }
      return;
    }
    await this.bucket.delete(target);
  }

  async listFolders(key: string): Promise<string[]> {
    const prefix = this.fullKey(key.endsWith('/') || key === '' ? key : `${key}/`).replace(/\/+$/, '');
    const withSlash = prefix ? `${prefix}/` : '';
    const listed = await this.bucket.list({ prefix: withSlash, delimiter: '/', limit: 200 });
    return listed.delimitedPrefixes
      .map((p) => p.slice(withSlash.length).replace(/\/+$/, ''))
      .filter(Boolean);
  }

  async listObjects(key: string): Promise<string[]> {
    const prefix = this.fullKey(key);
    const listed = await this.bucket.list({ prefix, limit: 500 });
    const p = this.prefix.replace(/^\/+|\/+$/g, '');
    return listed.objects.map((o) => (p && o.key.startsWith(`${p}/`) ? o.key.slice(p.length + 1) : o.key));
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    try {
      await this.bucket.list({ prefix: cleanJoin(this.prefix, ''), limit: 1 });
      return { ok: true, message: 'Connected (R2 Worker binding)' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
}

// ---------- AWS Signature V4 (pure Web Crypto) for Cloudflare R2 S3 API ----------

const enc = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(keyBytes: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const buf = keyBytes instanceof ArrayBuffer ? keyBytes : Uint8Array.from(keyBytes);
  const k = await crypto.subtle.importKey('raw', buf, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

async function sha256HexBytes(msg: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(msg)));
}

function encodeRfc3986(v: string): string {
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeRfc3986Path(path: string): string {
  return path.split('/').map(encodeRfc3986).join('/');
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * S3-compatible Cloudflare R2 backend (`https://<account>.r2.cloudflarestorage.com/<bucket>`), signed
 * with AWS Signature V4 over pure Web Crypto so zero external dependencies are needed.
 */
export class R2S3Backend implements StorageBackend {
  constructor(
    private readonly bucketUrl: string,
    private readonly prefix: string,
    private readonly accessKeyId: string,
    private readonly encryptedSecretKey: string,
    private readonly plainSecretKey = false
  ) {}

  private objectTarget(key: string): { origin: string; pathname: string } {
    const parsed = new URL(this.bucketUrl.replace(/\/+$/, ''));
    const full = cleanJoin(this.prefix, key);
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return {
      origin: parsed.origin,
      pathname: `${basePath}/${full ? encodeRfc3986Path(full) : ''}`.replace(/\/{2,}/g, '/'),
    };
  }

  private bucketRootTarget(): { origin: string; pathname: string } {
    const parsed = new URL(this.bucketUrl.replace(/\/+$/, ''));
    return {
      origin: parsed.origin,
      pathname: parsed.pathname.replace(/\/+$/, '') || '/',
    };
  }

  private async signedFetch(
    method: string,
    key: string | null,
    query: Record<string, string> = {},
    init: { body?: BodyInit | null; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const secretKey = this.plainSecretKey ? this.encryptedSecretKey : await openPassword(this.encryptedSecretKey);
    if (!this.accessKeyId || !secretKey) {
      throw new HttpError(400, 'R2 S3 storage requires an Access Key ID and Secret Access Key');
    }
    const { origin, pathname } = key === null ? this.bucketRootTarget() : this.objectTarget(key);
    const canonicalQuery = Object.entries(query)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeRfc3986(k)}=${v === '' ? '' : encodeRfc3986(v)}`)
      .join('&');
    const url = `${origin}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    const host = new URL(origin).host;
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const region = 'auto';
    const service = 's3';
    const payloadHash = init.body && typeof init.body === 'string' ? await sha256HexBytes(init.body) : 'UNSIGNED-PAYLOAD';

    const rawHeaders: Record<string, string> = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      if (v !== undefined && v !== '') rawHeaders[k.toLowerCase()] = v;
    }
    const signedNames = Object.keys(rawHeaders)
      .filter((k) => k === 'host' || k.startsWith('x-amz-') || k === 'content-type' || k === 'content-md5')
      .sort();
    const canonicalHeaders = signedNames.map((k) => `${k}:${rawHeaders[k]!.trim()}\n`).join('');
    const signedHeaders = signedNames.join(';');
    const canonicalRequest = `${method}\n${pathname || '/'}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256HexBytes(canonicalRequest)}`;
    const kDate = await hmac(enc.encode(`AWS4${secretKey}`), dateStamp);
    const kRegion = await hmac(kDate, region);
    const kService = await hmac(kRegion, service);
    const kSigning = await hmac(kService, 'aws4_request');
    const signature = hex(await hmac(kSigning, stringToSign));

    const reqHeaders = new Headers(init.headers ?? {});
    reqHeaders.set('x-amz-date', amzDate);
    reqHeaders.set('x-amz-content-sha256', payloadHash);
    reqHeaders.set('authorization', `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`);
    let res: Response;
    try {
      res = await fetch(url, { method, headers: reqHeaders, body: init.body, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new HttpError(502, 'R2 storage endpoint is unreachable');
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(502, 'R2 storage redirect rejected');
    }
    return res;
  }

  async put(key: string, body: BodyInit | null, contentType: string, length?: string | null): Promise<void> {
    const res = await this.signedFetch('PUT', key, {}, {
      body,
      headers: { 'content-type': contentType, ...(length ? { 'content-length': length } : {}) },
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new HttpError(502, `R2 upload failed (${res.status})`);
  }

  get(key: string, range?: string | null): Promise<Response> {
    return this.signedFetch('GET', key, {}, { headers: range ? { range } : {} });
  }

  private async listXml(prefix: string, delimiter?: string, token?: string): Promise<string> {
    const q: Record<string, string> = { 'list-type': '2', 'max-keys': '500' };
    if (prefix) q.prefix = prefix;
    if (delimiter) q.delimiter = delimiter;
    if (token) q['continuation-token'] = token;
    const res = await this.signedFetch('GET', null, q);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(502, `R2 list failed (${res.status})`);
    }
    return res.text();
  }

  async delete(key: string): Promise<void> {
    if (key.endsWith('/')) {
      const rootPrefix = cleanJoin(this.prefix, key);
      let token: string | undefined;
      for (let page = 0; page < 50; page++) {
        const xml = await this.listXml(rootPrefix, undefined, token);
        const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => decodeXml(m[1]!));
        if (keys.length) {
          const base = this.prefix.replace(/^\/+|\/+$/g, '');
          let batchSupported = true;
          for (let i = 0; i < keys.length && batchSupported; i += 1000) {
            const slice = keys.slice(i, i + 1000);
            const bodyXml = `<Delete><Quiet>true</Quiet>${slice.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('')}</Delete>`;
            const md5 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('MD5', enc.encode(bodyXml)))));
            const batchRes = await this.signedFetch('POST', null, { delete: '' }, {
              body: bodyXml,
              headers: { 'content-type': 'application/xml', 'content-md5': md5 },
            });
            await batchRes.body?.cancel().catch(() => undefined);
            if (batchRes.status === 405 || batchRes.status === 501) {
              batchSupported = false;
              break;
            }
            if (!batchRes.ok) throw new HttpError(502, `R2 delete failed (${batchRes.status})`);
          }
          if (!batchSupported) {
            for (const k of keys) {
              const rel = base && k.startsWith(`${base}/`) ? k.slice(base.length + 1) : k;
              const del = await this.signedFetch('DELETE', rel);
              await del.body?.cancel().catch(() => undefined);
              if (!del.ok && del.status !== 404) throw new HttpError(502, `R2 delete failed (${del.status})`);
            }
          }
        }
        const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
        if (!next || !/<IsTruncated>true<\/IsTruncated>/i.test(xml)) break;
        token = decodeXml(next);
      }
      return;
    }
    const res = await this.signedFetch('DELETE', key);
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok && res.status !== 404) throw new HttpError(502, `R2 delete failed (${res.status})`);
  }

  async listFolders(key: string): Promise<string[]> {
    const basePrefix = cleanJoin(this.prefix, key.endsWith('/') || key === '' ? key : `${key}/`);
    const xml = await this.listXml(basePrefix, '/');
    const out: string[] = [];
    for (const m of xml.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]+)<\/Prefix>\s*<\/CommonPrefixes>/g)) {
      const p = decodeXml(m[1]!);
      const name = (basePrefix && p.startsWith(basePrefix) ? p.slice(basePrefix.length) : p).replace(/\/+$/, '');
      if (name) out.push(name);
    }
    return [...new Set(out)];
  }

  async listObjects(key: string): Promise<string[]> {
    const basePrefix = cleanJoin(this.prefix, key);
    const base = this.prefix.replace(/^\/+|\/+$/g, '');
    const out: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const xml = await this.listXml(basePrefix, undefined, token);
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        const k = decodeXml(m[1]!);
        out.push(base && k.startsWith(`${base}/`) ? k.slice(base.length + 1) : k);
      }
      const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
      if (!next || !/<IsTruncated>true<\/IsTruncated>/i.test(xml)) break;
      token = decodeXml(next);
    }
    return out;
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    try {
      const prefix = cleanJoin(this.prefix, '');
      const res = await this.signedFetch('GET', null, { 'list-type': '2', 'max-keys': '1', ...(prefix ? { prefix } : {}) });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) return { ok: true, message: 'Connected (R2 S3 API)' };
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Invalid R2 access key or signature' };
      if (res.status === 404) return { ok: false, message: 'R2 bucket not found' };
      return { ok: false, message: `Unexpected answer from R2 (${res.status})` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}
