// ============================================================
// IMAGE COMPOSE — santa hat over an icon, snowfall over a banner
//
// Discord's CDN always serves a PNG when asked for one, so a small pure-JS PNG codec
// (pngjs) is all we need: no native image library to build on Railway.
// ============================================================

const { PNG } = require('pngjs');

const ICON_SIZE = 512;

// Default hat placement on a square icon, as fractions of its side. Discord shows server
// icons and avatars as circles, so the hat sits inside the circle, not in a corner.
// A pack can pass its own placement to match its hat art.
const DEFAULT_HAT = { width: 0.56, x: 0.04, y: 0.01 };

function decode(buffer) {
  return PNG.sync.read(buffer);
}

function encode(image) {
  return PNG.sync.write(image, { colorType: 6 });
}

function blank(width, height) {
  const png = new PNG({ width, height });
  png.data.fill(0);
  return png;
}

// Bilinear resize of an RGBA image
function resize(src, width, height) {
  const out = blank(width, height);
  const xRatio = src.width / width;
  const yRatio = src.height / height;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(Math.max((y + 0.5) * yRatio - 0.5, 0), src.height - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(y0 + 1, src.height - 1);
    const fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(Math.max((x + 0.5) * xRatio - 0.5, 0), src.width - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(x0 + 1, src.width - 1);
      const fx = sx - x0;
      const o = (y * width + x) * 4;
      // Interpolate in premultiplied alpha so transparent edges don't turn dark
      let a = 0;
      const rgb = [0, 0, 0];
      for (const [px, py, w] of [[x0, y0, (1 - fx) * (1 - fy)], [x1, y0, fx * (1 - fy)], [x0, y1, (1 - fx) * fy], [x1, y1, fx * fy]]) {
        const i = (py * src.width + px) * 4;
        const pa = src.data[i + 3] / 255;
        a += pa * w;
        for (let c = 0; c < 3; c++) rgb[c] += src.data[i + c] * pa * w;
      }
      out.data[o + 3] = Math.round(a * 255);
      for (let c = 0; c < 3; c++) out.data[o + c] = a > 0 ? Math.round(rgb[c] / a) : 0;
    }
  }
  return out;
}

// Source-over blend of src onto dst at (left, top), in place
function drawOver(dst, src, left, top) {
  for (let y = 0; y < src.height; y++) {
    const dy = y + top;
    if (dy < 0 || dy >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const dx = x + left;
      if (dx < 0 || dx >= dst.width) continue;
      const s = (y * src.width + x) * 4;
      const sa = src.data[s + 3] / 255;
      if (sa === 0) continue;
      const d = (dy * dst.width + dx) * 4;
      const da = dst.data[d + 3] / 255;
      const oa = sa + da * (1 - sa);
      for (let c = 0; c < 3; c++) {
        dst.data[d + c] = Math.round((src.data[s + c] * sa + dst.data[d + c] * da * (1 - sa)) / oa);
      }
      dst.data[d + 3] = Math.round(oa * 255);
    }
  }
}

// Small deterministic PRNG, so the same banner always gets the same snowfall
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Soft-edged white dot, blended in place
function drawFlake(img, cx, cy, radius, opacity) {
  const r = Math.ceil(radius + 1);
  for (let y = Math.floor(cy - r); y <= cy + r; y++) {
    if (y < 0 || y >= img.height) continue;
    for (let x = Math.floor(cx - r); x <= cx + r; x++) {
      if (x < 0 || x >= img.width) continue;
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const cover = Math.min(Math.max(radius + 0.5 - dist, 0), 1);
      if (cover === 0) continue;
      const sa = cover * opacity;
      const i = (y * img.width + x) * 4;
      const da = img.data[i + 3] / 255;
      const oa = sa + da * (1 - sa);
      for (let c = 0; c < 3; c++) img.data[i + c] = Math.round((255 * sa + img.data[i + c] * da * (1 - sa)) / oa);
      img.data[i + 3] = Math.round(oa * 255);
    }
  }
}

/**
 * The icon (any PNG) as a 512×512 PNG wearing the santa hat.
 */
function addSantaHat(iconPng, hatPng, placement = DEFAULT_HAT) {
  const icon = resize(decode(iconPng), ICON_SIZE, ICON_SIZE);
  const hatSrc = decode(hatPng);
  const hatWidth = Math.round(ICON_SIZE * placement.width);
  const hat = resize(hatSrc, hatWidth, Math.round(hatSrc.height * hatWidth / hatSrc.width));
  drawOver(icon, hat, Math.round(ICON_SIZE * placement.x), Math.round(ICON_SIZE * placement.y));
  return encode(icon);
}

/**
 * The image (any PNG) with light snowfall over it. Same seed, same flakes.
 */
function addSnowfall(imagePng, seed = 1225) {
  const img = decode(imagePng);
  const scale = img.width / 960;
  const random = mulberry32(seed);
  const count = Math.round((img.width * img.height) / 1900);
  for (let i = 0; i < count; i++) {
    const radius = (1.5 + random() * 3.5) * scale;
    drawFlake(img, random() * img.width, random() * img.height, radius, 0.55 + random() * 0.35);
  }
  return encode(img);
}

// Smaller copy of a PNG, for previews
function shrink(png, size) {
  return encode(resize(decode(png), size, size));
}

module.exports = { shrink, addSantaHat, addSnowfall, ICON_SIZE, _internal: { decode, encode, resize, drawOver } };
