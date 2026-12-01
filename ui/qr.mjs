// mods/Just-Enough-Setting/ui/qr.mjs
// 零依赖 QR 码生成器（字节模式，纠错级别 L，版本 1-10 自适应）。
// 算法按 ISO/IEC 18004 实现，参考 Kazuhiko Arase 的 qrcode.js（MIT）：
// 单块 RS 编码 + 8 种 mask 自动择优。配对 URL 用短格式（fmp://host:port/code），
// 一般落在版本 3-6，单块编码完全够用（L 级单块一直覆盖到版本 10 之前的多块分界）。
//
// 对外：renderQr(canvas, text, {dark, light, margin}) 把 text 画进 canvas。

// ---- GF(256)，本原多项式 0x11d ----
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

// ---- 版本表（纠错级别 L）：[总码字, EC 码字/块, 块数, (数据码字/块)] ----
// L 级在版本 1-9 都是单块或部分双块，这里给出每版本的总码字与数据码字，EC = total - data。
// 只要分块数为 1，就能用单块 RS；配对 URL 足够短，控制在单块版本内。
// v1..v10 的 (totalCodewords, dataCodewordsAtL, blocks)：
const TABLE = {
  1: [26, 19, 1], 2: [44, 34, 1], 3: [70, 55, 1], 4: [100, 80, 1],
  5: [134, 108, 1], 6: [172, 136, 2], 7: [196, 156, 2], 8: [242, 194, 2],
  9: [292, 232, 2], 10: [346, 274, 2],
};
const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

const chooseVersion = (byteLen) => {
  for (let v = 1; v <= 10; v += 1) {
    const [, data, blocks] = TABLE[v];
    if (blocks !== 1) continue; // 只用单块版本，避免交织复杂度
    const lenBits = v < 10 ? 8 : 16;
    const needBits = 4 + lenBits + byteLen * 8;
    if (needBits <= data * 8) return v;
  }
  throw new Error('QR 内容过长，请使用手动输入配对');
};

const genPoly = (degree) => {
  const poly = new Uint8Array(degree);
  poly[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      poly[j] = mul(poly[j], root);
      if (j + 1 < degree) poly[j] ^= poly[j + 1];
    }
    root = EXP[(LOG[root] + 1) % 255];
  }
  return poly;
};

const eccFor = (data, ecCount) => {
  const gen = genPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i += 1) res[i] ^= mul(gen[i], factor);
  }
  return res;
};

const bchFormat = (data) => {
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
};

const MASK_FN = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

const penalty = (modules, size) => {
  let score = 0;
  const N1 = 3, N2 = 3, N3 = 40, N4 = 10;
  // 规则1/2：同色连续
  for (let r = 0; r < size; r += 1) {
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === modules[r][c - 1]) run += 1;
      else { if (run >= 5) score += N1 + (run - 5); run = 1; }
    }
    if (run >= 5) score += N1 + (run - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === modules[r - 1][c]) run += 1;
      else { if (run >= 5) score += N1 + (run - 5); run = 1; }
    }
    if (run >= 5) score += N1 + (run - 5);
  }
  // 规则3：2x2 同色
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += N2;
    }
  }
  // 规则4： finder-like 1:1:3:1:1 图案
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      if (modules[r][c] && !modules[r][c + 1] && modules[r][c + 2] && modules[r][c + 3]
        && modules[r][c + 4] && !modules[r][c + 5] && modules[r][c + 6]
        && !modules[r][c + 7] && !modules[r][c + 8] && !modules[r][c + 9] && !modules[r][c + 10]) score += N3;
      if (modules[c][r] && !modules[c + 1][r] && modules[c + 2][r] && modules[c + 3][r]
        && modules[c + 4][r] && !modules[c + 5][r] && modules[c + 6][r]
        && !modules[c + 7][r] && !modules[c + 8][r] && !modules[c + 9][r] && !modules[c + 10][r]) score += N3;
    }
  }
  // 规则4b：黑白比例偏离 50%
  let dark = 0;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) if (modules[r][c]) dark += 1;
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * N4;
  return score;
};

