// Сопоставление слов, распознанных Whisper (со временем), с известным текстом песни.
// Слова текста и распознанные слова выравниваются по порядку (взвешенная наибольшая общая
// подпоследовательность с нечётким сравнением слов), и каждая строка получает время своего
// первого опознанного слова. Модуль без зависимостей — работает и в расширении, и в Node.

// Слово к виду для сравнения: без регистра, «ё», знаков и апострофов
function alignNormalize(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function alignWords(text) {
  return String(text || '').split(/\s+/).map(alignNormalize).filter(Boolean);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Похожесть слов от 0 до 1; короткие слова должны совпасть точно
const ALIGN_MIN_SIMILARITY = 0.6;

function wordSimilarity(a, b) {
  if (a === b) return 1;
  if (a.length <= 2 || b.length <= 2) return 0;
  const s = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return s >= ALIGN_MIN_SIMILARITY ? s : 0;
}

// Средняя длительность слова в песне — чтобы оценить начало строки, если первое слово
// строки не опознано, а опознано, например, третье
const ALIGN_WORD_SECONDS = 0.35;

// lines: [{ text }] — строки текста; recognized: [{ text, start, end }] — слова от Whisper.
// Возвращает { times: [время начала строки или null], ends: [конец последнего опознанного
// слова строки или null], matchedWords, lyricWords, perLine: [{ total, matched }] —
// слов в строке и сколько из них опознано }.
function alignLyrics(lines, recognized) {
  const lyric = [];
  lines.forEach((line, lineIndex) => {
    alignWords(line.text).forEach((word, pos) => lyric.push({ word, lineIndex, pos }));
  });
  const heard = [];
  for (const r of recognized) {
    for (const word of alignWords(r.text)) heard.push({ word, start: r.start, end: r.end });
  }

  // score[i][j] — лучший суммарный балл для первых i слов текста и j распознанных
  const n = lyric.length;
  const m = heard.length;
  const score = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sim = wordSimilarity(lyric[i - 1].word, heard[j - 1].word);
      score[i][j] = Math.max(score[i - 1][j], score[i][j - 1], sim ? score[i - 1][j - 1] + sim : 0);
    }
  }

  // Обратный проход: пары (слово текста, распознанное слово)
  const matchOf = new Array(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const sim = wordSimilarity(lyric[i - 1].word, heard[j - 1].word);
    if (sim && Math.abs(score[i][j] - (score[i - 1][j - 1] + sim)) < 1e-4) {
      matchOf[i - 1] = j - 1;
      i--;
      j--;
    } else if (score[i - 1][j] >= score[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }

  // Время строки — по первому опознанному слову, с поправкой на неопознанные слова перед ним.
  // Строку, где опознано меньше трети слов (и меньше двух), не размечаем: это скорее случайность.
  // Конец строки — конец её последнего опознанного слова.
  const times = lines.map(() => null);
  const ends = lines.map(() => null);
  const perLine = lines.map(() => ({ total: 0, matched: 0, first: null, lastEnd: null }));
  lyric.forEach((w, k) => {
    const info = perLine[w.lineIndex];
    info.total++;
    if (matchOf[k] === -1) return;
    info.matched++;
    const heardWord = heard[matchOf[k]];
    if (!info.first) info.first = { pos: w.pos, start: heardWord.start };
    if (typeof heardWord.end === 'number') info.lastEnd = heardWord.end;
  });
  perLine.forEach((info, idx) => {
    if (!info.first) return;
    if (info.matched < 2 && info.matched / info.total < 1 / 3) return;
    times[idx] = Math.max(0, info.first.start - info.first.pos * ALIGN_WORD_SECONDS);
    if (info.lastEnd !== null) ends[idx] = info.lastEnd;
  });
  // Порядок строк должен сохраняться: время, которое меньше времени предыдущей строки, — ошибка
  let last = -Infinity;
  times.forEach((t, idx) => {
    if (t === null) return;
    if (t < last) times[idx] = null;
    else last = t;
  });

  return {
    times,
    ends,
    matchedWords: matchOf.filter((x) => x !== -1).length,
    lyricWords: n,
    perLine: perLine.map(({ total, matched }) => ({ total, matched })),
  };
}

// Сравнение с известными таймингами строк (если у текста они есть): ошибки в секундах
function alignCompare(lines, times) {
  const shifts = []; // со знаком: больше нуля — найденное время позже известного
  lines.forEach((line, idx) => {
    if (typeof line.time === 'number' && times[idx] !== null && line.text) shifts.push(times[idx] - line.time);
  });
  if (!shifts.length) return null;
  const errors = shifts.map(Math.abs).sort((a, b) => a - b);
  shifts.sort((a, b) => a - b);
  const share = (limit) => Math.round((errors.filter((e) => e <= limit).length / errors.length) * 100);
  return {
    compared: errors.length,
    medianError: Number(errors[Math.floor(errors.length / 2)].toFixed(2)),
    // Постоянный сдвиг: если он заметен, его можно вычесть из всех строк
    medianShift: Number(shifts[Math.floor(shifts.length / 2)].toFixed(2)),
    p90Error: Number(errors[Math.min(errors.length - 1, Math.floor(errors.length * 0.9))].toFixed(2)),
    within05s: share(0.5) + '%',
    within1s: share(1) + '%',
  };
}

if (typeof module !== 'undefined') module.exports = { alignLyrics, alignCompare, alignNormalize };
