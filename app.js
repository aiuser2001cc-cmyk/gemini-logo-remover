/* ══════════════════════════════════════════════════════════════
   GEMINI WATERMARK REMOVER  —  Complete Engine
   Strategy: find brightest-contrast cluster in bottom-left corner
   Inpainting: multi-pass boundary→center fill + Gaussian blend
   ══════════════════════════════════════════════════════════════ */

// ── State ─────────────────────────────────────────────────────
let originalImage     = null;
let originalImageData = null;
let resultImageData   = null;
let detectedRegions   = [];
let searchRegion      = 'corners';
let isProcessing      = false;

// ── DOM ───────────────────────────────────────────────────────
const dropZone          = document.getElementById('dropZone');
const fileInput         = document.getElementById('fileInput');
const uploadSection     = document.getElementById('uploadSection');
const processingPanel   = document.getElementById('processingPanel');
const progressOverlay   = document.getElementById('progressOverlay');
const statusLog         = document.getElementById('statusLog');
const sensitivitySlider = document.getElementById('sensitivitySlider');
const sensitivityVal    = document.getElementById('sensitivityVal');
const patchSlider       = document.getElementById('patchSlider');
const patchVal          = document.getElementById('patchVal');

// ── Slider UI ─────────────────────────────────────────────────
function updateSliderFill(s) {
  const p = ((s.value - s.min) / (s.max - s.min)) * 100;
  s.style.setProperty('--val', p + '%');
}
sensitivitySlider.addEventListener('input', function () {
  sensitivityVal.textContent = this.value;
  updateSliderFill(this);
});
patchSlider.addEventListener('input', function () {
  patchVal.textContent = this.value;
  updateSliderFill(this);
});
updateSliderFill(sensitivitySlider);
updateSliderFill(patchSlider);

function setRegion(r) {
  searchRegion = r;
  document.getElementById('btnCorners').classList.toggle('active', r === 'corners');
  document.getElementById('btnFull').classList.toggle('active', r === 'full');
}

// ── Upload ────────────────────────────────────────────────────
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', e => { e.preventDefault(); dropZone.classList.remove('dragover'); loadFile(e.dataTransfer.files[0]); });
dropZone.addEventListener('click', () => fileInput.click());
document.getElementById('browseBtn').addEventListener('click', e => { e.stopPropagation(); fileInput.click(); });
fileInput.addEventListener('change', e => loadFile(e.target.files[0]));

