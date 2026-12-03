// Écran de projection pour les fichiers : vidéo, son, image, ou diapositives
// (PDF, ou présentation convertie en images). Piloté depuis la régie.
import * as pdfjs from "../../node_modules/pdfjs-dist/build/pdf.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "../../node_modules/pdfjs-dist/build/pdf.worker.mjs",
  import.meta.url
).href;

const api = window.diffusion;
const video = document.getElementById("video");
const image = document.getElementById("image");
const canvas = document.getElementById("page");
const STATE_INTERVAL_MS = 250;

let file = null; // fichier affiché (voir fichiers.js : describe)
let slides = null; // { count, show(index) }
let index = 0;
let token = 0;

function showOnly(element) {
  for (const e of [video, image, canvas]) e.hidden = e !== element;
  // Son seul : écran noir dans le flux aussi.
  if (!element && window.relayPushFrame) window.relayPushFrame(null);
}

function stopVideo() {
  video.pause();
  video.removeAttribute("src");
  video.load();
}

// --- État envoyé à la régie ------------------------------------------------------

function sendState() {
  if (!file) return;
  if (slides) {
    api.sendMediaState({ type: "slides", index, count: slides.count, name: file.name });
  } else if (file.type === "video" || file.type === "audio") {
    api.sendMediaState({
      type: "media",
      paused: video.paused,
      ended: video.ended,
      time: video.currentTime || 0,
      duration: isFinite(video.duration) ? video.duration : 0,
      volume: Math.round(video.volume * 100),
      muted: video.muted,
      loop: video.loop,
      name: file.name,
    });
  } else {
    api.sendMediaState({ type: "image", name: file.name });
  }
}
setInterval(() => {
  if (file && !slides && (file.type === "video" || file.type === "audio")) sendState();
}, STATE_INTERVAL_MS);

// --- Diapositives ----------------------------------------------------------------

// PDF : chaque page est dessinée à la taille exacte de l'écran (net, quelle
// que soit la définition), d'abord hors écran pour éviter tout clignotement.
async function pdfSlides(mine) {
  const data = await api.readSlidesPdf();
  const doc = await pdfjs.getDocument({ data }).promise;
  const cache = new Map(); // index -> canvas déjà dessiné

  async function render(i) {
    if (cache.has(i)) return cache.get(i);
    const page = await doc.getPage(i + 1);
    const base = page.getViewport({ scale: 1 });
    const dpr = window.devicePixelRatio || 1;
    const scale = Math.min(window.innerWidth / base.width, window.innerHeight / base.height) * dpr;
    const viewport = page.getViewport({ scale });
    const off = document.createElement("canvas");
    off.width = Math.round(viewport.width);
    off.height = Math.round(viewport.height);
    await page.render({ canvas: off, canvasContext: off.getContext("2d"), viewport }).promise;
    cache.set(i, off);
    // Garde seulement les pages proches en mémoire.
    for (const k of cache.keys()) if (Math.abs(k - i) > 2) cache.delete(k);
    return off;
  }

  return {
    count: doc.numPages,
    async show(i) {
      const off = await render(i);
      if (mine !== token || i !== index) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = off.width;
      canvas.height = off.height;
      canvas.style.width = `${off.width / dpr}px`;
      canvas.style.height = `${off.height / dpr}px`;
      canvas.getContext("2d").drawImage(off, 0, 0);
      showOnly(canvas);
      pushStill();
      // Prépare la suivante pour un passage instantané.
      if (i + 1 < doc.numPages) render(i + 1).catch(() => {});
    },
    reset: () => cache.clear(),
  };
}

function imageSlides(urls) {
  return {
    count: urls.length,
    show(i) {
      image.src = urls[i];
      showOnly(image);
      // Précharge la suivante.
      if (urls[i + 1]) new Image().src = urls[i + 1];
    },
  };
}

async function goTo(i) {
  if (!slides) return;
  index = Math.max(0, Math.min(slides.count - 1, i));
  sendState();
  try {
    await slides.show(index);
  } catch {
    // Page illisible : on reste sur la précédente.
  }
}

// --- Image pour le flux OBS ----------------------------------------------------------
// Le flux OBS est fabriqué ici même (obs/relay.js) avec les images affichées :
// aucune capture d'écran, rien n'est recopié, la lecture reste fluide.
// Vidéo : chaque image décodée, horodatée sur la position dans la vidéo (donc
// parfaitement régulière), recalée tout doucement sur l'horloge du flux.
let mediaAnchor = null;

function onVideoFrame(_now, meta) {
  video.requestVideoFrameCallback(onVideoFrame);
  if (!window.relayWanted || !window.relayWanted() || video.hidden) return;
  const clock = window.relayClockUs();
  const media = meta.mediaTime * 1e6;
  if (mediaAnchor === null || Math.abs(media + mediaAnchor - clock) > 300_000) mediaAnchor = clock - media;
  else mediaAnchor += (clock - (media + mediaAnchor)) * 0.01;
  try {
    window.relayPushFrame(new VideoFrame(video, { timestamp: Math.round(media + mediaAnchor) }));
  } catch {
    // Image pas encore disponible.
  }
}
if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onVideoFrame);

