// Offscreen-документ Chrome: расшифровка собранного звука и распознавание Whisper.
// Живёт отдельно от service worker, поэтому расчёт не обрывается, когда фон засыпает.

const SAMPLE_RATE = 16000; // Whisper ждёт моно 16 кГц
const AUTO_DTYPES = {
  webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
  wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  mixed: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
};

let activeWorker = null;

function progress(text) {
  chrome.runtime.sendMessage({ type: 'offscreen-progress', text }).catch(() => {});
}

function callWorker(worker, message, expect, onMessage, transfer = []) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event) => {
      const m = event.data;
      if (m.type === 'error') {
        const gpu = m.gpuErrors && m.gpuErrors.length ? '; видеокарта: ' + m.gpuErrors.join('; ') : '';
        reject(new Error(m.message + gpu));
      } else if (m.type === expect) {
        resolve(m);
      } else {
        onMessage(m);
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new Error('поток распознавания упал: ' + (event.message || 'без сообщения')));
    };
    worker.postMessage(message, transfer);
  });
}

// Uint8Array → base64 приходит строкой: Chrome передаёт сообщения через JSON
function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Расшифровка сразу в 16 кГц и сведение в моно
async function decodePcm(bytes) {
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const audio = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const pcm = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c);
    for (let i = 0; i < data.length; i++) pcm[i] += data[i] / audio.numberOfChannels;
  }
  return pcm;
}

async function transcribe(msg) {
  progress('Расшифровываю звук…');
  const bytes = base64ToBytes(msg.bytesBase64);
  let pcm;
  try {
    pcm = await decodePcm(bytes);
  } catch (e) {
    const head = Array.from(bytes.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    throw new Error(`не удалось расшифровать звук (${(bytes.length / 1048576).toFixed(2)} МБ, начало ${head || '—'}): `
      + ((e && e.message) || e));
  }
  const seconds = pcm.length / SAMPLE_RATE;
  if (msg.trackSeconds && Math.abs(seconds - msg.trackSeconds) > 3) {
    throw new Error(`собранный звук длится ${Math.round(seconds)} с, а трек — ${msg.trackSeconds} с`);
  }

  progress('Загружаю модель Whisper…');
  const worker = new Worker('whisper/whisper-worker.js', { type: 'module' });
  activeWorker = worker;
  try {
    const dtype = msg.precision === 'auto' ? AUTO_DTYPES[msg.device]
      : { encoder_model: msg.precision, decoder_model_merged: msg.precision };
    const files = new Map();
    await callWorker(worker, {
      type: 'load',
      model: `onnx-community/whisper-${msg.model}_timestamped`,
      device: msg.device,
      dtype,
      wasmPaths: {
        mjs: chrome.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.mjs'),
        wasm: chrome.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.wasm'),
      },
      bufferCache: msg.bufferCache,
    }, 'loaded', (m) => {
      const data = m.data;
      if (m.type !== 'progress' || data.status !== 'progress' || !data.total) return;
      files.set(data.file, { loaded: data.loaded, total: data.total });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      progress(`Загружаю модель Whisper: ${Math.round(loaded / 1048576)} из ${Math.round(total / 1048576)} МБ`);
    });

    progress(`Распознаю слова (${msg.languageNote}): первое окно (30 с)…`);
    const done = await callWorker(worker, { type: 'transcribe', pcm, language: msg.language },
      'done', (m) => {
        if (m.type === 'window') {
          progress(`Распознаю слова (${msg.languageNote}): готово окон ${m.index + 1} из ${m.total}`);
        }
      }, [pcm.buffer]);
    return { words: done.words };
  } finally {
    worker.terminate();
    activeWorker = null;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'offscreen-transcribe') {
    transcribe(msg)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true; // ответ будет асинхронным
  }
  if (msg.type === 'offscreen-cancel') {
    if (activeWorker) {
      activeWorker.terminate();
      activeWorker = null;
    }
    sendResponse({ ok: true });
    return false;
  }
});