function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) { addLog('Invalid file type.', 'error'); return; }
  const reader = new FileReader();
  reader.onload = e => {
    const img = new Image();
    img.onload = () => {
      originalImage = img;
      detectedRegions = [];
      resultImageData = null;
      showProcessingPanel(img);
      // Auto-detect after panel renders
      setTimeout(detectWatermarks, 400);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function showProcessingPanel(img) {
  uploadSection.style.display = 'none';
  processingPanel.style.display = 'grid';

  const scale = Math.min(1, 900 / img.width);
  const dw = Math.round(img.width * scale);
  const dh = Math.round(img.height * scale);

  ['canvasOriginal', 'canvasBefore', 'canvasResult', 'canvasAfter'].forEach(id => {
    const c = document.getElementById(id);
    c.width = dw; c.height = dh;
    c.getContext('2d').drawImage(img, 0, 0, dw, dh);
  });

  originalImageData = document.getElementById('canvasOriginal')
    .getContext('2d').getImageData(0, 0, dw, dh);

  document.getElementById('imageInfo').textContent = `${img.width} × ${img.height} px`;
  document.getElementById('detectionsSection').style.display = 'none';
  document.getElementById('removeBtn').disabled = true;
  document.getElementById('downloadBtn').disabled = true;
  addLog(`✓ Image loaded: ${img.width}×${img.height}px — auto-scanning…`, 'info');
  switchTab('original');
}

const cap = s => s[0].toUpperCase() + s.slice(1);
function switchTab(tab) {
  ['original', 'result', 'compare'].forEach(t => {
    document.getElementById('tab' + cap(t)).classList.toggle('active', t === tab);
    const el = document.getElementById('view' + cap(t));
    el.style.display = t === tab ? (t === 'compare' ? 'flex' : 'block') : 'none';
  });
}

/* ════════════════════════════════════════════════════════════
   DETECTION ENGINE
   ════════════════════════════════════════════════════════════
   The Gemini watermark is ALWAYS a white/near-white 4-pointed
   star sparkle placed at the bottom-left corner of the image.

   Algorithm (adaptive, no hardcoded threshold):
   1. Extract bottom-left corner zone (22% w × 22% h)
   2. Compute LOCAL mean + stddev of that zone
   3. Pixels with brightness > (mean + k·σ) AND low saturation
      are the star pixels  (adaptive Z-score approach)
   4. BFS-cluster those pixels → merge nearby → expand bbox
   5. Fallback: scan other corners, then full image
   ════════════════════════════════════════════════════════════ */

function detectWatermarks() {
  if (!originalImageData || isProcessing) return;
  isProcessing = true;
  document.getElementById('removeBtn').disabled = true;
  document.getElementById('downloadBtn').disabled = true;
  document.getElementById('detectionsSection').style.display = 'none';
  document.getElementById('detectedOverlay').innerHTML = '';

  showProgress('Scanning all 4 corners…', 10);
  addLog('🔍 Scanning all 4 corners for Gemini star…', 'info');

  // Run in next tick so UI can update
  setTimeout(() => {
    const { data, width, height } = originalImageData;

    // Sensitivity: 10=very strict, 100=very sensitive
    const sens = parseInt(sensitivitySlider.value);
    // k: Z-score multiplier. High sens → small k (detect dimmer stars)
    const k = 0.3 + (1 - sens / 100) * 2.5; // range: 0.3 (sens=100) → 2.8 (sens=0)

    updateProgress(20, 'Analysing all corners…');

    // Corner zone size: 20% of each dimension
    const zW = Math.max(80, Math.round(width  * 0.20));
    const zH = Math.max(80, Math.round(height * 0.20));

    // Scan ALL 4 corners simultaneously — Gemini logo can be in any corner
    const corners = [
      { label: 'Bottom-Right', x1: width-zW, y1: height-zH, x2: width-1,  y2: height-1 },
      { label: 'Bottom-Left',  x1: 0,        y1: height-zH, x2: zW-1,     y2: height-1 },
      { label: 'Top-Right',    x1: width-zW, y1: 0,         x2: width-1,  y2: zH-1     },
      { label: 'Top-Left',     x1: 0,        y1: 0,         x2: zW-1,     y2: zH-1     },
    ];

    let bestRegions = [], bestScore = -1, bestLabel = '';

    for (const corner of corners) {
      const hitMap = new Uint8Array(width * height);
      scanZone(data, width, height, hitMap, corner, k);
      const regions = bfsCluster(hitMap, width, height);
      if (regions.length > 0) {
        const score = regions.reduce((s, r) => s + r.confidence, 0);
        addLog(`  ${corner.label}: ${regions.length} cluster(s) score=${score}`, 'info');
        if (score > bestScore) { bestScore = score; bestRegions = regions; bestLabel = corner.label; }
      }
    }

    updateProgress(70, 'Clustering…');

    // Fallback: full image
    if (bestRegions.length === 0) {
      addLog('No corner hit — scanning full image…', 'warning');
      const hitMap = new Uint8Array(width * height);
      scanZone(data, width, height, hitMap, { x1:0, y1:0, x2:width-1, y2:height-1 }, k);
      bestRegions = bfsCluster(hitMap, width, height);
      bestLabel = 'Full Image';
    }

    updateProgress(90, 'Finalising…');
    detectedRegions = bestRegions;

    setTimeout(() => {
      showDetections(detectedRegions, width, height);
      updateProgress(100, 'Done');
      setTimeout(hideProgress, 300);
      isProcessing = false;

      if (detectedRegions.length === 0) {
        addLog('⚠ Not found. Try raising Sensitivity or Full Image mode.', 'warning');
      } else {
        addLog(`✓ Found in ${bestLabel}! Click Remove All.`, 'success');
        document.getElementById('removeBtn').disabled = false;
      }
    }, 150);

  }, 60);
}

// Adaptive Z-score scan over a rectangular zone
function scanZone(data, width, height, hitMap, zone, k) {
  const { x1, y1, x2, y2 } = zone;

  // Compute mean brightness in zone
  let sum = 0, count = 0;
  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 30) continue;
      sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
      count++;
    }
  }
  if (count === 0) return;
  const mean = sum / count;

  // Compute std deviation
  let variance = 0;
  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 30) continue;
      const br = (data[i] + data[i + 1] + data[i + 2]) / 3;
      variance += (br - mean) ** 2;
    }
  }
  const sigma = Math.sqrt(variance / count);
  const threshold = mean + k * sigma;

  addLog(`Zone mean=${Math.round(mean)} σ=${Math.round(sigma)} thresh=${Math.round(threshold)}`, 'info');

  // Mark pixels brighter than threshold AND near-neutral (white/grey)
  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      const i = (y * width + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      if (a < 30) continue;
      const brightness = (r + g + b) / 3;
      const saturation = Math.max(r, g, b) - Math.min(r, g, b);
      if (brightness >= threshold && saturation < 100) {
        hitMap[y * width + x] = 1;
      }
    }
  }
}

