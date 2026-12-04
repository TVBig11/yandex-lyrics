// Распознавание Whisper в отдельном потоке: на процессоре (WASM) вычисления синхронные и
// в основном потоке намертво блокировали бы страницу. Трек распознаётся окнами по 30 секунд
// с перекрытием, и слова каждого окна сразу уходят на страницу.
// Сообщения: probe → { type: 'probe', webgpu, info }; load → progress…, loaded;
// transcribe → window… (по окну), done; при сбое — error (с первыми ошибками видеокарты, если были).
// Библиотека — transformers.js 4 с движком WebGPU ONNX Runtime, собранным в WASM.

const SAMPLE_RATE = 16000;
const WINDOW_S = 30; // окно Whisper
const STEP_S = 25;   // сдвиг окна: 5 секунд перекрытия, граница — посередине перекрытия

let asr = null;
let asrKey = '';
let lib = null; // модуль transformers.js

async function library() {
  if (lib) return lib;
  lib = await import('../lib/transformers.min.js');
  const { env } = lib;
  env.allowLocalModels = false;
  // Иначе transformers.js перекладывает модуль ONNX в blob:-адрес и импортирует оттуда, а политика
  // безопасности расширения разрешает скрипты только из самого расширения
  env.useWasmCache = false;
  env.backends.onnx.wasm.numThreads = 1; // страница расширения не изолирована — без потоков
  env.backends.onnx.wasm.proxy = false;
  return lib;
}

async function probe() {
  if (!self.navigator.gpu) return { webgpu: false, info: 'navigator.gpu в потоке отсутствует' };
  try {
    const adapter = await self.navigator.gpu.requestAdapter();
    if (!adapter) return { webgpu: false, info: 'видеокарта не предоставлена' };
    const info = adapter.info || {};
    // Пределы видеокарты: при сбоях WebGPU их полезно видеть в отчёте
    const mb = (n) => Math.round(n / 1048576) + ' МБ';
    const limits = {
      maxBufferSize: mb(adapter.limits.maxBufferSize),
      maxStorageBufferBindingSize: mb(adapter.limits.maxStorageBufferBindingSize),
      maxComputeWorkgroupStorageSize: adapter.limits.maxComputeWorkgroupStorageSize,
      shaderF16: adapter.features.has('shader-f16'),
    };
    const name = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(', ');
    return { webgpu: true, info: name, limits };
  } catch (e) {
    return { webgpu: false, info: e.message };
  }
}

// Первые ошибки видеокарты. Сообщение OrtRun «Buffer is invalid» вторично: буфер не создался
// раньше, и причина видна только в ошибке, которую видеокарта выдала тогда
let gpuErrors = [];
const GPU_ERRORS_KEPT = 5;

// Своё устройство WebGPU вместо того, что создаёт ONNX: на нём можно слушать ошибки видеокарты
function watchGpuErrors(device) {
  device.addEventListener('uncapturederror', (event) => {
    if (gpuErrors.length < GPU_ERRORS_KEPT) gpuErrors.push(`${event.error.constructor.name}: ${event.error.message}`);
  });
  device.lost.then((info) => gpuErrors.push(`устройство потеряно (${info.reason}): ${info.message}`));
}

async function ownGpuDevice() {
  const adapter = await self.navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('видеокарта не предоставлена');
  const requiredLimits = {};
  for (const name of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxComputeWorkgroupStorageSize',
    'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX', 'maxComputeWorkgroupSizeY',
    'maxComputeWorkgroupSizeZ', 'maxComputeWorkgroupsPerDimension', 'maxStorageBuffersPerShaderStage']) {
    if (adapter.limits[name] !== undefined) requiredLimits[name] = adapter.limits[name];
  }
  const requiredFeatures = ['shader-f16'].filter((f) => adapter.features.has(f));
  const device = await adapter.requestDevice({ requiredLimits, requiredFeatures });
  watchGpuErrors(device);
  return device;
}

