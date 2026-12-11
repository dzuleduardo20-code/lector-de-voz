"use strict";
/* Lector de voz ilimitado — interfaz.
   Motor "piper": voces neuronales en un Web Worker (worker.js).
   Motor "sistema": voces del navegador/sistema (speechSynthesis). */

const $ = (id) => document.getElementById(id);

const VOCES_PIPER = [
  { id: "mx-claude", nombre: "México · Claude (calidad alta)", ruta: "es/es_MX/claude/high/es_MX-claude-high.onnx", sid: 0 },
  { id: "mx-ald", nombre: "México · Ald", ruta: "es/es_MX/ald/medium/es_MX-ald-medium.onnx", sid: 0 },
  { id: "es-davefx", nombre: "España · Davefx", ruta: "es/es_ES/davefx/medium/es_ES-davefx-medium.onnx", sid: 0 },
  { id: "es-sharvard-0", nombre: "España · Sharvard (voz A)", ruta: "es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx", sid: 0 },
  { id: "es-sharvard-1", nombre: "España · Sharvard (voz B)", ruta: "es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx", sid: 1 },
];

const MAX_FRAGMENTO = 240;       // caracteres por fragmento de voz
const ADELANTE = 4;              // fragmentos generados por adelantado
const CACHE_MAX = 300 * 1024 * 1024; // bytes de audio recordados para re-lecturas y descargas

/* ---------- estado ---------- */
let worker = null;
let unidades = [];               // [{ t, pausa }]
let sesion = 0;                  // sube con cada lectura/parada; invalida trabajos viejos
let ctx = null;                  // AudioContext
let ocupado = null;              // null | "leer" | "exportar"
let vozCargada = null;           // ruta del modelo cargado en el worker
let cargaEnCurso = null;         // { res, rej }
const cache = new Map();         // clave -> { pcm, rate }
let cacheBytes = 0;
const esperando = new Map();     // id -> resolver (exportación)

// lectura Piper
let llegados = new Map(), solicitados = 0, progSig = 0, reproduciendo = 0, fin = 0;
let tiempos = [], fuentes = new Set(), tick = null;
// lectura sistema
let sistemaIdx = 0, vocesSistema = [];

/* ---------- utilidades de interfaz ---------- */
const TXT_PAUSAR = "Ⅱ Pausar", TXT_SEGUIR = "▶ Continuar";
function estado(t, tipo) { const e = $("estado"); e.textContent = t; e.className = tipo || ""; }
function progreso(p) { $("barra").firstElementChild.style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + "%"; }
function guardar(k, v) { try { localStorage.setItem("lector." + k, v); } catch (e) {} }
function leerGuardado(k) { try { return localStorage.getItem("lector." + k); } catch (e) { return null; } }
function motor() { return $("motor").value; }
function velocidad() { return Number($("vel").value); }
function vozPiper() { return VOCES_PIPER.find((v) => v.id === $("voz").value) || VOCES_PIPER[0]; }
function ponerBotones(activo) {
  $("bLeer").disabled = activo;
  $("bPausa").disabled = !activo || ocupado === "exportar";
  $("bParar").disabled = !activo;
  $("bBajar").disabled = activo || motor() !== "piper";
  $("bBajar").title = motor() !== "piper" ? "Solo disponible con las voces neuronales (Piper)." : "";
}
function mb(n) { return (n / 1048576).toFixed(0); }

/* ---------- división del texto en fragmentos ---------- */
const ABREV = /\b(?:Sr|Sra|Srta|Dr|Dra|Ing|Lic|Arq|Prof|Profa|Gral|Av|Ud|Uds|Vd|Vds|núm|pág|págs|etc|aprox|Tel|Col|Mtro|Mtra|vs|p\. ?ej)\.$/i;