/** 生成模块矩阵。 */
const encode = (text) => {
  const bytes = new TextEncoder().encode(text);
  const version = chooseVersion(bytes.length);
  const [total, dataCount] = TABLE[version];
  const ecCount = total - dataCount;

  // 位流：byte mode (0100) + 长度 + 数据 + terminator + 补齐
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacityBits = dataCount * 8;
  for (let i = 0; i < 4 && bits.length < capacityBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataBytes = new Uint8Array(dataCount);
  for (let i = 0; i < Math.min(bits.length, capacityBits); i += 1) {
    if (bits[i]) dataBytes[i >> 3] |= 1 << (7 - (i & 7));
  }
  let padToggle = 0;
  for (let i = bits.length >> 3; i < dataCount; i += 1) {
    dataBytes[i] = padToggle ? 0x11 : 0xec;
    padToggle ^= 1;
  }
  const ec = eccFor(dataBytes, ecCount);
  const codewords = new Uint8Array(total);
  codewords.set(dataBytes, 0);
  codewords.set(ec, dataCount);

  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setF = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) { modules[r][c] = v; reserved[r][c] = 1; }
  };

  // finder + 分隔符
  const finder = (er, ec) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = er + dr, c = ec + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const on = (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6))
          || (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6))
          || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
        setF(r, c, on ? 1 : 0);
      }
    }
  };
  finder(0, 0);
  finder(size - 7, 0);
  finder(0, size - 7);

  // 对齐图案
  const align = ALIGN[version] || [];
  for (const ar of align) {
    for (const ac of align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const on = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setF(ar + dr, ac + dc, on ? 1 : 0);
        }
      }
    }
  }

  // timing
  for (let i = 8; i < size - 8; i += 1) {
    if (!reserved[6][i]) setF(6, i, i % 2 === 0 ? 1 : 0);
    if (!reserved[i][6]) setF(i, 6, i % 2 === 0 ? 1 : 0);
  }

  // 格式信息占位（L 级 = 0b01 在 EC 位；这里 ecl bits = 01）
  const ECM = 1; // L 级在 QR 格式里的两位是 01
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    // 复制一份功能图案矩阵
    const m = modules.map((row) => Uint8Array.from(row));
    const rsv = reserved.map((row) => Uint8Array.from(row));
    const put2 = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { m[r][c] = v; rsv[r][c] = 1; } };
    const format = bchFormat((ECM << 3) | mask);
    // 格式信息（15 位）有两份，位序按「沿摆放路径从高位到低位」：
    //   第一份绕左上定位符：从 (8,0) 向右到 (8,8)，再沿第 8 列向上到 (0,8)，依次是 bit14…bit0；
    //   第二份在右上 / 左下：从 (8,size-1) 向左到 (8,size-8)，再沿第 8 列向下到 (size-1,8)，
    //   依次是 bit0…bit14（方向与第一份相反）。
    // 注意第二份的 8 位段在**第 8 行**、7 位段在**第 8 列**——写成转置或把位序写反，
    // 解码器会直接判定这不是二维码（手机扫不出来），但矩阵看上去仍然「像」二维码。
    const firstCopy = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    firstCopy.forEach(([r, c], index) => put2(r, c, (format >> (14 - index)) & 1));
    for (let i = 0; i < 8; i += 1) put2(8, size - 1 - i, (format >> i) & 1);
    for (let i = 0; i < 7; i += 1) put2(size - 7 + i, 8, (format >> (8 + i)) & 1);
    put2(size - 8, 8, 1); // 固定黑模块

    // 放数据位：右下角起，两列一组，之字形
    let bitIndex = 0;
    let upward = true;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col -= 1;
      for (let i = 0; i < size; i += 1) {
        const row = upward ? size - 1 - i : i;
        for (let k = 0; k < 2; k += 1) {
          const c = col - k;
          if (rsv[row][c]) continue;
          let bit = 0;
          if (bitIndex < total * 8) bit = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
          if (MASK_FN[mask](row, c)) bit ^= 1;
          m[row][c] = bit;
          bitIndex += 1;
        }
      }
      upward = !upward;
    }
    const score = penalty(m, size);
    if (score < bestScore) { bestScore = score; best = m; }
  }
  return { size, modules: best };
};

/** 把 text 画进 canvas。 */
export const renderQr = (canvas, text, { dark = '#0b1220', light = '#ffffff', margin = 3 } = {}) => {
  const qr = encode(String(text));
  const count = qr.size + margin * 2;
  const scale = Math.max(2, Math.floor((canvas.width || 240) / count));
  const size = count * scale;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = dark;
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (qr.modules[r][c]) ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
    }
  }
  return canvas;
};

export default renderQr;