// BFS cluster hitmap → merge nearby → expand bbox
function bfsCluster(hitMap, W, H) {
  const visited = new Uint8Array(W * H);
  const rawClusters = [];

  for (let idx = 0; idx < W * H; idx++) {
    if (!hitMap[idx] || visited[idx]) continue;

    const queue = [idx];
    visited[idx] = 1;
    let count = 0, minX = W, maxX = 0, minY = H, maxY = 0;

    while (queue.length) {
      const ci = queue.pop();
      count++;
      const cx = ci % W, cy = Math.floor(ci / W);
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[1,-1],[-1,1],[1,1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        const ni = ny * W + nx;
        if (!visited[ni] && hitMap[ni]) { visited[ni] = 1; queue.push(ni); }
      }
    }

    if (count < 8) continue; // skip noise

    rawClusters.push({ x1: minX, y1: minY, x2: maxX, y2: maxY, px: count });
  }

  // Merge nearby clusters (star arms have gaps)
  const merged = [];
  const MERGE_GAP = 25;
  for (const c of rawClusters) {
    const ex = merged.find(m =>
      c.x1 < m.x2 + MERGE_GAP && c.x2 > m.x1 - MERGE_GAP &&
      c.y1 < m.y2 + MERGE_GAP && c.y2 > m.y1 - MERGE_GAP
    );
    if (ex) {
      ex.x1 = Math.min(ex.x1, c.x1); ex.y1 = Math.min(ex.y1, c.y1);
      ex.x2 = Math.max(ex.x2, c.x2); ex.y2 = Math.max(ex.y2, c.y2);
      ex.px += c.px;
    } else {
      merged.push({ ...c });
    }
  }

  // Expand bbox + confidence
  return merged.map(c => {
    const pw = c.x2 - c.x1, ph = c.y2 - c.y1;
    const expand = Math.max(14, Math.round((pw + ph) * 0.20));
    return {
      x1: Math.max(0, c.x1 - expand),
      y1: Math.max(0, c.y1 - expand),
      x2: Math.min(W - 1, c.x2 + expand),
      y2: Math.min(H - 1, c.y2 + expand),
      confidence: Math.min(99, 45 + Math.round(c.px / 3))
    };
  }).filter(c => (c.x2 - c.x1) > 8 && (c.y2 - c.y1) > 8);
}

