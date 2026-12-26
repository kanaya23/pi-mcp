import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TMPFILES_UPLOAD_API = "https://tmpfiles.org/api/v1/upload";
export const TMPFILES_DEFAULT_EXPIRE_SEC = 3600; // 60 minutes (lowest standard setting requested)
export const TMPFILES_MAX_BYTES = 100 * 1024 * 1024; // 100 MB tmpfiles.org limit

export interface EncryptedPayload {
  /** Binary envelope: [12-byte IV][ciphertext][16-byte GCM auth tag] */
  data: Buffer;
  keyHex: string;
}

export interface TmpfilesUploadResult {
  pageUrl: string;
  directUrl: string;
  filename: string;
  size: number;
  expireSec: number;
  encrypted: boolean;
  keyHex?: string;
}

/**
 * Encrypts raw bytes with AES-256-GCM using a fresh 32-byte key and 12-byte IV.
 * Envelope format: [12B IV][ciphertext][16B Auth Tag]
 * Matches Python `AESGCM(key).decrypt(d[:12], d[12:], None)` directly.
 */
export function encryptAes256Gcm(plaintext: Buffer, key?: Buffer): EncryptedPayload {
  const secret = key ?? crypto.randomBytes(32);
  if (secret.length !== 32) {
    throw new Error("AES-256-GCM key must be 32 bytes.");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secret, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    data: Buffer.concat([iv, ciphertext, tag]),
    keyHex: secret.toString("hex"),
  };
}