// Ajusta símbolos y cifras para que se lean como se dicen en español de México.
function normalizar(t) {
  return t
    .replace(/\[([^\]]+)\]\((?:https?:\/\/)[^)]*\)/g, "$1")           // [texto](enlace) -> texto
    .replace(/https?:\/\/\S+/g, " enlace ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")                                // títulos markdown
    .replace(/[*_`~]{1,3}(?=\S)([^*_`~\n]*?\S)[*_`~]{1,3}/g, "$1")      // **negritas**, _cursivas_, `código`
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, " ")                  // emojis
    .replace(/\b(\d{1,3}(?:,\d{3})+)(?=\D|$)/g, (m) => m.replace(/,/g, "")) // 1,500 -> 1500
    .replace(/\$\s?(\d+(?:\.\d+)?)/g, "$1 pesos")
    .replace(/(\d)\s?%/g, "$1 por ciento")
    .replace(/(\d)\s?°\s?C\b/g, "$1 grados centígrados")
    .replace(/(\d)\s?°/g, "$1 grados")
    .replace(/(\d)\.(\d)/g, "$1 punto $2")                             // 3.5 -> 3 punto 5
    .replace(/\s&\s/g, " y ")
    .replace(/\s+\/\s+/g, " o ");
}

function dividirTexto(texto) {
  texto = normalizar(texto).replace(/\r/g, "").replace(/https?:\/\/\S+/g, " enlace ").replace(/[ \t ]+/g, " ");
  const salida = [];
  for (const parrafo of texto.split(/\n+/)) {
    const p = parrafo.trim();
    if (!p) continue;
    // 1) frases (sin cortar abreviaturas ni decimales)
    const trozos = p.split(/(?<=[.!?…]["”»)\]]*)\s+(?=[¿¡"“«(\[A-ZÁÉÍÓÚÑÜ0-9])/);
    const frases = [];
    for (const t of trozos) {
      if (frases.length && ABREV.test(frases[frases.length - 1])) frases[frases.length - 1] += " " + t;
      else frases.push(t);
    }
    // 2) frases largas -> cortar en , ; : o espacios
    const piezas = [];
    for (const f of frases) {
      if (f.length <= MAX_FRAGMENTO) { piezas.push(f); continue; }
      let resto = f;
      while (resto.length > MAX_FRAGMENTO) {
        let corte = -1;
        const ventana = resto.slice(0, MAX_FRAGMENTO);
        for (const m of ventana.matchAll(/[,;:—–]\s/g)) if (m.index > 60) corte = m.index + 1;
        if (corte < 0) corte = ventana.lastIndexOf(" ");
        if (corte < 40) corte = MAX_FRAGMENTO;
        piezas.push(resto.slice(0, corte).trim());
        resto = resto.slice(corte).trim();
      }
      if (resto) piezas.push(resto);
    }
    // 3) unir frases muy cortas para sonar más fluido
    const unidos = [];
    for (const f of piezas) {
      const ult = unidos[unidos.length - 1];
      if (ult && ult.length < 70 && (ult + " " + f).length <= MAX_FRAGMENTO && /[.!?…]$/.test(ult)) unidos[unidos.length - 1] = ult + " " + f;
      else unidos.push(f);
    }
    unidos.forEach((t, i) => {
      if (!/[\p{L}\p{N}]/u.test(t)) return; // nada que leer
      const ultimo = i === unidos.length - 1;
      const pausa = ultimo ? 0.6 : /[.!?…]["”»)\]]*$/.test(t) ? 0.3 : 0.18;
      salida.push({ t, pausa });
    });
  }
  return salida;
}

/* ---------- Worker (Piper) ---------- */
function iniciarWorker() {
  worker = new Worker("worker.js");
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.tipo === "descarga") {
      if (m.etiqueta === "modelo" && m.total) {
        estado(`Descargando la voz (solo la primera vez): ${mb(m.leidos)} de ${mb(m.total)} MB`);
        progreso(m.leidos / m.total);
      }
    } else if (m.tipo === "iniciando") {
      estado("Preparando la voz…"); progreso(1);
    } else if (m.tipo === "lista") {
      if (cargaEnCurso) { cargaEnCurso.res(); cargaEnCurso = null; }
    } else if (m.tipo === "audio") {
      alLlegarAudio(m);
    } else if (m.tipo === "error") {
      if (cargaEnCurso) { cargaEnCurso.rej(new Error(m.mensaje)); cargaEnCurso = null; }
      else fallo(m.mensaje);
    }
  };
  worker.onerror = (e) => fallo("No se pudo iniciar el motor de voz. " + (e.message || ""));
}

function cargarVozPiper() {
  const v = vozPiper();
  if (vozCargada === v.ruta) return Promise.resolve();
  return new Promise((res, rej) => {
    cargaEnCurso = {
      res: () => { vozCargada = v.ruta; res(); },
      rej,
    };
    worker.postMessage({ tipo: "cargar", ruta: v.ruta, sid: v.sid });
  });
}

function nuevaSesion() {
  sesion++;
  worker.postMessage({ tipo: "cancelar", gen: sesion });
  for (const r of esperando.values()) r(null); // libera la descarga en curso, si la hay
  esperando.clear();
  return sesion;
}

function claveCache(i) { return vozPiper().id + "|" + velocidad() + "|" + unidades[i].t; }
function guardarEnCache(clave, dato) {
  if (cache.has(clave)) return;
  cache.set(clave, dato);
  cacheBytes += dato.pcm.byteLength;
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_MAX) break;
    cache.delete(k); cacheBytes -= v.pcm.byteLength;
  }
}

function pedir(i) {
  const v = vozPiper();
  worker.postMessage({ tipo: "sintetizar", id: i, gen: sesion, texto: unidades[i].t, velocidad: velocidad(), sid: v.sid });
}

function alLlegarAudio(m) {
  if (m.gen !== sesion) return;
  const dato = { pcm: m.pcm, rate: m.rate };
  guardarEnCache(claveCache(m.id), dato);
  if (ocupado === "exportar") {
    const r = esperando.get(m.id);
    if (r) { esperando.delete(m.id); r(dato); }
  } else if (ocupado === "leer") {
    llegados.set(m.id, dato);
    programarListos();
    bombear();
  }
}

function fallo(msg) {
  nuevaSesion();
  detenerAudio();
  ocupado = null;
  ponerBotones(false);
  progreso(0);
  estado("Error: " + msg, "error");
}

/* ---------- Lectura con Piper ---------- */
function asegurarAudio() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
}

function detenerAudio() {
  clearInterval(tick); tick = null;
  for (const s of fuentes) { try { s.stop(); } catch (e) {} }
  fuentes.clear();
  llegados = new Map();
  if (window.speechSynthesis) speechSynthesis.cancel();
}

function programar(i, dato) {
  const buf = ctx.createBuffer(1, dato.pcm.length, dato.rate);
  const ch = buf.getChannelData(0);
  for (let k = 0; k < ch.length; k++) ch[k] = dato.pcm[k] / 32768;
  const src = ctx.createBufferSource();
  src.buffer = buf; src.connect(ctx.destination);
  const inicio = Math.max(ctx.currentTime + 0.05, fin);
  src.start(inicio);
  tiempos[i] = inicio;
  fin = inicio + buf.duration + unidades[i].pausa;
  fuentes.add(src);
  src.onended = () => fuentes.delete(src);
}

function programarListos() {
  while (llegados.has(progSig)) {
    programar(progSig, llegados.get(progSig));
    llegados.delete(progSig);
    progSig++;
  }
}

function bombear() {
  while (solicitados < unidades.length && solicitados - reproduciendo <= ADELANTE) {
    const i = solicitados++;
    const c = cache.get(claveCache(i));
    if (c) llegados.set(i, c); else pedir(i);
  }
  programarListos();
}

function mostrarFrase(i) {
  if (!unidades[i]) return;
  $("frase").textContent = unidades[i].t;
  $("pos").value = i;
  $("posTxt").textContent = `Fragmento ${i + 1} de ${unidades.length}`;
}

function alTick() {
  while (reproduciendo + 1 < tiempos.length && tiempos[reproduciendo + 1] !== undefined && tiempos[reproduciendo + 1] <= ctx.currentTime) reproduciendo++;
  mostrarFrase(reproduciendo);
  progreso((reproduciendo + 1) / unidades.length);
  const faltaAudio = progSig <= reproduciendo + 1 && progSig < unidades.length && ctx.currentTime >= fin - 0.05;
  if (ctx.state === "running") estado(faltaAudio ? "Generando voz…" : "Leyendo…");
  bombear();
  if (progSig >= unidades.length && ctx.currentTime >= fin) terminar();
}

function terminar() {
  clearInterval(tick); tick = null;
  ocupado = null; ponerBotones(false);
  $("bPausa").textContent = TXT_PAUSAR;
  progreso(1); estado("Terminado.");
}

async function leerPiper(desde) {
  const mi = nuevaSesion();
  detenerAudio();
  ocupado = "leer";
  ponerBotones(true);
  $("bPausa").textContent = TXT_PAUSAR;
  $("ahora").classList.add("visible");
  asegurarAudio();
  try {
    estado("Cargando la voz…"); progreso(0);
    await cargarVozPiper();
    if (mi !== sesion) return;
    solicitados = progSig = reproduciendo = desde;
    tiempos = []; fin = 0; llegados = new Map();
    mostrarFrase(desde);
    estado("Generando voz…");
    bombear();
    tick = setInterval(alTick, 200);
  } catch (e) { fallo(e.message); }
}

/* ---------- Lectura con voces del sistema ---------- */
function cargarVocesSistema() {
  if (!window.speechSynthesis) return;
  const todas = speechSynthesis.getVoices().filter((v) => /^es/i.test(v.lang));
  const peso = (v) => (/natural/i.test(v.name) ? 0 : /online/i.test(v.name) ? 1 : 2);
  vocesSistema = todas.sort((a, b) => peso(a) - peso(b) || a.name.localeCompare(b.name));
  if (motor() === "sistema") llenarVoces();
}

function leerSistema(desde) {
  nuevaSesion();
  detenerAudio();
  if (!vocesSistema.length) { estado("Tu navegador no tiene voces en español. Prueba con el motor neuronal.", "aviso"); return; }
  ocupado = "leer";
  ponerBotones(true);
  $("bPausa").textContent = TXT_PAUSAR;
  $("ahora").classList.add("visible");
  const mi = sesion;
  const voz = vocesSistema[Number($("voz").value)] || vocesSistema[0];
  const rate = velocidad();
  sistemaIdx = desde;
  const siguiente = () => {
    if (mi !== sesion) return;
    if (sistemaIdx >= unidades.length) { terminar(); return; }
    const i = sistemaIdx;
    const u = new SpeechSynthesisUtterance(unidades[i].t);
    u.voice = voz; u.lang = voz.lang; u.rate = rate;
    u.onstart = () => { if (mi === sesion) { mostrarFrase(i); progreso((i + 1) / unidades.length); estado("Leyendo…"); } };
    u.onend = () => { if (mi !== sesion) return; sistemaIdx = i + 1; setTimeout(siguiente, unidades[i].pausa * 400); };
    u.onerror = (e) => { if (mi === sesion && e.error !== "interrupted" && e.error !== "canceled") fallo("La voz del sistema falló (" + e.error + ")."); };
    speechSynthesis.speak(u);
  };
  siguiente();
}

/* ---------- Acciones ---------- */
function prepararUnidades() {
  unidades = dividirTexto($("texto").value);
  $("pos").max = Math.max(0, unidades.length - 1);
  return unidades.length > 0;
}

function leer(desde) {
  if (!prepararUnidades()) { estado("Escribe o pega algo de texto primero.", "aviso"); return; }
  desde = Math.max(0, Math.min(desde || 0, unidades.length - 1));
  if (motor() === "piper") leerPiper(desde); else leerSistema(desde);
}

function detener() {
  nuevaSesion();
  detenerAudio();
  if (ctx && ctx.state === "suspended") ctx.resume();
  ocupado = null;
  ponerBotones(false);
  $("bPausa").textContent = TXT_PAUSAR;
  progreso(0);
  estado("Detenido.");
}

function pausar() {
  if (motor() === "piper") {
    if (!ctx) return;
    if (ctx.state === "running") { ctx.suspend(); $("bPausa").textContent = TXT_SEGUIR; estado("En pausa."); }
    else { ctx.resume(); $("bPausa").textContent = TXT_PAUSAR; }
  } else if (window.speechSynthesis) {
    if (speechSynthesis.paused) { speechSynthesis.resume(); $("bPausa").textContent = TXT_PAUSAR; }
    else { speechSynthesis.pause(); $("bPausa").textContent = TXT_SEGUIR; estado("En pausa."); }
  }
}

function saltar(delta) {
  const actual = motor() === "piper" ? reproduciendo : Math.max(0, sistemaIdx - 1);
  if (!unidades.length) return;
  leer(Math.max(0, Math.min(unidades.length - 1, actual + delta)));
}

/* ---------- Descarga a WAV (sin límite de tamaño de texto) ---------- */
function cabeceraWav(bytes, rate) {
  const v = new DataView(new ArrayBuffer(44));
  const s = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, "RIFF"); v.setUint32(4, 36 + bytes, true); s(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, bytes, true);
  return v.buffer;
}

function obtener(i) {
  const c = cache.get(claveCache(i));
  if (c) return Promise.resolve(c);
  return new Promise((res) => { esperando.set(i, res); pedir(i); });
}

async function descargar() {
  if (motor() !== "piper") return;
  if (!prepararUnidades()) { estado("Escribe o pega algo de texto primero.", "aviso"); return; }
  // Con Chrome/Edge se escribe directo al disco (sirve para textos enormes).
  let escritor = null;
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({
        suggestedName: "lectura.wav",
        types: [{ description: "Audio WAV", accept: { "audio/wav": [".wav"] } }],
      });
      escritor = await h.createWritable();
    } catch (e) { if (e && e.name === "AbortError") return; escritor = null; }
  }
  const mi = nuevaSesion();
  detenerAudio();
  ocupado = "exportar";
  ponerBotones(true);
  const partes = [];
  let bytes = 0, rate = 22050;
  try {
    estado("Cargando la voz…"); progreso(0);
    await cargarVozPiper();
    if (mi !== sesion) throw new Error("cancelado");
    if (escritor) await escritor.write(new Uint8Array(44));
    let siguiente = obtener(0);
    for (let i = 0; i < unidades.length; i++) {
      const d = await siguiente;
      if (mi !== sesion || !d) throw new Error("cancelado");
      if (i + 1 < unidades.length) siguiente = obtener(i + 1);
      rate = d.rate;
      const silencio = new Int16Array(Math.round(rate * unidades[i].pausa));
      for (const trozo of [d.pcm, silencio]) {
        bytes += trozo.byteLength;
        if (escritor) await escritor.write(trozo); else partes.push(trozo);
      }
      estado(`Generando archivo: ${i + 1} de ${unidades.length} fragmentos`);
      progreso((i + 1) / unidades.length);
    }
    const cab = cabeceraWav(bytes, rate);
    if (escritor) {
      await escritor.write({ type: "write", position: 0, data: cab });
      await escritor.close();
    } else {
      const url = URL.createObjectURL(new Blob([cab, ...partes], { type: "audio/wav" }));
      const a = document.createElement("a");
      a.href = url; a.download = "lectura.wav"; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    ocupado = null; ponerBotones(false);
    estado("Archivo listo: lectura.wav");
  } catch (e) {
    if (escritor) { try { await escritor.abort(); } catch (x) {} }
    if (e.message === "cancelado") { ocupado = null; ponerBotones(false); progreso(0); estado("Descarga cancelada."); }
    else fallo(e.message);
  }
}

/* ---------- Controles ---------- */
function llenarVoces() {
  const sel = $("voz");
  if (motor() === "piper") {
    sel.innerHTML = VOCES_PIPER.map((v) => `<option value="${v.id}">${v.nombre}</option>`).join("");
    const g = leerGuardado("voz");
    if (g && VOCES_PIPER.some((v) => v.id === g)) sel.value = g;
  } else if (vocesSistema.length) {
    sel.innerHTML = vocesSistema.map((v, i) => `<option value="${i}">${v.name}</option>`).join("");
  } else {
    sel.innerHTML = `<option value="0">(sin voces en español)</option>`;
  }
}

function actualizarContador() {
  const contenido = $("texto").value;
  const n = contenido.length;
  const palabras = contenido.trim() ? contenido.trim().split(/\s+/u).length : 0;
  $("contador").textContent = n.toLocaleString("es-MX") + " caracteres";
  $("palabras").textContent = palabras.toLocaleString("es-MX") + " palabras";
  guardar("texto", contenido);
}

function init() {
  if (location.protocol === "file:") $("avisoArchivo").style.display = "block";

  const t = leerGuardado("texto"); if (t !== null && t !== "") $("texto").value = t;
  const m = leerGuardado("motor"); if (m === "piper" || m === "sistema") $("motor").value = m;
  const v = leerGuardado("vel"); if (v) $("vel").value = v;
  $("velTxt").textContent = velocidad().toFixed(2).replace(/0$/, "") + "×";

  iniciarWorker();
  cargarVocesSistema();
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = cargarVocesSistema;
  llenarVoces(); actualizarContador(); ponerBotones(false);

  $("texto").addEventListener("input", actualizarContador);
  $("texto").addEventListener("keydown", (e) => { if (e.ctrlKey && e.key === "Enter") leer(0); });
  $("bLimpiar").onclick = () => { $("texto").value = ""; actualizarContador(); $("texto").focus(); };
  $("archivo").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    $("texto").value = await f.text(); actualizarContador(); e.target.value = "";
  };
  $("motor").onchange = () => { guardar("motor", motor()); detener(); llenarVoces(); ponerBotones(false); };
  const reanudarConAjustes = () => {
    if (ocupado !== "leer") return;
    const desde = motor() === "piper" ? reproduciendo : Math.max(0, sistemaIdx - 1);
    leer(desde);
  };
  $("voz").onchange = () => { if (motor() === "piper") guardar("voz", $("voz").value); reanudarConAjustes(); };
  $("vel").oninput = () => { $("velTxt").textContent = velocidad().toFixed(2).replace(/0$/, "") + "×"; guardar("vel", $("vel").value); };
  $("vel").onchange = reanudarConAjustes;
  $("bLeer").onclick = () => leer(0);
  $("bPausa").onclick = pausar;
  $("bParar").onclick = detener;
  $("bBajar").onclick = descargar;
  $("bAnt").onclick = () => saltar(-1);
  $("bSig").onclick = () => saltar(1);
  $("pos").oninput = () => { const i = Number($("pos").value); $("posTxt").textContent = `Fragmento ${i + 1} de ${unidades.length}`; };
  $("pos").onchange = () => leer(Number($("pos").value));
}

init();
