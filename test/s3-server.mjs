// Minimal in-memory S3 / Cloudflare R2 server for tests (verifies AWS SigV4 signatures,
// supports ListObjectsV2 with delimiter/prefix, PUT, GET with Range, and DELETE).
import crypto from 'node:crypto';
import http from 'node:http';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const escXml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function startS3({ port = 0, bucket = 'test-bucket', accessKey = 'r2testkey', secretKey = 'r2testsecret123456' } = {}) {
  const objects = new Map(); // key (within bucket) -> { body: Buffer, type }

  function verifySigV4(req, url) {
    const auth = req.headers.authorization ?? '';
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/.exec(auth);
    if (!m || m[1] !== accessKey) return false;
    const [, , scope, signedHeadersStr, sig] = m;
    const [dateStamp, region, service] = scope.split('/');
    const signedNames = signedHeadersStr.split(';');
    const canonicalHeaders = signedNames.map((h) => `${h}:${String(req.headers[h] ?? '').trim()}\n`).join('');
    const canonicalQuery = [...url.searchParams.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const payloadHash = req.headers['x-amz-content-sha256'] ?? 'UNSIGNED-PAYLOAD';
    const canonicalRequest = `${req.method}\n${url.pathname}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeadersStr}\n${payloadHash}`;
    const amzDate = req.headers['x-amz-date'] ?? '';
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonicalRequest)}`;
    const kDate = hmac(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, 'aws4_request');
    const expected = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
    return expected === sig;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!verifySigV4(req, url)) {
      res.writeHead(403, { 'content-type': 'application/xml' });
      return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
    }
    const prefixPath = `/${bucket}`;
    if (url.pathname !== prefixPath && !url.pathname.startsWith(`${prefixPath}/`)) {
      res.writeHead(404);
      return res.end('<Error><Code>NoSuchBucket</Code></Error>');
    }
    const key = decodeURIComponent(url.pathname.slice(prefixPath.length).replace(/^\/+/, ''));
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const p = url.searchParams.get('prefix') ?? '';
      const delim = url.searchParams.get('delimiter') ?? '';
      const maxKeys = Number(url.searchParams.get('max-keys') ?? '1000');
      const contents = [];
      const commonPrefixes = new Set();
      for (const k of [...objects.keys()].sort()) {
        if (p && !k.startsWith(p)) continue;
        const rest = k.slice(p.length);
        if (delim) {
          const idx = rest.indexOf(delim);
          if (idx >= 0) {
            commonPrefixes.add(p + rest.slice(0, idx + delim.length));
            continue;
          }
        }
        contents.push(k);
        if (contents.length >= maxKeys) break;
      }
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escXml(bucket)}</Name><IsTruncated>false</IsTruncated>${contents
          .map((k) => `<Contents><Key>${escXml(k)}</Key></Contents>`)
          .join('')}${[...commonPrefixes].map((cp) => `<CommonPrefixes><Prefix>${escXml(cp)}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`
      );
    }

    switch (req.method) {
      case 'PUT':
        objects.set(key, { body, type: req.headers['content-type'] ?? 'application/octet-stream' });
        res.writeHead(200, { etag: `"${sha256(body)}"` });
        return res.end();
      case 'GET': {
        const obj = objects.get(key);
        if (!obj) return res.writeHead(404).end();
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
        if (m) {
          const start = m[1] ? Number(m[1]) : obj.body.length - Number(m[2]);
          const end = m[1] && m[2] ? Math.min(Number(m[2]), obj.body.length - 1) : obj.body.length - 1;
          res.writeHead(206, {
            'content-type': obj.type,
            'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${obj.body.length}`,
            'accept-ranges': 'bytes',
          });
          return res.end(obj.body.subarray(start, end + 1));
        }
        res.writeHead(200, { 'content-type': obj.type, 'content-length': obj.body.length, 'accept-ranges': 'bytes' });
        return res.end(obj.body);
      }
      case 'DELETE':
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      default:
        res.writeHead(405);
        return res.end();
    }
  });

  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}/${bucket}`,
        bucket,
        accessKey,
        secretKey,
        objects,
        close: () => server.close(),
      })
    )
  );
}
