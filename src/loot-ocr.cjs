const { PNG } = require('pngjs');

// Isolate one line of small game UI text and enlarge with bilinear sampling.
// Padding lets the recognizer read even a two-character name at the tile edge.
function labelCrop(image, x, y, w, h, mode = false) {
  w = Math.max(1, Math.min(Math.round(w), image.width - x));
  h = Math.max(1, Math.min(Math.round(h), image.height - y));
  const luminance = (xx, yy) => {
    const p = (Math.min(image.height - 1, yy) * image.width + Math.min(image.width - 1, xx)) * 4;
    const r = image.data[p], g = image.data[p + 1], b = image.data[p + 2];
    const value = (r + 2 * g + b) / 4;
    if (mode === 'glyphs') {
      // The inventory labels have a cool grey fill even over coloured boxes.
      const neutral = Math.max(0, 1 - (Math.abs(r - g + 4) + Math.abs(g - b + 2)) / 32);
      return 48 + (value - 55) * neutral * 2.8 / 2.7;
    }
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (mode === 'contrast') return value - chroma * 1.12;
    return value - (mode === true ? Math.max(0, chroma - 13) * 1.8 : 0);
  };
  if (mode === true) {
    let last = -1;
    for (let i = 0; i < w; i++) {
      let ink = 0;
      for (let j = 1; j < h; j++) if (luminance(x + i, y + j) > 92) ink++;
      if (ink >= Math.max(1, h * .06)) last = i;
      if (last >= 0 && i - last > Math.max(5, h * .28)) { w = i; break; }
    }
  }
  const scale = typeof mode === 'string' ? Math.min(4, 760 / w) : Math.min(4, 45 / h, 760 / w);
  const width = Math.round(w * scale), height = Math.round(h * scale);
  const sheet = new PNG({ width: width + 20, height: height + 16 });
  sheet.data.fill(255);
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const xx = x + i / scale, yy = y + j / scale, ix = Math.floor(xx), iy = Math.floor(yy);
    const fx = xx - ix, fy = yy - iy;
    const l = (luminance(ix, iy) * (1 - fx) + luminance(ix + 1, iy) * fx) * (1 - fy)
      + (luminance(ix, iy + 1) * (1 - fx) + luminance(ix + 1, iy + 1) * fx) * fy;
    const ink = Math.max(0, Math.min(255, 255 - (l - 48) * 2.7));
    const dst = ((8 + j) * sheet.width + 10 + i) * 4;
    sheet.data[dst] = sheet.data[dst + 1] = sheet.data[dst + 2] = ink;
  }
  return PNG.sync.write(sheet);
}

module.exports = { labelCrop };
