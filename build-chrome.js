// Собирает релизную папку Chrome-версии (yandex-lyrics-chrome) из отладочной сборки
// и платформенных файлов. Запуск: node build-chrome.js
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const DEV = path.join(ROOT, 'yandex-lyrics-dev');
const CHROME = path.join(ROOT, 'platform', 'chrome');
const OUT = path.join(ROOT, 'yandex-lyrics-chrome');

// Общие файлы: берутся из отладочной сборки без изменений
const SHARED = [
  'background.js', 'platform.js', 'settings.js', 'lrclib.js', 'deepseek.js', 'deepseek-page.js',
  'album-year.js', 'mp4.js', 'icons', 'sidebar', 'options',
];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const item of SHARED) {
  fs.cpSync(path.join(DEV, item), path.join(OUT, item), { recursive: true });
}

// Платформенные файлы Chrome: манифест, фон, content-скрипты, заглушки
for (const item of fs.readdirSync(CHROME)) {
  fs.cpSync(path.join(CHROME, item), path.join(OUT, item), { recursive: true });
}

// Whisper: воркер, привязка строк к словам и расчёт
fs.mkdirSync(path.join(OUT, 'whisper'), { recursive: true });
for (const file of ['align.js', 'timings.js', 'whisper-worker.js']) {
  fs.copyFileSync(path.join(DEV, 'whisper', file), path.join(OUT, 'whisper', file));
}
// ONNX Runtime и transformers.js — их грузит воркер распознавания
fs.cpSync(path.join(DEV, 'lib'), path.join(OUT, 'lib'), { recursive: true });

// Версия — из манифеста отладочной сборки, чтобы Chrome-версия не отставала
const dev = JSON.parse(fs.readFileSync(path.join(DEV, 'manifest.json'), 'utf8'));
const manifestPath = path.join(OUT, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.version = dev.version;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

const files = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else files.push(full);
  }
};
walk(OUT);
const size = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
console.log(`Собрано: ${OUT}`);
console.log(`Версия: ${manifest.version} | файлов: ${files.length} | ${(size / 1024).toFixed(0)} КБ`);