// mixed — кодировщик (одна тяжёлая операция на окно) на видеокарте, декодер (много мелких шагов) на процессоре
function devicesFor(device) {
  return device === 'mixed' ? { encoder_model: 'webgpu', decoder_model_merged: 'wasm' } : device;
}

async function load({ model, device, dtype, wasmPaths, bufferCache }) {
  const { pipeline, env } = await library();
  env.backends.onnx.wasm.wasmPaths = wasmPaths;
  const key = model + '|' + device + '|' + JSON.stringify(dtype) + '|' + bufferCache;
  if (asr && asrKey === key) return 0;
  if (asr && asr.dispose) await asr.dispose();
  asr = null;
  gpuErrors = [];
  const started = performance.now();
  const options = {
    device: devicesFor(device),
    dtype,
    progress_callback: (data) => self.postMessage({ type: 'progress', data }),
  };
  if (device === 'webgpu') {
    // Параметры сеанса общие для обеих частей модели, поэтому своё устройство — только когда обе на видеокарте
    const provider = { name: 'webgpu', device: await ownGpuDevice() };
    // Кеш буферов ONNX: по умолчанию держит освободившиеся буферы про запас, что съедает память видеокарты
    if (bufferCache) provider.storageBufferCacheMode = bufferCache;
    options.session_options = { executionProviders: [provider] };
  }
  asr = await pipeline('automatic-speech-recognition', model, options);
  asrKey = key;
  return Math.round(performance.now() - started);
}

// Whisper иногда зацикливается на одном слове (особенно на инструментальных проигрышах)
function dropRepeatRuns(words, limit = 4) {
  const out = [];
  let run = 1;
  for (const word of words) {
    const prev = out[out.length - 1];
    if (prev && prev.text.toLowerCase() === word.text.toLowerCase()) {
      run++;
      if (run > limit) continue;
    } else {
      run = 1;
    }
    out.push(word);
  }
  return out;
}

async function transcribe({ pcm, language }) {
  const total = Math.max(1, Math.ceil(Math.max(0, pcm.length / SAMPLE_RATE - WINDOW_S) / STEP_S) + 1);
  const all = [];
  const started = performance.now();
  for (let i = 0; i < total; i++) {
    const offset = i * STEP_S;
    const last = i === total - 1;
    const slice = pcm.subarray(offset * SAMPLE_RATE, Math.min(pcm.length, (offset + WINDOW_S) * SAMPLE_RATE));
    const t = performance.now();
    const out = await asr(slice, { return_timestamps: 'word', language, task: 'transcribe' });
    // Из перекрытия берём слова той половины, что ближе к середине своего окна
    const from = i === 0 ? 0 : offset + (WINDOW_S - STEP_S) / 2;
    const to = last ? Infinity : offset + STEP_S + (WINDOW_S - STEP_S) / 2;
    // Whisper иногда «слышит» слова за концом среза (особенно в тишине в конце трека)
    const sliceEnd = offset + slice.length / SAMPLE_RATE;
    const words = (out.chunks || [])
      .filter((c) => c.timestamp && typeof c.timestamp[0] === 'number')
      .map((c) => ({ text: c.text.trim(), start: c.timestamp[0] + offset, end: (c.timestamp[1] ?? c.timestamp[0]) + offset }))
      .filter((w) => w.text && w.start >= from && w.start < to && w.start < sliceEnd);
    all.push(...words);
    self.postMessage({ type: 'window', index: i, total, words, ms: Math.round(performance.now() - t) });
  }
  return { words: dropRepeatRuns(all), ms: Math.round(performance.now() - started) };
}

self.onmessage = async (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'probe') self.postMessage({ type: 'probe', ...(await probe()) });
    else if (msg.type === 'load') self.postMessage({ type: 'loaded', ms: await load(msg) });
    else if (msg.type === 'transcribe') self.postMessage({ type: 'done', ...(await transcribe(msg)) });
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e && e.message || e), stage: msg.type, gpuErrors });
  }
};