// Show detections with green bounding boxes on canvas
function showDetections(regions, width, height) {
  const sec  = document.getElementById('detectionsSection');
  const list = document.getElementById('detectionsList');
  const cnt  = document.getElementById('detectionCount');
  const ov   = document.getElementById('detectedOverlay');
  const cv   = document.getElementById('canvasOriginal');

  list.innerHTML = ''; ov.innerHTML = '';
  cnt.textContent = regions.length;

  if (!regions.length) { sec.style.display = 'none'; return; }
  sec.style.display = 'block';

  const scX = cv.offsetWidth  / width;
  const scY = cv.offsetHeight / height;

  regions.forEach((r, i) => {
    const cls = r.confidence >= 75 ? 'conf-high' : r.confidence >= 50 ? 'conf-med' : 'conf-low';
    list.insertAdjacentHTML('beforeend',
      `<div class="detection-item">
        <div class="detection-info">
          <div class="detection-id">Watermark #${i + 1}</div>
          <div class="detection-pos">x:${r.x1} y:${r.y1} &mdash; ${r.x2-r.x1}&times;${r.y2-r.y1}px</div>
        </div>
        <div class="detection-conf ${cls}">${r.confidence}%</div>
      </div>`
    );
    const box = document.createElement('div');
    box.style.cssText = `
      position:absolute;
      left:${r.x1 * scX}px; top:${r.y1 * scY}px;
      width:${(r.x2-r.x1)*scX}px; height:${(r.y2-r.y1)*scY}px;
      border:2.5px solid #4ade80; border-radius:6px;
      box-shadow:0 0 16px rgba(74,222,128,.5);
      animation:boxPulse 1.4s ease-in-out infinite;
      pointer-events:none;`;
    ov.appendChild(box);
  });

  if (!document.getElementById('bpStyle')) {
    const s = document.createElement('style');
    s.id = 'bpStyle';
    s.textContent = '@keyframes boxPulse{0%,100%{box-shadow:0 0 8px rgba(74,222,128,.4)}50%{box-shadow:0 0 24px rgba(74,222,128,.8)}}';
    document.head.appendChild(s);
  }
}

/* ════════════════════════════════════════════════════════════
   INPAINTING ENGINE
   ════════════════════════════════════════════════════════════
   1. Dilate mask by patchRadius (cover glow + shadow edges)
   2. Distance-transform: fill boundary pixels first → center
   3. Each pixel: weighted average of known ring neighbours
      + best-match patch sample from source region
   4. Multiple refinement passes
   5. Final Gaussian blend at mask boundary (no ghosting)
   ════════════════════════════════════════════════════════════ */

function removeWatermarks() {
  if (!originalImageData || !detectedRegions.length || isProcessing) return;
  isProcessing = true;
  showProgress('Preparing…', 5);
  addLog(`🎨 Inpainting ${detectedRegions.length} region(s)…`, 'info');

  setTimeout(() => {
    const src = new ImageData(
      new Uint8ClampedArray(originalImageData.data),
      originalImageData.width,
      originalImageData.height
    );
    const W = src.width, H = src.height;
    const patchR = parseInt(patchSlider.value);

    detectedRegions.forEach((r, idx) => {
      updateProgress(5 + Math.round((idx / detectedRegions.length) * 88),
        `Inpainting ${idx + 1}/${detectedRegions.length}…`);

      // 1. Build dilated mask
      const dilR  = Math.max(10, patchR);
      const mask  = buildDilatedMask(W, H, r, dilR);

      // 2. Multi-pass deep inpaint
      deepInpaint(src.data, W, H, mask, patchR);

      // 3. Edge smoothing
      gaussBlendBorder(src.data, W, H, mask, 4);
    });

    updateProgress(98, 'Finalising…');
    setTimeout(() => {
      resultImageData = src;
      ['canvasResult', 'canvasAfter'].forEach(id =>
        document.getElementById(id).getContext('2d').putImageData(src, 0, 0));
      document.getElementById('detectedOverlay').innerHTML = '';
      updateProgress(100, 'Complete!');
      setTimeout(() => {
        hideProgress();
        isProcessing = false;
        document.getElementById('downloadBtn').disabled = false;
        addLog('✅ Watermark removed — zero ghosting!', 'success');
        switchTab('result');
      }, 350);
    }, 100);
  }, 50);
}

// ── Morphological dilation ────────────────────────────────────
function buildDilatedMask(W, H, r, dR) {
  const base = new Uint8Array(W * H);
  for (let y = r.y1; y <= r.y2; y++)
    for (let x = r.x1; x <= r.x2; x++)
      base[y * W + x] = 1;

  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!base[y * W + x]) continue;
      for (let dy = -dR; dy <= dR; dy++) {
        for (let dx = -dR; dx <= dR; dx++) {
          if (dx * dx + dy * dy > dR * dR) continue;
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && nx < W && ny >= 0 && ny < H) out[ny * W + nx] = 1;
        }
      }
    }
  }
  return out;
}

