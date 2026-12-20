const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { PNG } = require('pngjs');
const { addSantaHat, addSnowfall, ICON_SIZE, _internal } = require('../src/theme/imageCompose');
const pack = require('../src/theme/christmasPack');

function solid(width, height, [r, g, b, a]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([r, g, b, a], i);
  return PNG.sync.write(png);
}

function pixel(img, x, y) {
  const i = (y * img.width + x) * 4;
  return Array.from(img.data.slice(i, i + 4));
}

test('addSantaHat_shouldReturn512SquarePngWithHatTopLeftAndIconElsewhere', () => {
  const out = PNG.sync.read(addSantaHat(solid(128, 128, [40, 80, 200, 255]), fs.readFileSync(pack.assets.hat)));
  assert.equal(out.width, ICON_SIZE);
  assert.equal(out.height, ICON_SIZE);
  // Bottom-right is untouched icon color
  assert.deepEqual(pixel(out, 480, 480), [40, 80, 200, 255]);
  // Somewhere in the hat's area the color differs from the icon
  let changed = 0;
  for (let y = 0; y < ICON_SIZE / 2; y += 8) {
    for (let x = 0; x < ICON_SIZE / 2; x += 8) if (pixel(out, x, y)[0] !== 40) changed++;
  }
  assert.ok(changed > 50, `expected hat pixels, got ${changed}`);
});

test('addSnowfall_shouldKeepSizeAndOnlyLighten', () => {
  const src = solid(960, 540, [20, 30, 60, 255]);
  const out = PNG.sync.read(addSnowfall(src, 7));
  assert.equal(out.width, 960);
  assert.equal(out.height, 540);
  let lighter = 0;
  for (let i = 0; i < out.data.length; i += 4) {
    assert.ok(out.data[i] >= 20 && out.data[i + 3] === 255);
    if (out.data[i] > 20) lighter++;
  }
  assert.ok(lighter > 500, 'expected visible flakes');
});

test('addSnowfall_withSameSeed_shouldBeDeterministic', () => {
  const src = solid(200, 100, [0, 0, 0, 255]);
  assert.ok(addSnowfall(src, 3).equals(addSnowfall(src, 3)));
});

test('resize_whenEdgesTransparent_shouldNotDarkenColor', () => {
  const png = new PNG({ width: 2, height: 1 });
  png.data.set([255, 0, 0, 255, 0, 0, 0, 0]);
  const out = _internal.resize(png, 4, 1);
  for (let x = 0; x < 4; x++) {
    const [r, , , a] = pixel(out, x, 0);
    if (a > 0) assert.equal(r, 255);
  }
});

test('themeAssets_shouldExistAndFitDiscordLimits', () => {
  for (const { file } of pack.assets.emoji) {
    const stat = fs.statSync(file);
    assert.ok(stat.size < 256 * 1024, `${file} is over Discord's 256 KB emoji limit`);
  }
  assert.ok(fs.statSync(pack.assets.sound).size < 512 * 1024, 'sound is over the 512 KB soundboard limit');
  for (const f of [pack.assets.hat, pack.assets.defaultIcon, pack.assets.defaultBanner]) assert.ok(fs.existsSync(f));
});
