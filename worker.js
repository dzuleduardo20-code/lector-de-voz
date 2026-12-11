/* Motor de voz (Piper) que corre en un Web Worker, para no congelar la página.
   Usa onnxruntime-web + piper-phonemize (carpeta vendor/). Los modelos de voz se
   descargan una sola vez de Hugging Face y quedan guardados en el navegador. */
"use strict";

const BASE = new URL("./", self.location.href).href;
const HF = "https://huggingface.co/diffusionstudio/piper-voices/resolve/main/";

importScripts(BASE + "vendor/ort.wasm.min.js");        // define `ort`
importScripts(BASE + "vendor/piper_phonemize.js");     // define `createPiperPhonemize`

ort.env.wasm.wasmPaths = BASE + "vendor/";
ort.env.wasm.numThreads = (self.crossOriginIsolated && navigator.hardwareConcurrency > 1)
  ? Math.min(4, navigator.hardwareConcurrency) : 1;
ort.env.wasm.proxy = false;

let sesion = null;     // sesión ONNX de la voz cargada
let config = null;     // .onnx.json de la voz
let vozActual = null;  // { ruta, sid }
let generacion = 0;    // sube con cada cancelación; los trabajos viejos se saltan
let cola = Promise.resolve();
let moduloFonemizador = null;
let resolverFonemizador = null;

function enviar(msg, transfer) { self.postMessage(msg, transfer || []); }

async function traer(url, etiqueta) {
  let cache = null;
  try { cache = await caches.open("piper-voces-v1"); } catch (e) {}
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return hit.arrayBuffer();
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error("No se pudo descargar la voz (" + r.status + ")");
  const total = +(r.headers.get("Content-Length") || 0);
  const lector = r.body.getReader();
  const partes = [];
  let leidos = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    partes.push(value);
    leidos += value.length;
    enviar({ tipo: "descarga", etiqueta, leidos, total });
  }
  const blob = new Blob(partes);
  if (cache) {
    try { await cache.put(url, new Response(blob, { headers: { "Content-Type": "application/octet-stream" } })); }
    catch (e) { /* sin espacio: sigue funcionando sin guardar */ }
  }
  return blob.arrayBuffer();
}

async function cargarVoz(ruta, sid) {
  if (vozActual && vozActual.ruta === ruta) { vozActual.sid = sid; return; }
  sesion = null; config = null; vozActual = null;
  const cfgBuf = await traer(HF + ruta + ".json", "config");
  config = JSON.parse(new TextDecoder().decode(cfgBuf));
  const modelo = await traer(HF + ruta, "modelo");
  enviar({ tipo: "iniciando" });
  sesion = await ort.InferenceSession.create(modelo, { executionProviders: ["wasm"] });
  vozActual = { ruta, sid };
}

// Reutiliza el módulo del fonemizador (más rápido). Si falla o se cuelga —por ejemplo
// porque el módulo ya terminó su ejecución— crea uno nuevo y reintenta una vez.
async function crearFonemizador() {
  return createPiperPhonemize({
    print: (d) => {
      const r = resolverFonemizador;
      resolverFonemizador = null;
      if (!r) return;
      try { r.resolve(JSON.parse(d).phoneme_ids); } catch (e) { r.reject(e); }
    },
    printErr: () => {},
    locateFile: (u) => BASE + "vendor/" + u.split("/").pop(),
  });
}

function ejecutarFonemizador(texto) {
  return new Promise((resolve, reject) => {
    const reloj = setTimeout(() => { resolverFonemizador = null; reject(new Error("El fonemizador no respondió.")); }, 8000);
    resolverFonemizador = {
      resolve: (v) => { clearTimeout(reloj); resolve(v); },
      reject: (e) => { clearTimeout(reloj); reject(e); },
    };
    try {
      moduloFonemizador.callMain(["-l", config.espeak.voice, "--input",
        JSON.stringify([{ text: texto.trim() }]), "--espeak_data", "/espeak-ng-data"]);
    } catch (e) {
      // Un ExitStatus normal llega después de haber impreso el resultado: no es un error.
      if (resolverFonemizador) { clearTimeout(reloj); resolverFonemizador = null; reject(e); }
    }
  });
}

async function fonemizar(texto) {
  if (!moduloFonemizador) moduloFonemizador = await crearFonemizador();
  try {
    return await ejecutarFonemizador(texto);
  } catch (primero) {
    moduloFonemizador = await crearFonemizador();   // módulo limpio y un reintento
    return await ejecutarFonemizador(texto);
  }
}

async function sintetizar(texto, velocidad) {
  const ids = await fonemizar(texto);
  const inf = config.inference;
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids, (n) => BigInt(n)), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.from([BigInt(ids.length)])),
    scales: new ort.Tensor("float32", Float32Array.from([
      inf.noise_scale, inf.length_scale / velocidad, inf.noise_w])),
  };
  if (config.speaker_id_map && Object.keys(config.speaker_id_map).length) {
    feeds.sid = new ort.Tensor("int64", BigInt64Array.from([BigInt(vozActual.sid || 0)]));
  }
  const { output } = await sesion.run(feeds);
  const f32 = output.data;
  // Recorta silencio largo al inicio/final y pasa a Int16 (la mitad de memoria).
  let a = 0, b = f32.length;
  const umbral = 0.004;
  while (a < b && Math.abs(f32[a]) < umbral) a++;
  while (b > a && Math.abs(f32[b - 1]) < umbral) b--;
  const margen = Math.round(config.audio.sample_rate * 0.04);
  a = Math.max(0, a - margen); b = Math.min(f32.length, b + margen);
  const pcm = new Int16Array(b - a);
  for (let i = a; i < b; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    pcm[i - a] = v < 0 ? v * 32768 : v * 32767;
  }
  return { pcm, rate: config.audio.sample_rate };
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (m.tipo === "cancelar") { generacion = m.gen; return; }
  cola = cola.then(async () => {
    try {
      if (m.tipo === "cargar") {
        await cargarVoz(m.ruta, m.sid);
        enviar({ tipo: "lista" });
      } else if (m.tipo === "sintetizar") {
        if (m.gen !== generacion) { enviar({ tipo: "omitido", id: m.id }); return; }
        if (!sesion) throw new Error("La voz aún no está cargada.");
        vozActual.sid = m.sid;
        const { pcm, rate } = await sintetizar(m.texto, m.velocidad);
        enviar({ tipo: "audio", id: m.id, gen: m.gen, pcm, rate }, [pcm.buffer]);
      }
    } catch (e) {
      enviar({ tipo: "error", id: m.id, mensaje: String((e && e.message) || e) });
    }
  });
};

enviar({ tipo: "arrancado" });