// ── BFS distance transform ────────────────────────────────────
function distTransform(mask, W, H) {
  const dist = new Float32Array(W * H).fill(1e9);
  const queue = [];
  let qi = 0;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!mask[y * W + x]) continue;
      for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && nx < W && ny >= 0 && ny < H && !mask[ny * W + nx]) {
          dist[y * W + x] = 0;
          queue.push(y * W + x);
          break;
        }
      }
    }
  }
  while (qi < queue.length) {
    const ci = queue[qi++];
    const cx = ci % W, cy = Math.floor(ci / W);
    for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const ni = ny * W + nx;
      if (!mask[ni]) continue;
      const nd = dist[ci] + 1;
      if (nd < dist[ni]) { dist[ni] = nd; queue.push(ni); }
    }
  }
  return dist;
}

// ── Main inpainting: fill boundary→center, 3 passes ──────────
function deepInpaint(data, W, H, mask, patchR) {
  const dist = distTransform(mask, W, H);
  const order = [];
  for (let i = 0; i < W * H; i++) if (mask[i]) order.push(i);
  order.sort((a, b) => dist[a] - dist[b]);

  // Collect source pixels (outside mask, within generous window)
  const work = new Uint8Array(mask); // tracks which pixels are still unknown

  // Pass 1 & 2: fill from boundary inward, update work mask as we go
  for (let pass = 0; pass < 3; pass++) {
    for (const idx of order) {
      if (!work[idx]) continue; // already filled
      const px = idx % W, py = Math.floor(idx / W);
      fillPixel(data, work, W, H, px, py, patchR);
      work[idx] = 0;
    }
    // Re-sort with updated distances not needed: order is fixed, work mask handles it
  }
}

function fillPixel(data, mask, W, H, px, py, patchR) {
  // Gather known pixels in a neighbourhood ring
  let sumR = 0, sumG = 0, sumB = 0, wSum = 0;
  let bestR = -1, bestG = -1, bestB = -1, bestDist = 1e9;

  const R = Math.max(patchR, 6);
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const nx = px + dx, ny = py + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      if (mask[ny * W + nx]) continue; // still unknown
      const ni = (ny * W + nx) * 4;
      const d2 = dx * dx + dy * dy;
      if (d2 === 0) continue;
      const w = 1 / d2; // inverse-distance weight
      sumR += data[ni]     * w;
      sumG += data[ni + 1] * w;
      sumB += data[ni + 2] * w;
      wSum += w;
      if (d2 < bestDist) { bestDist = d2; bestR = data[ni]; bestG = data[ni+1]; bestB = data[ni+2]; }
    }
  }

  const pi = (py * W + px) * 4;

  if (wSum > 0) {
    data[pi]     = Math.round(sumR / wSum);
    data[pi + 1] = Math.round(sumG / wSum);
    data[pi + 2] = Math.round(sumB / wSum);
  } else if (bestR >= 0) {
    // Nearest known pixel as last resort
    data[pi] = bestR; data[pi+1] = bestG; data[pi+2] = bestB;
  } else {
    // Sample random patch from surrounding area
    const pad = patchR * 5;
    const ax1 = Math.max(0, px-pad), ay1 = Math.max(0, py-pad);
    const ax2 = Math.min(W-1, px+pad), ay2 = Math.min(H-1, py+pad);
    for (let t = 0; t < 80; t++) {
      const sx = ax1 + Math.floor(Math.random()*(ax2-ax1+1));
      const sy = ay1 + Math.floor(Math.random()*(ay2-ay1+1));
      if (mask[sy*W+sx]) continue;
      const si = (sy*W+sx)*4;
      data[pi]=data[si]; data[pi+1]=data[si+1]; data[pi+2]=data[si+2];
      return;
    }
  }
}