export function decryptAes256Gcm(envelope: Buffer, keyHex: string): Buffer {
  if (envelope.length < 28) {
    throw new Error("Encrypted payload too short.");
  }
  const key = Buffer.from(keyHex, "hex");
  if (key.length !== 32) {
    throw new Error("AES-256-GCM keyHex must decode to 32 bytes.");
  }
  const iv = envelope.subarray(0, 12);
  const tag = envelope.subarray(envelope.length - 16);
  const ciphertext = envelope.subarray(12, envelope.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function extractTmpfilesDirectUrl(html: string, fallbackPageUrl: string): string {
  const match = html.match(/href=["'](https:\/\/tmpfiles\.org\/dl\/[^"']+)["']/i);
  if (match) return match[1];
  return fallbackPageUrl.replace(/^https:\/\/tmpfiles\.org\//i, "https://tmpfiles.org/dl/");
}

export function buildMultipartBody(
  fileData: Buffer,
  filename: string,
  mimeType: string,
  expireSec: number,
  boundary: string,
): Buffer {
  const safeName = filename.replace(/["\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${mimeType || "application/octet-stream"}\r\n\r\n`,
    "utf-8",
  );
  const tail = Buffer.from(
    `\r\n--${boundary}\r\n` +
      `Content-Disposition: form-data; name="expire"\r\n\r\n` +
      `${expireSec}\r\n` +
      `--${boundary}--\r\n`,
    "utf-8",
  );
  return Buffer.concat([head, fileData, tail]);
}

export async function uploadBufferToTmpfiles(opts: {
  data: Buffer;
  filename: string;
  mimeType: string;
  expireSec?: number;
  encrypt?: boolean;
  fetchFn?: typeof fetch;
}): Promise<TmpfilesUploadResult> {
  const expireSec = opts.expireSec ?? TMPFILES_DEFAULT_EXPIRE_SEC;
  const doEncrypt = Boolean(opts.encrypt);
  let payload = opts.data;
  let uploadName = opts.filename;
  let uploadMime = opts.mimeType || "application/octet-stream";
  let keyHex: string | undefined;

  if (doEncrypt) {
    const enc = encryptAes256Gcm(opts.data);
    payload = enc.data;
    keyHex = enc.keyHex;
    uploadName = `${opts.filename}.enc`;
    uploadMime = "application/octet-stream";
  }

  if (payload.length > TMPFILES_MAX_BYTES) {
    throw new Error(`File exceeds tmpfiles.org 100 MB limit (${(payload.length / 1048576).toFixed(1)} MB).`);
  }

  const boundary = `----PiMcp${crypto.randomBytes(12).toString("hex")}`;
  const body = buildMultipartBody(payload, uploadName, uploadMime, expireSec, boundary);
  const fetchImpl = opts.fetchFn ?? fetch;

  const uploadRes = await fetchImpl(TMPFILES_UPLOAD_API, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "User-Agent": "Pi-MCP-Mediator/2.6.10",
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!uploadRes.ok) {
    throw new Error(`tmpfiles.org upload failed (HTTP ${uploadRes.status}).`);
  }
  const json = (await uploadRes.json()) as { status?: string; data?: { url?: string } };
  const pageUrl = json?.data?.url;
  if (!pageUrl || typeof pageUrl !== "string") {
    throw new Error("tmpfiles.org did not return a file URL.");
  }

  let directUrl = pageUrl.replace(/^https:\/\/tmpfiles\.org\//i, "https://tmpfiles.org/dl/");
  try {
    const pageRes = await fetchImpl(pageUrl, {
      headers: { "User-Agent": "Pi-MCP-Mediator/2.6.10" },
      signal: AbortSignal.timeout(15_000),
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      directUrl = extractTmpfilesDirectUrl(html, pageUrl);
    }
  } catch {
    // Keep naive fallback if HTML page fetch timed out
  }

  return {
    pageUrl,
    directUrl,
    filename: uploadName,
    size: payload.length,
    expireSec,
    encrypted: doEncrypt,
    keyHex,
  };
}

export async function uploadFileToTmpfiles(opts: {
  filePath: string;
  mimeType: string;
  expireSec?: number;
  encrypt?: boolean;
  fetchFn?: typeof fetch;
}): Promise<TmpfilesUploadResult> {
  const stat = fs.statSync(opts.filePath);
  const extra = opts.encrypt ? 28 : 0;
  if (stat.size + extra > TMPFILES_MAX_BYTES) {
    throw new Error(`File exceeds tmpfiles.org 100 MB limit (${(stat.size / 1048576).toFixed(1)} MB).`);
  }
  const data = fs.readFileSync(opts.filePath);
  const filename = path.basename(opts.filePath);
  return uploadBufferToTmpfiles({
    data,
    filename,
    mimeType: opts.mimeType,
    expireSec: opts.expireSec,
    encrypt: opts.encrypt,
    fetchFn: opts.fetchFn,
  });
}

export function formatTmpfilesNote(res: TmpfilesUploadResult, origExt: string): string {
  const mins = Math.max(1, Math.round(res.expireSec / 60));
  if (!res.encrypted || !res.keyHex) {
    return `Temporary download URL (tmpfiles.org, expires in ${mins}m): ${res.directUrl}`;
  }
  const outName = `decrypted.${origExt.replace(/^\./, "") || "bin"}`;
  return [
    `Encrypted download URL (tmpfiles.org, AES-256-GCM, expires in ${mins}m): ${res.directUrl}`,
    `AES-256-GCM Key (hex): ${res.keyHex}`,
    `Format: [12B IV][ciphertext][16B GCM tag]`,
    `Decrypt (Python): python3 -c "import urllib.request;from cryptography.hazmat.primitives.ciphers.aead import AESGCM;d=urllib.request.urlopen('${res.directUrl}').read();open('${outName}','wb').write(AESGCM(bytes.fromhex('${res.keyHex}')).decrypt(d[:12],d[12:],None))"`,
    `Decrypt (Node): node -e "const c=require('crypto'),fs=require('fs');fetch('${res.directUrl}').then(r=>r.arrayBuffer()).then(b=>{const d=Buffer.from(b),dc=c.createDecipheriv('aes-256-gcm',Buffer.from('${res.keyHex}','hex'),d.subarray(0,12));dc.setAuthTag(d.subarray(d.length-16));fs.writeFileSync('${outName}',Buffer.concat([dc.update(d.subarray(12,d.length-16)),dc.final()]))})"`,
  ].join("\n");
}
