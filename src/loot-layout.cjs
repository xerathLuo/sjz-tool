// Locate actual straight tile borders. Equipment slots, multiple containers
// and rotated multi-cell objects do not share a single grid pitch or origin.
function tileBoxes(image, strong = false) {
  const { width, height, data } = image;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = (data[i * 4] + 2 * data[i * 4 + 1] + data[i * 4 + 2]) >> 2;
  const step = Math.max(2, Math.min(5, Math.round(Math.min(width, height) / 450)));
  const min = Math.max(20, Math.min(48, Math.round(Math.min(width, height) / 42)));
  const minGray = strong ? 52 : 25, minRise = strong ? 17 : 10;
  function lines(horizontal) {
    const span = horizontal ? width : height, extent = horizontal ? height : width;
    const stride = horizontal ? 1 : width, cross = horizontal ? width : 1;
    const result = [];
    for (let k = step; k < extent - step; k++) {
      const mask = new Uint8Array(span);
      let last = -10, start = 0, coverage = 0;
      for (let i = 0; i <= span; i++) {
        const at = k * cross + i * stride;
        if (i < span) {
          const a = gray[at - step * cross], b = gray[at + step * cross], c = gray[at];
          if (c >= minGray && c < 115 && c - Math.min(a, b) >= minRise && c - Math.max(a, b) >= 2) {
            if (i - last > 4) start = i;
            last = i;
          }
        }
        if ((i === last + 4 || i === span) && last - start >= min - 7) {
          mask.fill(1, start, last + 1);
          coverage += last - start + 1;
        }
      }
      if (coverage < min - 6) continue;
      const prev = result.at(-1);
      if (prev && k - prev.first <= step + 1) {
        prev.end = k;
        if (coverage > prev.coverage) { prev.pos = k; prev.coverage = coverage; }
        for (let i = 0; i < span; i++) prev.mask[i] |= mask[i];
      } else result.push({ pos: k, first: k, end: k, coverage, mask });
    }
    // A user crop can coincide exactly with a tile boundary.
    for (const pos of [0, extent - 1]) {
      if (!result.some(l => Math.abs(l.pos - pos) <= step)) result.push({ pos, mask: new Uint8Array(span).fill(1) });
    }
    return result.sort((a, b) => a.pos - b.pos).map(({ pos, mask }) => {
      const prefix = new Uint32Array(span + 1);
      for (let i = 0; i < span; i++) prefix[i + 1] = prefix[i] + mask[i];
      return { pos, prefix };
    });
  }
  function covers(line, start, end) {
    return (line.prefix[end - 2] - line.prefix[start + 2]) >= (end - start - 4) * .79;
  }
  const xs = lines(false), ys = lines(true), boxes = [];
  for (let t = 0; t < ys.length; t++) {
    const top = ys[t].pos;
    for (let b = t + 1; b < ys.length; b++) {
      const bottom = ys[b].pos, h = bottom - top;
      if (h < min) continue;
      const walls = xs.filter(x => covers(x, top, bottom));
      for (let i = 1; i < walls.length; i++) {
        const x = walls[i - 1].pos, end = walls[i].pos, w = end - x;
        if (w < min || w > h * 7 || h > w * 7 || w * h > width * height * .8) continue;
        if (!covers(ys[t], x, end) || !covers(ys[b], x, end)) continue;
        if (ys.slice(t + 1, b).some(line => covers(line, x, end))) continue;
        boxes.push({ x, y: top, w, h });
        if (boxes.length > 180) throw Object.assign(new Error('画面格子较多，请框选一个背包或容器再识别。'), { code: 'GRID_TOO_LARGE' });
      }
    }
  }
  return boxes.sort((a, b) => a.y - b.y || a.x - b.x);
}

function containsBox(a, b, tolerance = 3) {
  return b.x >= a.x - tolerance && b.y >= a.y - tolerance
    && b.x + b.w <= a.x + a.w + tolerance && b.y + b.h <= a.y + a.h + tolerance;
}

function sameBox(a, b) {
  return !!a && containsBox(a, b) && containsBox(b, a);
}