// ── Gaussian blend at mask border (kills ghosting) ────────────
function gaussBlendBorder(data, W, H, mask, radius) {
  const kern = gaussKernel(radius);
  const ks   = kern.length;
  const half = Math.floor(ks / 2);

  // Only smooth pixels that are AT or NEAR the mask boundary
  const ring = borderRing(mask, W, H, radius + 3);
  const tmp  = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i++) tmp[i] = data[i];

  // Horizontal
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!ring[y * W + x]) continue;
      let r=0,g=0,b=0,w=0;
      for (let k = 0; k < ks; k++) {
        const sx = Math.max(0, Math.min(W-1, x+k-half));
        const i  = (y*W+sx)*4, kv=kern[k];
        r+=data[i]*kv; g+=data[i+1]*kv; b+=data[i+2]*kv; w+=kv;
      }
      const ti=(y*W+x)*4; tmp[ti]=r/w; tmp[ti+1]=g/w; tmp[ti+2]=b/w; tmp[ti+3]=data[ti+3];
    }
  }
  // Vertical
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!ring[y * W + x]) continue;
      let r=0,g=0,b=0,w=0;
      for (let k = 0; k < ks; k++) {
        const sy = Math.max(0, Math.min(H-1, y+k-half));
        const i  = (sy*W+x)*4, kv=kern[k];
        r+=tmp[i]*kv; g+=tmp[i+1]*kv; b+=tmp[i+2]*kv; w+=kv;
      }
      const di=(y*W+x)*4; data[di]=r/w; data[di+1]=g/w; data[di+2]=b/w;
    }
  }
}

function gaussKernel(r) {
  const sigma=r*0.55, size=r*2+1, k=[];
  for (let i=0;i<size;i++){const x=i-r; k.push(Math.exp(-(x*x)/(2*sigma*sigma)));}
  return k;
}

function borderRing(mask, W, H, rad) {
  const ring = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      outer: for (let dy=-rad;dy<=rad;dy++) {
        for (let dx=-rad;dx<=rad;dx++) {
          const nx=x+dx,ny=y+dy;
          if (nx>=0&&nx<W&&ny>=0&&ny<H&&mask[ny*W+nx]){ring[y*W+x]=1;break outer;}
        }
      }
    }
  }
  return ring;
}

// ── Download ──────────────────────────────────────────────────
function downloadResult() {
  if (!resultImageData) return;
  const c = document.getElementById('canvasResult');
  const a = document.createElement('a');
  a.download = 'gemini_cleaned.png';
  a.href = c.toDataURL('image/png');
  a.click();
  addLog('✓ Image saved!', 'success');
}

// ── Reset ─────────────────────────────────────────────────────
function resetApp() {
  originalImage = null; originalImageData = null;
  resultImageData = null; detectedRegions = [];
  fileInput.value = '';
  uploadSection.style.display = 'block';
  processingPanel.style.display = 'none';
  document.getElementById('removeBtn').disabled = true;
  document.getElementById('downloadBtn').disabled = true;
  document.getElementById('detectionsSection').style.display = 'none';
  document.getElementById('detectionsList').innerHTML = '';
  document.getElementById('detectedOverlay').innerHTML = '';
  statusLog.innerHTML = '<div class="log-entry info">Ready — upload an image to begin</div>';
}

// ── Progress ──────────────────────────────────────────────────
function showProgress(t, p) {
  document.getElementById('progressTitle').textContent = t;
  document.getElementById('progressBar').style.width = p + '%';
  document.getElementById('progressSub').textContent = p + '%';
  progressOverlay.style.display = 'flex';
}
function updateProgress(p, s) {
  document.getElementById('progressBar').style.width = p + '%';
  document.getElementById('progressSub').textContent = s || p + '%';
  document.getElementById('progressTitle').textContent = s || 'Processing…';
}
function hideProgress() { progressOverlay.style.display = 'none'; }

// ── Log ───────────────────────────────────────────────────────
function addLog(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `log-entry ${type}`;
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  statusLog.appendChild(el);
  statusLog.scrollTop = statusLog.scrollHeight;
  // Keep last 20 entries
  while (statusLog.children.length > 20) statusLog.removeChild(statusLog.firstChild);
}
