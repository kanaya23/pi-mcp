import type { PairingPayload } from "./types";

const PAIRING_PREFIX = "pi-mcp://pair#v1.";

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64u: string): Uint8Array {
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodePairingPayload(payload: PairingPayload): string {
  const cleanUrl = String(payload.url || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error("Pairing payload URL must start with http:// or https://");
  }
  if (!payload.token || !payload.token.trim()) {
    throw new Error("Pairing payload requires a non-empty token.");
  }
  const normalized: PairingPayload = {
    v: 1,
    url: cleanUrl,
    token: payload.token.trim(),
    name: String(payload.name || "Remote Node").trim().slice(0, 80),
    os: String(payload.os || "unknown").trim().toLowerCase().slice(0, 24),
    transport: payload.transport,
    ...(payload.deviceId ? { deviceId: String(payload.deviceId).trim().slice(0, 64) } : {}),
    ...(typeof payload.expiresAt === "number" && payload.expiresAt > 0 ? { expiresAt: payload.expiresAt } : {}),
  };
  const encoded = new TextEncoder().encode(JSON.stringify(normalized));
  return `${PAIRING_PREFIX}${bytesToBase64Url(encoded)}`;
}

export function decodePairingPayload(raw: string): PairingPayload {
  const trimmed = String(raw || "").trim();
  const idx = trimmed.indexOf(PAIRING_PREFIX);
  let body = "";
  if (idx >= 0) {
    body = trimmed.slice(idx + PAIRING_PREFIX.length);
  } else if (trimmed.startsWith("#v1.")) {
    body = trimmed.slice(4);
  } else {
    throw new Error("Unrecognized pairing code format (expected pi-mcp://pair#v1.<payload>).");
  }
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new Error("Pairing code payload is empty or corrupted.");
  }
  let parsed: unknown;
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(body));
    parsed = JSON.parse(json);
  } catch {
    throw new Error("Could not decode pairing code payload.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid pairing code payload.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new Error(`Unsupported pairing code version: ${String(obj.v)}`);
  }
  const url = String(obj.url ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("Pairing payload contains an invalid URL.");
  }
  const token = String(obj.token ?? "").trim();
  if (!token || token.length < 8) {
    throw new Error("Pairing payload contains an invalid token.");
  }
  const transport = String(obj.transport ?? "lan");
  if (!["lan", "cloudflare", "ssh", "tailscale"].includes(transport)) {
    throw new Error(`Unsupported pairing transport: ${transport}`);
  }
  const expiresAt = typeof obj.expiresAt === "number" && obj.expiresAt > 0 ? obj.expiresAt : undefined;
  if (expiresAt !== undefined && Date.now() > expiresAt) {
    throw new Error("This pairing code has expired. Generate a fresh QR code on the laptop.");
  }
  return {
    v: 1,
    url,
    token,
    name: String(obj.name ?? "Remote Node").trim().slice(0, 80) || "Remote Node",
    os: String(obj.os ?? "unknown").trim().toLowerCase().slice(0, 24) || "unknown",
    transport: transport as PairingPayload["transport"],
    ...(typeof obj.deviceId === "string" && obj.deviceId.trim()
      ? { deviceId: obj.deviceId.trim().slice(0, 64) }
      : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

// --- Zero-dependency QR Code SVG encoder (Byte mode, ECC Level L, Versions 1..14) ---
// Standard ISO/IEC 18004 capacity & alignment tables for offline LAN pairing.

const QR_VERSION_CAPACITY_L: number[] = [
  0,
  17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458,
];

// [totalDataCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2]
const QR_EC_TABLE_L: Array<[number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0],
  [19, 7, 1, 19, 0, 0],
  [34, 10, 1, 34, 0, 0],
  [55, 15, 1, 55, 0, 0],
  [80, 20, 1, 80, 0, 0],
  [108, 26, 1, 108, 0, 0],
  [136, 18, 2, 68, 0, 0],
  [156, 20, 2, 78, 0, 0],
  [194, 24, 2, 97, 0, 0],
  [232, 30, 2, 116, 0, 0],
  [274, 18, 2, 68, 2, 69],
  [324, 20, 4, 81, 0, 0],
  [370, 24, 2, 92, 2, 93],
  [428, 26, 4, 107, 0, 0],
  [461, 30, 3, 115, 1, 116],
];

const QR_ALIGNMENT_POSITIONS: number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let g = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(g.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < g.length; j += 1) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], root);
    }
    g = next;
  }
  return g;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j += 1) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