function fitsFootprint(box, pitch, spec) {
  if (!spec || !pitch) return false;
  const fits = (px, cells) => Math.abs(px / pitch - cells) <= Math.max(.18, cells * .07);
  return (fits(box.w, spec.cols) && fits(box.h, spec.rows))
    || (fits(box.h, spec.cols) && fits(box.w, spec.rows));
}

// Global line grouping can snap two panels a few pixels apart to one y/x.
// Keep an existing visible border; otherwise use the local ridge under this tile.
function localTileBounds(image, box) {
  function edge(horizontal, pos) {
    const limit = horizontal ? image.height : image.width;
    if (pos < 3 || pos >= limit - 3) return pos;
    const stride = horizontal ? image.width : 1;
    const gray = p => (image.data[p * 4] + 2 * image.data[p * 4 + 1] + image.data[p * 4 + 2]) / 4;
    function strength(q) {
      let score = 0;
      for (let i = 2; i <= 22; i++) {
        const k = horizontal ? q * image.width + box.x + Math.floor(box.w * i / 24)
          : (box.y + Math.floor(box.h * i / 24)) * image.width + q;
        const c = gray(k);
        if (c >= 25 && c < 140) score += Math.max(0, Math.min(55, c - (gray(k - 2 * stride) + gray(k + 2 * stride)) / 2));
      }
      return score / 21;
    }
    if (strength(pos) >= 8) return pos;
    let best = pos, threshold = 8;
    for (let q = Math.max(2, pos - 4); q <= Math.min(limit - 3, pos + 4); q++) {
      const score = strength(q);
      if (score > threshold) { threshold = score; best = q; }
    }
    return best;
  }
  const x = edge(false, box.x), y = edge(true, box.y);
  return { x, y, w: edge(false, box.x + box.w) - x, h: edge(true, box.y + box.h) - y };
}

// The compact equipment panel puts melee beside the second gun. The wide
// panel puts it below the vest. Require the helmet/vest pair to tell them apart.
function equipmentPanel(boxes, slots, pitch) {
  if (slots.length !== 2) return null;
  const [first, second] = [...slots].sort((a, b) => a.y - b.y);
  const near = (a, b) => Math.abs(a - b) < pitch * .23;
  const follows = (start, end) => start >= end - 3 && start < end + pitch * .32;
  const helmet = boxes.find(b => near(b.x, second.x) && follows(b.y, second.y + second.h));
  if (!helmet) return null;
  const vest = boxes.find(b => follows(b.x, helmet.x + helmet.w) && near(b.y, helmet.y)
    && near(b.w, helmet.w) && near(b.h, helmet.h));
  if (!vest) return null;
  const right = vest.x + vest.w;
  const compact = !near(right, second.x + second.w);
  const melee = compact
    ? boxes.find(b => follows(b.x, second.x + second.w) && near(b.x + b.w, right) && near(b.y, second.y) && near(b.h, second.h))
    : boxes.find(b => near(b.x, vest.x) && near(b.w, vest.w) && near(b.h, vest.h) && follows(b.y, vest.y + vest.h));
  const firstRow = boxes.filter(b => b.x >= right - 2 && near(b.y, first.y)).sort((a, b) => a.x - b.x);
  const rig = firstRow.find(b => near(b.w, b.h) && b.w > 1.22 * pitch);
  // A two-by-two item inside a rig can be as large as the worn backpack.
  // Only a separate inventory column has a gutter before its body.
  const backpack = rig && firstRow.find(b => b.x > rig.x && near(b.w, rig.w) && near(b.h, rig.h)
    && !firstRow.some(c => c.x < b.x && c.x + c.w > b.x - pitch * .55));
  const safe = rig && boxes.find(b => near(b.x, rig.x) && near(b.w, rig.w) && near(b.h, rig.h)
    && b.y >= vest.y + vest.h && boxes.some(c => follows(c.x, b.x + b.w) && near(c.y, b.y)));
  const pockets = boxes.filter(b => b.x >= first.x - 3 && b.x + b.w <= right + 3
    && b.y >= vest.y + vest.h && near(b.w, pitch) && near(b.h, pitch));
  const pocket = pockets.find(b => pockets.some(c => c !== b && near(c.y, b.y)));
  return { first, right, compact, melee, rig, backpack, safe, pocket };
}

