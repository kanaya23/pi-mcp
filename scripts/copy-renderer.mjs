import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const rendererSrc = path.join(root, "src", "renderer");
const rendererOut = path.join(root, "out", "renderer");
const assetsDir = path.join(root, "assets");

fs.mkdirSync(rendererOut, { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });

for (const file of ["index.html", "styles.css"]) {
  const srcPath = path.join(rendererSrc, file);
  const dstPath = path.join(rendererOut, file);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, dstPath);
  }
}

// Generate a crisp 256x256 PNG + Windows ICO icon with pure Node zlib (zero external deps).
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rCorner = size * 0.22;
  const margin = size * 0.06;
  const halfBox = size / 2 - margin;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < size; x += 1) {
      const idx = rowStart + 1 + x * 4;
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const qx = Math.max(dx - (halfBox - rCorner), 0);
      const qy = Math.max(dy - (halfBox - rCorner), 0);
      const dist = Math.hypot(qx, qy) - rCorner;

      if (dist > 1) {
        continue; // transparent
      }

      const edgeAlpha = dist > 0 ? Math.max(0, Math.min(255, Math.round((1 - dist) * 255))) : 255;

      // Tonal Google Blue background (#0B57D0 -> #0842A0 subtle vertical gradient)
      const t = y / size;
      let r = Math.round(11 + (8 - 11) * t);
      let g = Math.round(87 + (66 - 87) * t);
      let b = Math.round(208 + (160 - 208) * t);

      // Draw crisp white shield/node mark inside center
      const nx = (x - cx) / size;
      const ny = (y - cy) / size;

      // Shield outer silhouette: width +-0.23, top -0.25, bottom +0.27
      const shieldW = ny < 0.04 ? 0.23 : 0.23 * Math.max(0, 1 - (ny - 0.04) / 0.24);
      const inShieldOuter = ny >= -0.24 && ny <= 0.27 && Math.abs(nx) <= shieldW;
      const inShieldInner = ny >= -0.185 && ny <= 0.21 && Math.abs(nx) <= Math.max(0, shieldW - 0.052);

      // Center terminal node circle + horizontal connector bar
      const centerDot = Math.hypot(nx, ny - 0.01) <= 0.068;
      const leftDot = Math.hypot(nx + 0.11, ny - 0.01) <= 0.032;
      const rightDot = Math.hypot(nx - 0.11, ny - 0.01) <= 0.032;
      const bar = Math.abs(ny - 0.01) <= 0.016 && Math.abs(nx) <= 0.11;

      if ((inShieldOuter && !inShieldInner) || centerDot || leftDot || rightDot || bar) {
        r = 255;
        g = 255;
        b = 255;
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = edgeAlpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildIcoFromPngs(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const dirEntries = [];
  const payloads = [];

  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    payloads.push(png);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...payloads]);
}

const png512 = renderIconPng(512);
const png256 = renderIconPng(256);
const png64 = renderIconPng(64);
const png32 = renderIconPng(32);
const png16 = renderIconPng(16);

fs.writeFileSync(path.join(assetsDir, "icon.png"), png512);
fs.writeFileSync(
  path.join(assetsDir, "icon.ico"),
  buildIcoFromPngs([
    { size: 256, png: png256 },
    { size: 64, png: png64 },
    { size: 32, png: png32 },
    { size: 16, png: png16 },
  ]),
);