function appendBits(bits: number[], value: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [totalData] = QR_EC_TABLE_L[version];
  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bits, bytes[i], 8);
  }
  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalData);
  const dataByteLen = bits.length / 8;
  for (let i = 0; i < dataByteLen; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i * 8 + k];
    codewords[i] = b;
  }
  let pad = 0;
  for (let i = dataByteLen; i < totalData; i += 1) {
    codewords[i] = pad % 2 === 0 ? 0xec : 0x11;
    pad += 1;
  }
  return codewords;
}

function interleaveBlocks(data: Uint8Array, version: number): Uint8Array {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = QR_EC_TABLE_L[version];
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const blk = data.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const blk = data.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }

  const maxDataLen = Math.max(g1Data, g2Data);
  const out: number[] = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const blk of eccBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  return new Uint8Array(out);
}

function formatInfoBits(mask: number): number {
  // ECC level L = 01
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function versionInfoBits(version: number): number {
  let rem = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

export function renderQrSvg(text: string, sizePx = 220): string {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v < QR_VERSION_CAPACITY_L.length; v += 1) {
    if (bytes.length <= QR_VERSION_CAPACITY_L[v]) {
      version = v;
      break;
    }
  }
  if (version === 0) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max ${QR_VERSION_CAPACITY_L[QR_VERSION_CAPACITY_L.length - 1]}).`);
  }

  const dim = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: dim }, () => Array<boolean>(dim).fill(false));
  const reserved: boolean[][] = Array.from({ length: dim }, () => Array<boolean>(dim).fill(false));

  const setFunc = (x: number, y: number, val: boolean) => {
    if (x < 0 || y < 0 || x >= dim || y >= dim) return;
    modules[y][x] = val;
    reserved[y][x] = true;
  };

  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        const dark = Math.max(ax, ay) === 3 || Math.max(ax, ay) <= 1;
        setFunc(cx + dx, cy + dy, dark);
      }
    }
  };

  drawFinder(3, 3);
  drawFinder(dim - 4, 3);
  drawFinder(3, dim - 4);

  // Timing patterns
  for (let i = 8; i < dim - 8; i += 1) {
    setFunc(i, 6, i % 2 === 0);
    setFunc(6, i, i % 2 === 0);
  }

  // Alignment patterns
  const aligns = QR_ALIGNMENT_POSITIONS[version];
  for (let i = 0; i < aligns.length; i += 1) {
    for (let j = 0; j < aligns.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === aligns.length - 1) ||
        (i === aligns.length - 1 && j === 0)
      ) {
        continue;
      }
      const cx = aligns[i];
      const cy = aligns[j];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist === 2 || dist === 0);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][dim - 1 - i] = true;
    reserved[dim - 1 - i][8] = true;
  }
  setFunc(8, dim - 8, true);

  if (version >= 7) {
    const vInfo = versionInfoBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vInfo >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(dim - 11 + b, a, bit);
      setFunc(a, dim - 11 + b, bit);
    }
  }

  const data = encodeDataCodewords(bytes, version);
  const full = interleaveBlocks(data, version);

  // Place data bits in zigzag
  let bitIdx = 0;
  let upward = true;
  for (let right = dim - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let i = 0; i < dim; i += 1) {
      const y = upward ? dim - 1 - i : i;
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        if (reserved[y][x]) continue;
        let dark = false;
        if (bitIdx < full.length * 8) {
          const byte = full[bitIdx >>> 3];
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1;
        }
        bitIdx += 1;
        // Mask 0: (x + y) % 2 === 0
        modules[y][x] = (x + y) % 2 === 0 ? !dark : dark;
      }
    }
    upward = !upward;
  }

  // Write format info for mask 0
  const fmt = formatInfoBits(0);
  for (let i = 0; i < 15; i += 1) {
    const bit = ((fmt >>> i) & 1) === 1;
    if (i < 6) modules[i][8] = bit;
    else if (i < 8) modules[i + 1][8] = bit;
    else modules[dim - 15 + i][8] = bit;

    if (i < 8) modules[8][dim - 1 - i] = bit;
    else if (i < 9) modules[8][15 - i] = bit;
    else modules[8][14 - i] = bit;
  }

  const quiet = 4;
  const viewSize = dim + quiet * 2;
  const paths: string[] = [];
  for (let y = 0; y < dim; y += 1) {
    for (let x = 0; x < dim; x += 1) {
      if (modules[y][x]) {
        paths.push(`M${x + quiet},${y + quiet}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><rect width="${viewSize}" height="${viewSize}" fill="#FFFFFF"/><path d="${paths.join("")}" fill="#111318"/></svg>`;
}