// Image fixe (photo, diapositive, vidéo en pause) ou écran noir (son seul).
function pushStill() {
  if (!window.relayWanted || !window.relayWanted()) return;
  let element = null;
  if (!video.hidden && video.readyState >= 2) element = video;
  else if (!image.hidden && image.complete && image.naturalWidth) element = image;
  else if (!canvas.hidden && canvas.width) element = canvas;
  if (!element) return window.relayPushFrame(null);
  try {
    window.relayPushFrame(new VideoFrame(element, { timestamp: Math.round(window.relayClockUs()) }));
  } catch {
    window.relayPushFrame(null);
  }
}
window.relayRefresh = pushStill;
image.addEventListener("load", () => setTimeout(pushStill, 0));
video.addEventListener("seeked", pushStill);
video.addEventListener("pause", pushStill);
video.addEventListener("loadeddata", pushStill);

// --- Son pour le flux OBS ------------------------------------------------------------
// Le son de la vidéo passe par un routeur audio qui l'envoie à la fois aux
// haut-parleurs et, en copie, au flux OBS. (La copie par captureStream()
// devient muette après une pause ou un saut dans la vidéo.)
let audioCtx = null;
let routed = false;

async function tapAudio() {
  if (routed) {
    audioCtx.resume().catch(() => {});
    return;
  }
  if (!audioCtx) {
    audioCtx = new AudioContext({ sampleRate: 48000 });
    await audioCtx.audioWorklet.addModule("tap-worklet.js");
  }
  await audioCtx.resume().catch(() => {});
  // Sécurité : on ne détourne le son de la vidéo que si le routeur tourne,
  // sinon les haut-parleurs resteraient muets.
  if (audioCtx.state !== "running" || routed) return;
  routed = true;
  const source = audioCtx.createMediaElementSource(video);
  source.connect(audioCtx.destination); // haut-parleurs
  const tap = new AudioWorkletNode(audioCtx, "pcm-tap", { channelCount: 2, channelCountMode: "explicit" });
  tap.port.onmessage = (event) => api.sendPlayerPcm(event.data);
  source.connect(tap);
  // La copie ne produit rien sur les haut-parleurs : sortie à volume nul.
  const sink = audioCtx.createGain();
  sink.gain.value = 0;
  tap.connect(sink).connect(audioCtx.destination);
}

// Piste son illisible (AC-3, DTS…) : l'image passe mais en silence ; on le signale.
function checkAudioDecoded(mine) {
  setTimeout(() => {
    if (mine !== token || !file || video.paused || video.currentTime < 1) return;
    if ((video.webkitAudioDecodedByteCount || 0) === 0) {
      api.reportMediaError(
        "son: aucun son lisible dans ce fichier (piste son absente, ou format non pris en charge comme AC-3 ou DTS : convertissez le son en AAC)."
      );
    }
  }, 2500);
}

// --- Chargement d'un fichier -------------------------------------------------------

async function load(live) {
  if (!live || !live.file) return;
  document.body.className = `fit-${live.fit || "contain"}`;
  // Même fichier (changement de cadrage…) : rien à recharger.
  if (file && file.path === live.file.path) return;

  const mine = ++token;
  file = live.file;
  slides = null;
  index = 0;
  stopVideo();
  image.removeAttribute("src");

  try {
    if (file.type === "video" || file.type === "audio") {
      video.loop = false;
      video.muted = false;
      video.volume = 1;
      video.src = file.url;
      // Un son seul : écran noir.
      showOnly(file.type === "video" ? video : null);
      await video.play();
      tapAudio().catch(() => {});
      checkAudioDecoded(mine);
    } else if (file.type === "image") {
      image.src = file.url;
      showOnly(image);
    } else if (file.slides) {
      const next =
        file.slides.kind === "pdf" ? await pdfSlides(mine) : imageSlides(file.slides.images);
      if (mine !== token) return;
      slides = next;
      await goTo(live.slide || 0);
    }
  } catch (error) {
    if (mine === token && !(error && error.name === "AbortError")) {
      api.reportMediaError(error && error.message ? error.message : String(error));
    }
  }
  sendState();
}

video.addEventListener("error", () => {
  if (file) api.reportMediaError("format non pris en charge");
});
video.addEventListener("ended", sendState);

window.addEventListener("resize", () => {
  if (slides && slides.reset) {
    slides.reset();
    goTo(index);
  }
});

// --- Télécommande ---------------------------------------------------------------------

api.onMediaCommand(({ action, value }) => {
  switch (action) {
    case "toggle":
      if (video.paused || video.ended) video.play().catch(() => {});
      else video.pause();
      break;
    case "seek-by":
      video.currentTime = Math.max(0, video.currentTime + value);
      break;
    case "seek-to":
      video.currentTime = value;
      break;
    case "volume":
      video.volume = Math.max(0, Math.min(1, value / 100));
      if (value > 0) video.muted = false;
      break;
    case "mute":
      video.muted = !video.muted;
      break;
    case "loop":
      video.loop = !!value;
      break;
    case "next":
      goTo(index + 1);
      return;
    case "prev":
      goTo(index - 1);
      return;
    case "goto":
      goTo(value);
      return;
  }
  sendState();
});

api.onSource(load);
window.watchSmoothness(video, api.sendProjectorStats);
api.getCurrent().then(load);
