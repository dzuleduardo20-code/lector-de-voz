# Componentes de terceros (carpeta `vendor/`)

| Archivo | Origen | Licencia |
|---|---|---|
| `ort.wasm.min.js`, `ort-wasm-simd.wasm`, `ort-wasm-simd-threaded.wasm` | [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) 1.18.0 (Microsoft) | MIT |
| `piper_phonemize.js`, `.wasm`, `.data` | [@diffusionstudio/piper-wasm](https://www.npmjs.com/package/@diffusionstudio/piper-wasm) 1.0.0, basado en [Piper](https://github.com/rhasspy/piper) y [espeak-ng](https://github.com/espeak-ng/espeak-ng) | MIT (envoltorio) y GPL-3.0 (espeak-ng y sus datos) |

Los modelos de voz no están en este repositorio: se descargan en tiempo de ejecución desde Hugging Face
(`diffusionstudio/piper-voices`, copia de `rhasspy/piper-voices`). Cada voz tiene su propia licencia en su ficha (MODEL_CARD).

Por incluir espeak-ng (GPL-3.0), este proyecto se distribuye bajo GPL-3.0.