function sectionForBox(panel, box) {
  if (!panel || box.y < panel.first.y - 4 || box.x < panel.first.x - 4) return 'unassigned';
  if (box.x + box.w <= panel.right + 4) return panel.pocket && box.y >= panel.pocket.y - 4 ? 'pockets' : 'equipment';
  if (panel.backpack && box.x >= panel.backpack.x - 4) return 'backpack';
  if (panel.rig && box.x >= panel.rig.x - 4 && (panel.backpack ? box.x + box.w <= panel.backpack.x + 4 : containsBox(panel.rig, box))) {
    return panel.safe && box.y >= panel.safe.y - 4 ? 'safe' : 'rig';
  }
  return 'unassigned';
}

function inventoryLayout(image) {
  const raw = tileBoxes(image);
  if (!raw.length) return { boxes: [], slots: [], outlines: [], pitch: 0 };
  const sides = raw.map(b => Math.min(b.w, b.h)).sort((a, b) => a - b);
  const pitch = sides[Math.floor(sides.length * .4)];
  function isContainer(b) {
    if (Math.min(b.w, b.h) < pitch * 2.5 || Math.max(b.w, b.h) < pitch * 3.5) return false;
    const children = raw.filter(c => c !== b && containsBox(b, c) && Math.min(c.w, c.h) >= pitch * .65);
    if (children.length < 3) return false;
    if (b.w > pitch * 6 && b.h > pitch * 5) return true;
    // Separate inventory panels leave a gutter; cells inside a gun share a line.
    const gutter = gap => gap >= Math.max(3, pitch * .06) && gap <= pitch * .55;
    return children.some(a => children.some(c =>
      (gutter(c.x - a.x - a.w) && a.y < c.y + c.h && c.y < a.y + a.h)
      || (gutter(c.y - a.y - a.h) && a.x < c.x + c.w && c.x < a.x + a.w)));
  }
  const local = raw.filter(b => !isContainer(b));
  // Two stacked weapon slots establish the inventory origin even when the
  // mobile sidebar or the footer have borders as bright as a real item.
  const wide = local.filter(b => b.w > b.h * 2.5 && b.h > pitch * 1.35 && b.x < image.width * .35);
  const slots = wide.filter(b => wide.some(c => c !== b && Math.abs(c.x - b.x) < pitch * .15
    && Math.abs(c.w - b.w) < pitch * .2 && Math.abs(c.h - b.h) < pitch * .2
    && Math.abs(Math.abs(c.y - b.y) - b.h) < pitch * .4)
    && local.some(c => c.x >= b.x + b.w && Math.abs(c.y - b.y) < pitch * .3));
  const panel = equipmentPanel(local, slots, pitch);
  let boxes = local;
  if (slots.length) {
    const excluded = [panel?.melee, panel?.safe].filter(Boolean);
    const left = Math.min(...slots.map(b => b.x)), top = Math.min(...slots.map(b => b.y));
    const bottom = Math.max(...local.filter(b => b.x >= left).map(b => b.y + b.h));
    boxes = local.filter(b => {
      const sidebar = b.x + b.w <= left + 3 && b.y < top + pitch * 2;
      const footer = b.x < left && b.y > bottom + pitch * .5 && b.h < pitch * .85 && b.w > b.h * 1.45;
      return !sidebar && !footer && !excluded.some(slot => containsBox(slot, b));
    });
  }
  // Only promote a strong outline after its contents confirm a whole item.
  const outlines = tileBoxes(image, true).filter(b => boxes.some(c => containsBox(b, c))
    && !slots.some(c => containsBox(c, b) && containsBox(b, c)));
  return { boxes, slots, outlines, pitch, panel };
}

module.exports = { containsBox, fitsFootprint, inventoryLayout, localTileBounds, sameBox, sectionForBox, tileBoxes };
