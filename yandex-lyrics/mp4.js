// Разбор фрагментированного MP4 (fMP4), который плеер передаёт в MediaSource:
// инициализирующий сегмент (ftyp + moov) и медиасегменты (moof + mdat). У каждого медиасегмента
// внутри записано время начала (tfdt) и длительность (сумма длительностей отсчётов из trun),
// поэтому сегменты, собранные в любом порядке и с повторами, можно разложить по времени.
// Скрипт общий для content.js (подключается перед ним) и для проверок в Node.

function mp4Read32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function mp4Read64(b, o) {
  return mp4Read32(b, o) * 4294967296 + mp4Read32(b, o + 4);
}

function mp4Type(b, o) {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

// Боксы на одном уровне в диапазоне [start, end): { type, start, end, body } (body — начало
// содержимого после заголовка). Незавершённый бокс в конце не возвращается.
function mp4Boxes(b, start = 0, end = b.length) {
  const boxes = [];
  let o = start;
  while (o + 8 <= end) {
    let size = mp4Read32(b, o);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      size = mp4Read64(b, o + 8);
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end) break;
    boxes.push({ type: mp4Type(b, o + 4), start: o, end: o + size, body: o + header });
    o += size;
  }
  return boxes;
}

function mp4Child(b, box, type) {
  return mp4Boxes(b, box.body, box.end).find((x) => x.type === type) || null;
}

// Сборщик сегментов одного SourceBuffer. feed() принимает куски в том виде, в каком плеер
// передаёт их в appendBuffer; бокс, разрезанный между кусками, дождётся продолжения.
class Mp4Collector {
  constructor() {
    this.pending = new Uint8Array(0);
    this.init = null;        // ftyp + moov
    this.timescale = 0;
    this.trexDuration = 0;   // длительность отсчёта по умолчанию из moov
    this.moof = null;        // moof, ждущий своего mdat
    this.moofInfo = null;
    this.segments = new Map(); // время начала в отсчётах → { start, duration, bytes }
    this.warnings = [];
  }

  warn(text) {
    if (!this.warnings.includes(text) && this.warnings.length < 5) this.warnings.push(text);
  }

  feed(chunk) {
    let data = chunk;
    if (this.pending.length) {
      data = new Uint8Array(this.pending.length + chunk.length);
      data.set(this.pending);
      data.set(chunk, this.pending.length);
    }
    const boxes = mp4Boxes(data);
    const used = boxes.length ? boxes[boxes.length - 1].end : 0;
    for (const box of boxes) this.onBox(data, box);
    this.pending = data.slice(used);
  }

  onBox(b, box) {
    const bytes = b.slice(box.start, box.end);
    if (box.type === 'ftyp') {
      this.init = bytes;
    } else if (box.type === 'moov') {
      this.init = this.init ? concatBytes([this.init, bytes]) : bytes;
      this.readMoov(b, box);
    } else if (box.type === 'moof') {
      this.moof = bytes;
      this.moofInfo = this.readMoof(b, box);
    } else if (box.type === 'mdat' && this.moof) {
      const info = this.moofInfo;
      if (info && this.timescale && info.decodeTime !== null) {
        this.segments.set(info.decodeTime, {
          start: info.decodeTime / this.timescale,
          duration: info.duration / this.timescale,
          bytes: concatBytes([this.moof, bytes]),
        });
      }
      this.moof = null;
      this.moofInfo = null;
    }
  }

  readMoov(b, moov) {
    const trak = mp4Child(b, moov, 'trak');
    const mdia = trak && mp4Child(b, trak, 'mdia');
    const mdhd = mdia && mp4Child(b, mdia, 'mdhd');
    if (mdhd) {
      const version = b[mdhd.body];
      this.timescale = mp4Read32(b, mdhd.body + (version === 1 ? 20 : 12));
    }
    const mvex = mp4Child(b, moov, 'mvex');
    const trex = mvex && mp4Child(b, mvex, 'trex');
    if (trex) this.trexDuration = mp4Read32(b, trex.body + 12);
  }

  // Время начала и длительность сегмента (в отсчётах timescale)
  readMoof(b, moof) {
    let decodeTime = null;
    let duration = 0;
    for (const traf of mp4Boxes(b, moof.body, moof.end).filter((x) => x.type === 'traf')) {
      let defaultDuration = this.trexDuration;
      for (const box of mp4Boxes(b, traf.body, traf.end)) {
        const version = b[box.body];
        const flags = mp4Read32(b, box.body) & 0xffffff;
        if (box.type === 'tfhd') {
          let o = box.body + 8;
          if (flags & 0x01) {
            // Смещения данных от начала файла: сегменты, переставленные местами, сломаются
            this.warn('tfhd содержит base_data_offset');
            o += 8;
          }
          if (flags & 0x02) o += 4;
          if (flags & 0x08) defaultDuration = mp4Read32(b, o);
        } else if (box.type === 'tfdt') {
          decodeTime = version === 1 ? mp4Read64(b, box.body + 4) : mp4Read32(b, box.body + 4);
        } else if (box.type === 'trun') {
          const count = mp4Read32(b, box.body + 4);
          let o = box.body + 8;
          if (flags & 0x01) o += 4;
          if (flags & 0x04) o += 4;
          if (!(flags & 0x100)) {
            duration += count * defaultDuration;
            continue;
          }
          const step = 4 * [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length;
          for (let i = 0; i < count; i++, o += step) duration += mp4Read32(b, o);
        }
      }
    }
    if (decodeTime === null) this.warn('в moof нет tfdt');
    return { decodeTime, duration };
  }
}

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// Сегменты нескольких сборщиков без повторов, по порядку времени
function mp4MergeSegments(collectors) {
  const byTime = new Map();
  for (const c of collectors) {
    for (const seg of c.segments.values()) {
      const key = seg.start.toFixed(3);
      if (!byTime.has(key)) byTime.set(key, seg);
    }
  }
  return [...byTime.values()].sort((a, b) => a.start - b.start);
}

// До какой секунды трек собран без пропусков с самого начала, сколько всего секунд и пропусков
function mp4Coverage(segments, tolerance = 0.05) {
  let until = 0;
  let contiguous = true;
  let reach = 0;
  let total = 0;
  let gaps = 0;
  for (const seg of segments) {
    const end = seg.start + seg.duration;
    if (seg.start > reach + tolerance) {
      gaps++;
      contiguous = false;
    }
    if (end > reach) {
      total += end - Math.max(seg.start, reach);
      reach = end;
    }
    if (contiguous) until = reach;
  }
  return { until, total, gaps, count: segments.length };
}
