/* Valkron — motor de dictado local (v22)
   Whisper en el propio teléfono con Transformers.js v3:
   - WebGPU (tarjeta gráfica del teléfono) si existe → mucho más rápido.
   - Si no, WebAssembly multihilo (cuando la app está «aislada»: la pone así el service worker) o de un hilo.
   El modelo se descarga una sola vez (con señal) y queda guardado en el teléfono. El audio nunca sale del teléfono. */
import { pipeline, env } from './transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = new URL('./', import.meta.url).href;   // motor wasm desde esta carpeta, no de un CDN

let asr = null, cargado = null;

async function cargar(cfg) {
  const clave = cfg.modelo + '|' + cfg.device;
  if (asr && cargado === clave) return { device: cfg.device };
  asr = null; cargado = null;
  env.backends.onnx.wasm.numThreads = cfg.hilos || 1;
  const progreso = (p) => self.postMessage({ tipo: 'progreso', p });
  const intentar = async (device) => {
    const dtype = device === 'webgpu' ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8';
    return pipeline('automatic-speech-recognition', cfg.modelo, { device, dtype, progress_callback: progreso });
  };
  let device = cfg.device;
  try { asr = await intentar(device); }
  catch (e) {
    if (device !== 'webgpu') throw e;
    device = 'wasm';                                  // la GPU falló: se sigue con el procesador
    asr = await intentar(device);
  }
  cargado = cfg.modelo + '|' + device;
  return { device };
}

const OPC = { language: 'spanish', task: 'transcribe' };

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.cmd === 'cargar') {
      const r = await cargar(m.cfg);
      self.postMessage({ tipo: 'cargado', id: m.id, device: r.device });
    } else if (m.cmd === 'calibrar') {
      await cargar(m.cfg);
      // 10 s de ruido muy suave, con tope de 8 palabras: mide el costo fijo (codificar la ventana de 30 s),
      // que es lo que domina. (La v21 calibraba sin tope y Whisper «alucinaba» cientos de palabras sobre el ruido:
      // la prueba salía lentísima y la app se desactivaba sola.)
      const a = new Float32Array(16000 * 10); for (let i = 0; i < a.length; i++) a[i] = (Math.random() - .5) * 0.002;
      const t0 = performance.now();
      await asr(a, Object.assign({ max_new_tokens: 8 }, OPC));
      self.postMessage({ tipo: 'calibrado', id: m.id, ms: performance.now() - t0 });
    } else if (m.cmd === 'transcribir') {
      await cargar(m.cfg);
      const t0 = performance.now();
      const r = await asr(m.audio, Object.assign({ chunk_length_s: 30, stride_length_s: 5 }, OPC));
      const texto = (Array.isArray(r) ? r.map((x) => x.text).join(' ') : (r && r.text) || '').replace(/\s+/g, ' ').trim();
      self.postMessage({ tipo: 'texto', id: m.id, texto, ms: performance.now() - t0 });
    }
  } catch (err) {
    self.postMessage({ tipo: 'error', id: m.id, mensaje: String((err && err.message) || err) });
  }
};
