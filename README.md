# VoxReader — lector de voz neuronal

Aplicación web estática para convertir texto en voz en español. Utiliza Piper y ONNX Runtime en un Web Worker, por lo que la síntesis se ejecuta en el navegador del usuario y no requiere pagar por cada lectura ni mantener un servidor de procesamiento.

## Funciones

- Voces neuronales Piper en español de México y España.
- Motor alternativo con las voces instaladas en el dispositivo (incluidas algunas voces Natural de Microsoft Edge).
- Lectura por fragmentos, generación anticipada, pausa, reanudación, detener y navegación entre fragmentos.
- Exportación WAV con escritura directa al disco en navegadores compatibles con File System Access API.
- Apertura de archivos TXT, contador de palabras/caracteres y guardado local de texto y preferencias.
- Interfaz adaptable a escritorio y móvil.
- Texto preparado para lectura en español de México: `$1,500` se lee "mil quinientos pesos", `3.5%` "tres punto cinco por ciento", `25°C` "grados centígrados"; se ignoran emojis, enlaces y marcas de markdown.
- Al cambiar de voz o de velocidad durante la lectura, continúa desde la frase actual.
- El fonemizador se reutiliza entre fragmentos para generar más rápido; si falla, se recrea solo.

## Publicar gratis en GitHub Pages

1. Crea un repositorio en <https://github.com/new>.
2. Sube el contenido de esta carpeta a la raíz del repositorio: `index.html`, `app.js`, `worker.js`, `README.md`, `THIRD-PARTY.md`, `.nojekyll` y la carpeta `vendor/` completa.
3. En **Settings → Pages**, selecciona **Deploy from a branch**, la rama `main` y la carpeta `/ (root)`.
4. Espera a que GitHub Pages publique el sitio. La dirección tendrá el formato `https://USUARIO.github.io/REPOSITORIO/`.

## Límites reales

- No existe un límite de uso por créditos: la generación se realiza localmente. Sin embargo, no puede prometerse texto o audio literalmente ilimitado. El límite práctico depende de la memoria, el almacenamiento disponible, la potencia del dispositivo y el navegador.
- La primera vez que se usa una voz se descarga su modelo desde Hugging Face (aproximadamente 60–115 MB, según el modelo). El navegador puede borrar la caché si necesita espacio.
- La exportación WAV sin selector de archivos puede requerir memoria proporcional al tamaño del audio. Para documentos extensos, usa Chrome o Edge y elige una ubicación de guardado cuando aparezca el selector.
- GitHub Pages solo aloja los archivos estáticos. No ejecuta síntesis en un servidor ni ofrece una GPU. Para voz clonada o modelos más realistas que requieran GPU se necesitaría un backend independiente, con sus propios límites y costos.
- Piper es una voz neuronal local, pero la naturalidad depende del modelo elegido. Las voces del sistema pueden sonar más naturales en algunos equipos, aunque normalmente no permiten exportar el audio desde esta aplicación.
- Los modelos de voz se descargan de Hugging Face; revisa la licencia individual del modelo antes de distribuirlo comercialmente.

## Requisitos

Navegador moderno con soporte para Web Workers, WebAssembly, BigInt y AudioContext. Se recomienda servir la aplicación por HTTPS (GitHub Pages lo proporciona).

## Créditos y licencias

Consulta `THIRD-PARTY.md`. El código y los componentes de terceros mantienen sus licencias correspondientes. Verifica también la licencia de cada modelo de voz.
