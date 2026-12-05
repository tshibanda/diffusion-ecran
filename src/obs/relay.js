// Fenêtre cachée qui fabrique les flux pour OBS. Elle capture ce qui est
// diffusé, le compose (cadrage et zone recadrée compris) à 60 images par
// seconde et :
//  - envoie des images JPEG (flux MJPEG, sans son) ;
//  - enregistre image + son (H.264 en MP4, ou VP8 en WebM) pour le flux avec
//    son, un enregistreur par client OBS (chacun démarre sur une image clé).
const api = window.diffusion;
const RELAY_BASE = document.currentScript ? document.currentScript.src : location.href;
// Horloge du flux (µs).
const clockUs = () => performance.now() * 1000;
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });

const FPS = 60;
const IDLE_INTERVAL_MS = 1000; // MJPEG seul, rien à diffuser : une image par seconde
const JPEG_QUALITY = 0.9;
const TIMESLICE_MS = 100;
const AUDIO_BITRATE = 192_000;
// Débit vidéo : local à l'ordinateur, on peut être généreux.
const VIDEO_BITRATE = { 1080: 20_000_000, 720: 10_000_000 };
// Une image clé (et donc un nouveau bloc) toutes les 0,5 s : un lecteur ne
// peut lire un bloc qu'une fois complet, c'est ce qui fixe le retard du flux.
const KEYFRAME_INTERVAL_MS = 500;
// H.264 : encodé par la carte graphique quand elle le permet (Windows, Mac).
const FORMATS = {
  mp4: "video/mp4;codecs=avc1.64002A,opus",
  webm: "video/webm;codecs=vp8,opus",
};

let source = null; // { sourceId, fit, crop } ou null
let clients = { mjpeg: 0, webm: 0, direct: 0, directVp8: 0 };
const totalClients = () => clients.mjpeg + clients.webm + clients.direct + clients.directVp8;

ctx.imageSmoothingEnabled = true;
ctx.imageSmoothingQuality = "high";

// --- Capture -------------------------------------------------------------------
// Les images sont lues directement sur la piste capturée (sans passer par un
// lecteur vidéo, presque jamais repeint dans une fenêtre cachée).

let stream = null;
let captureKey = null;
let token = 0;
let latest = null; // dernière image reçue (VideoFrame)
let latestIsNew = false;
// Écart entre l'horloge de la capture et celle du flux (performance.now, µs).
let sourceOffset = null;

function setLatest(frame) {
  if (latest) latest.close();
  latest = frame;
  latestIsNew = !!frame;
}

function stopCapture() {
  token++;
  sourceOffset = null;
  resetSmooth();
  stopFileVideo();
  window.stopStream(stream);
  stream = null;
  captureKey = null;
  setLatest(null);
}

// Taille de capture : celle de la sortie, agrandie pour une zone recadrée
// (la partie gardée reste nette une fois mise en plein cadre).
function captureSize() {
  const c = (source && source.crop) || { w: 1, h: 1 };
  return {
    maxWidth: Math.min(3840, Math.round(canvas.width / Math.max(c.w, 0.05))),
    maxHeight: Math.min(2160, Math.round(canvas.height / Math.max(c.h, 0.05))),
  };
}

// Capture seulement si OBS regarde et qu'il y a quelque chose à diffuser.
// --- Vidéo d'un fichier -------------------------------------------------------------
// Lue ici même, sans le son, calée sur l'écran de projection (sa position est
// reçue 4 fois par seconde). Les images sont lues sur la piste de la vidéo,
// comme pour une capture.
let fileVideo = null;

// Décodage direct du fichier par le processeur (obs/file-decoder.mjs) : ni
// lecteur vidéo ni carte graphique, celle-ci reste à l'écran de projection
// (la lecture cachée par la carte graphique y faisait perdre des images).
let fileDecoder = null;
let fileTimer = null;
let fileAnchor = null;
let fileEmittedAt = -Infinity;
let fileShownAt = null; // position de la dernière image envoyée (diagnostic)

function stopFileDecoder() {
  clearTimeout(fileTimer);
  fileTimer = null;
  fileAnchor = null;
  fileEmittedAt = -Infinity;
  if (fileDecoder) fileDecoder.close();
  fileDecoder = null;
}

async function openDecodedFile(mine) {
  const { openFileDecoder } = await import(new URL("file-decoder.mjs", RELAY_BASE).href);
  // Chaque lecture nomme le fichier voulu : après un changement de fichier,
  // jamais de morceaux du nouveau mélangés à l'ancien.
  const path = source.filePath;
  const decoder = await openFileDecoder(async (offset, length) => {
    const data = await api.readRelayFile(path, offset, length);
    if (mine !== token) throw new Error("fichier changé");
    if (data === null) throw new Error("fichier plus diffusé");
    return data;
  });
  if (mine !== token) {
    decoder.close();
    return false;
  }
  fileDecoder = decoder;
  const tick = () => {
    if (mine !== token || fileDecoder !== decoder) return;
    fileTimer = setTimeout(tick, 4);
    // Position de l'écran de projection, pour CE fichier seulement.
    if (!lastMedia || lastMedia.path !== path || totalClients() === 0) return;
    const targetUs = mediaTarget(lastMedia) * 1e6;
    const frame = decoder.frameAt(targetUs / 1e6);
    if (!frame) return;
    const clock = clockUs();
    // Encore en retard sur l'écran de projection (rattrapage juste après le
    // lancement ou un saut) : ces images-là ne partent pas. Envoyées, elles
    // se tassaient à 1 ms d'écart puis laissaient un trou ; OBS ne
    // reconnaissait plus la cadence et attendait ~4 s avant d'afficher.
    if (frame.timestamp < targetUs - 100_000 && clock - fileEmittedAt < 250_000) {
      frame.close();
      return;
    }
    // Horodatage = position de l'image dans la vidéo, placée sur l'horloge du
    // flux d'après la position de l'écran de projection (régulier, sans à-coup).
    const wanted = clock - targetUs;
    if (fileAnchor === null || Math.abs(wanted - fileAnchor) > 300_000) fileAnchor = wanted;
    else fileAnchor += (wanted - fileAnchor) * 0.02;
    fileEmittedAt = clock;
    fileShownAt = frame.timestamp / 1e6;
    const out = new VideoFrame(frame, { timestamp: Math.round(frame.timestamp + fileAnchor) });
    frame.close();
    setLatest(out);
    onSourceFrame();
  };
  tick();
  return true;
}

function stopFileVideo() {
  stopFileDecoder();
  if (!fileVideo) return;
  fileVideo.pause();
  fileVideo.removeAttribute("src");
  fileVideo.load();
  fileVideo = null;
}

async function openFileVideo(url) {
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = url;
  fileVideo = v;
  if (lastMedia && !lastMedia.paused && lastMedia.path === (source && source.filePath)) {
    v.currentTime = mediaTarget(lastMedia);
  }
  await v.play().catch(() => {});
  return v.captureStream();
}

let lastMedia = null;
let seekLead = 0.15;
let afterSeek = false;
const mediaTarget = (m) => m.time + (m.paused || !m.at ? 0 : Math.max(0, Date.now() - m.at) / 1000);

api.onRelayMedia((m) => {
  if (m.type !== "media") return;
  lastMedia = m;
  if (fileDecoder) return; // le décodage direct suit lastMedia de lui-même
  if (!source || m.path !== source.filePath) return; // état d'un autre fichier
  const v = fileVideo;
  if (!v || v.readyState < 1) return;
  v.loop = !!m.loop;
  if (m.paused || m.ended) {
    if (!v.paused) v.pause();
    if (Math.abs(v.currentTime - m.time) > 0.05) v.currentTime = m.time;
    return;
  }
  const diff = mediaTarget(m) - v.currentTime;
  if (Math.abs(diff) > 0.3) {
    // Saut : on vise un peu plus loin, le temps que la vidéo s'y place
    // (avance apprise d'un saut à l'autre).
    v.currentTime = mediaTarget(m) + seekLead;
    v.playbackRate = 1;
    afterSeek = true;
  } else {
    if (afterSeek && !v.seeking) {
      seekLead = Math.max(0, Math.min(1, seekLead + diff));
      afterSeek = false;
    }
    // Petit écart : rattrapé en douceur (±2 %), sans saut d'image.
    v.playbackRate = Math.abs(diff) < 0.015 ? 1 : 1 + Math.max(-0.02, Math.min(0.02, diff * 0.2));
  }
  if (v.paused) v.play().catch(() => {});
});

async function syncCapture() {
  const size = captureSize();
  const sourceKey = source ? source.sourceId || `fichier:${source.fileVideo}` : null;
  const wanted = totalClients() > 0 && source ? `${sourceKey}|${size.maxWidth}x${size.maxHeight}` : null;
  if (wanted === captureKey) return;
  stopCapture();
  if (!wanted) return;
  const mine = token;
  captureKey = wanted;
  if (source.fileVideo && source.filePath) {
    try {
      if (await openDecodedFile(mine)) return;
    } catch {
      // Format non pris en charge par le décodage direct : lecteur vidéo.
      // (Sauf si le fichier vient de changer : la nouvelle source arrive.)
      await new Promise((r) => setTimeout(r, 300));
    }
    if (mine !== token) return;
  }
  try {
    const next = source.fileVideo
      ? await openFileVideo(source.fileVideo)
      : await window.captureSource(source.sourceId, { ...size, maxFrameRate: FPS });
    if (mine !== token) return window.stopStream(next);
    stream = next;
    const [track] = next.getVideoTracks();
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done || mine !== token) {
        if (value) value.close();
        break;
      }
      setLatest(value);
      onSourceFrame();
    }
  } catch {
    if (mine === token) captureKey = null;
  }
}

// --- Composition ---------------------------------------------------------------

function draw() {
  const W = canvas.width;
  const H = canvas.height;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (!source || !latest) return;
  const vw = latest.displayWidth;
  const vh = latest.displayHeight;
  if (!vw || !vh) return;
  const c = source.crop || { x: 0, y: 0, w: 1, h: 1 };
  const sx = c.x * vw;
  const sy = c.y * vh;
  const sw = c.w * vw;
  const sh = c.h * vh;
  let dw = W;
  let dh = H;
  if (source.fit !== "fill") {
    const pick = source.fit === "cover" ? Math.max : Math.min;
    const scale = pick(W / sw, H / sh);
    dw = sw * scale;
    dh = sh * scale;
  }
  ctx.drawImage(latest, sx, sy, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

// --- Image seule (MJPEG) -------------------------------------------------------

let jpegBusy = false;
let lastJpeg = 0;

function pushJpeg(now) {
  // Une image à la fois ; si l'encodage est plus lent, on en saute.
  if (jpegBusy) return;
  const idle = !(source && latest);
  if (idle && now - lastJpeg < IDLE_INTERVAL_MS) return;
  jpegBusy = true;
  lastJpeg = now;
  canvas.toBlob(
    async (blob) => {
      if (blob && clients.mjpeg > 0) api.sendRelayFrame(await blob.arrayBuffer());
      jpegBusy = false;
    },
    "image/jpeg",
    JPEG_QUALITY
  );
}

// --- Image + son (MP4 / WebM) ----------------------------------------------------

const videoTrack = new MediaStreamTrackGenerator({ kind: "video" });
// Vidéo en mouvement : l'encodeur garde la fluidité plutôt que la définition.
videoTrack.contentHint = "motion";
const videoWriter = videoTrack.writable.getWriter();
let writing = false;

function pushVideoFrame(timestamp) {
  if (writing) return; // l'image précédente n'est pas encore prise : on saute
  writing = true;
  const frame = new VideoFrame(canvas, { timestamp });
  videoWriter
    .write(frame)
    .catch(() => frame.close())
    .finally(() => (writing = false));
}

// --- Cadence : celle de la source, image par image -------------------------------
// Chaque image capturée est envoyée dès son arrivée, avec son horodatage réel
// (celui de son affichage par le système) : le rythme d'origine est conservé
// tel quel. (Un recalage sur une grille fixe transformait les petites
// variations d'arrivée en saccades : 17, 33 ou 50 ms au lieu de 33 ms.)

// Image immobile : renvoyée de temps en temps pour que le flux continue.
const REPEAT_MS = 100;
const SOURCE_WAIT_MS = 2000;
let sourceChangedAt = -Infinity;
const IDLE_TICK_MS = 20;
let lastOutTs = 0; // dernier horodatage envoyé (µs, horloge du flux)
let lastEmitWall = -Infinity;

function emit(timestamp, now) {
  // Toujours croissant (au moins 1 ms d'écart), même après un changement de source.
  const ts = Math.max(timestamp, lastOutTs + 1000, prerollAfter + 1000);
  lastOutTs = ts;
  lastEmitWall = now;
  recordStats(now);
  if (clients.webm > 0) pushVideoFrame(ts);
  if (clients.direct + clients.directVp8 > 0) encodeDirect(ts);
  if (clients.mjpeg > 0) pushJpeg(now);
}

// Lissage des horodatages : la capture de Windows relève les images sur une
// minuterie peu précise (pas de 15,6 ms), d'où des écarts de 17, 31 ou 47 ms
// pour une vidéo régulière à 30 ou 60 images/s. OBS les affiche tels quels :
// à-coups. On estime le rythme réel de la source et on place chaque image sur
// ce rythme (sans dériver : on suit doucement l'horloge réelle).
const smooth = { raw: null, out: null, gaps: [] };

function resetSmooth() {
  smooth.raw = null;
  smooth.out = null;
  smooth.gaps = [];
}

const CADENCES = [24, 25, 30, 50, 60];

function sourcePeriod() {
  if (smooth.gaps.length < 10) return null;
  const mean = smooth.gaps.reduce((x, y) => x + y, 0) / smooth.gaps.length;
  for (const fps of CADENCES) {
    const p = 1_000_000 / fps;
    if (Math.abs(mean - p) < p * 0.06) return p;
  }
  return null;
}

function smoothTimestamp(raw) {
  if (smooth.raw === null || raw <= smooth.raw || raw - smooth.raw > 500_000) {
    smooth.raw = raw;
    smooth.out = raw;
    return raw;
  }
  const gap = raw - smooth.raw;
  smooth.raw = raw;
  smooth.gaps.push(gap);
  if (smooth.gaps.length > 60) smooth.gaps.shift();
  // Rythme de la source : la cadence usuelle (24, 25, 30, 50 ou 60 images/s)
  // la plus proche de l'écart moyen récent. Aucune ne convient (source
  // irrégulière, images manquées) : on garde l'horloge réelle.
  const period = sourcePeriod();
  if (!period) {
    smooth.out = raw;
    return raw;
  }
  const steps = Math.max(1, Math.round((raw - smooth.out) / period));
  let out = smooth.out + steps * period;
  const error = raw - out;
  // Trop loin de l'horloge réelle (saut, source irrégulière) : on la reprend.
  if (Math.abs(error) > period * 0.75) out = raw;
  else out += error * 0.05;
  smooth.out = out;
  return out;
}

// Fichier vidéo décodé par le processeur (obs/file-decoder.mjs), au format
// 16:9 : l'image décodée part telle quelle à l'encodeur, lui aussi sur le
// processeur. Ni dessin ni encodage par la carte graphique : elle reste
// entièrement à l'écran de projection (OBS connecté = écran 2 qui ramait).
const CPU_SIZE = { width: 1280, height: 720 };
let cpuMode = false;
function cpuDirect() {
  // Sans image (coupure de la diffusion, changement de fichier) : on garde
  // le mode en cours. Changer d'encodeur à chaque coupure changeait le format
  // H.264 en plein flux : OBS réinitialisait son décodeur (et le son était
  // suspendu jusqu'à l'image clé suivante).
  if (!latest || !latest.displayHeight) return cpuMode;
  cpuMode = !!fileDecoder && Math.abs(latest.displayWidth / latest.displayHeight - 16 / 9) < 0.02;
  return cpuMode;
}
// Le dessin sur la toile ne sert qu'aux flux MJPEG et MP4 dans ce cas (et au
// noir d'une coupure, qui passe alors par la toile).
const needCanvas = () => !latest || !cpuDirect() || clients.mjpeg > 0 || clients.webm > 0;

function onSourceFrame() {
  if (totalClients() === 0 || !latest) return;
  const now = performance.now();
  // Fichier décodé : ses images sont déjà sur l'horloge du flux (et un écart
  // relevé sur une image en retard décalerait tout le fichier d'autant).
  if (sourceOffset === null) sourceOffset = fileDecoder ? 0 : now * 1000 - latest.timestamp;
  if (needCanvas()) draw();
  latestIsNew = false;
  emit(smoothTimestamp(latest.timestamp + sourceOffset), now);
}

let idleTimer = null;

function idleTick() {
  if (totalClients() === 0) {
    clearInterval(idleTimer);
    idleTimer = null;
    return;
  }
  const now = performance.now();
  // Changement de source (autre vidéo…) : rien n'est renvoyé tant que sa
  // première image n'est pas là. Sinon le flux répétait une vieille image de
  // la source précédente (OBS montrait la 1re vidéo revenir en arrière avant
  // la 2e) et l'encodeur changeait de réglages pour rien, ce qui retardait
  // encore la nouvelle vidéo. OBS garde la dernière image affichée.
  if (!latest && source && now - sourceChangedAt < SOURCE_WAIT_MS) return;
  // Cadrage ou zone changés sans nouvelle image : on redessine tout de suite.
  const relayout = latestIsNew && latest;
  if (!relayout && now - lastEmitWall < REPEAT_MS) return;
  if (needCanvas()) draw();
  latestIsNew = false;
  // Même horloge que les images capturées (performance.now) : pas de saut
  // d'horodatage quand la première vraie image arrive.
  const elapsed = Number.isFinite(lastEmitWall) ? Math.min(now - lastEmitWall, 1000) : 0;
  emit(lastOutTs ? lastOutTs + elapsed * 1000 : now * 1000, now);
}

function loop() {
  if (!idleTimer) idleTimer = setInterval(idleTick, IDLE_TICK_MS);
}

// --- Régularité du flux (affichée dans la régie) ------------------------------------

let statFrames = 0;
let statMaxGap = 0;
let statLast = null;
let statSince = performance.now();

function recordStats(now) {
  if (statLast !== null) statMaxGap = Math.max(statMaxGap, now - statLast);
  statLast = now;
  statFrames++;
}

setInterval(() => {
  const now = performance.now();
  const seconds = (now - statSince) / 1000;
  if (totalClients() > 0) {
    api.sendRelayStats({
      fps: Math.round(statFrames / seconds),
      maxGapMs: Math.round(statMaxGap),
      encoder: clients.direct + clients.directVp8 > 0 ? encoderKind : null,
      codec: encoderCodec,
      height: variants.main.cpu ? CPU_SIZE.height : canvas.height,
    });
  }
  statFrames = 0;
  statMaxGap = 0;
  statSince = now;
}, 2000);

// --- Son ---------------------------------------------------------------------------
// Toujours une piste son (silencieuse si besoin) : changer de source sonore ne
// coupe pas les enregistreurs en cours.

const audioContext = new AudioContext({ sampleRate: 48000 });
const audioOut = audioContext.createMediaStreamDestination();
const silence = audioContext.createConstantSource();
silence.offset.value = 0;
silence.connect(audioOut);
silence.start();

let audioStream = null;
let audioNode = null;
let audioToken = 0;

function stopAudio() {
  audioToken++;
  if (audioNode) audioNode.disconnect();
  audioNode = null;
  window.stopStream(audioStream);
  audioStream = null;
}

// Appelé par l'application (avec un « geste utilisateur », nécessaire à
// getDisplayMedia) ; c'est elle qui choisit la source sonore.
window.__relayAudio = async (enabled) => {
  stopAudio();
  if (!enabled) return false;
  const mine = audioToken;
  try {
    const captured = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    // Seul le son nous intéresse : l'image fournie avec est aussitôt arrêtée.
    captured.getVideoTracks().forEach((t) => t.stop());
    const [track] = captured.getAudioTracks();
    if (mine !== audioToken || !track) {
      window.stopStream(captured);
      return false;
    }
    audioStream = captured;
    audioNode = audioContext.createMediaStreamSource(new MediaStream([track]));
    audioNode.connect(audioOut);
    await audioContext.resume();
    return true;
  } catch {
    return false;
  }
};

// Son d'une seule fenêtre (Windows) : reçu en continu de l'application
// (voir son-fenetre.js) et joué dans le flux par pcm-worklet.js.
let pcmNode = null;
const PCM_PIPELINE_US = 100_000;
let pcmOn = false;
// Le lecteur de son est préparé dès l'ouverture de la fenêtre : chargé plus
// tard, pendant que les encodeurs du flux démarrent, son module pouvait ne
// jamais finir de se charger (son du flux muet).
audioContext.audioWorklet
  .addModule("pcm-worklet.js")
  .then(() => {
    pcmNode = new AudioWorkletNode(audioContext, "pcm-player", { outputChannelCount: [2] });
    if (pcmOn) pcmNode.connect(audioOut);
  })
  .catch(() => {});

function setPcmMode(on) {
  if (on === pcmOn) return;
  pcmOn = on;
  if (on) stopAudio();
  if (!pcmNode) return; // branché dès qu'il est prêt (voir ci-dessus)
  if (on) {
    pcmNode.connect(audioOut);
    audioContext.resume();
  } else {
    pcmNode.disconnect();
  }
}

api.onRelayPcmMode((on) => setPcmMode(on));

api.onRelayPcm((bytes) => {
  if (!pcmOn || !pcmNode) return;
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
  pcmNode.port.postMessage(samples, [samples.buffer]);
});

// --- Enregistreurs ------------------------------------------------------------------

const outStream = new MediaStream([videoTrack, ...audioOut.stream.getAudioTracks()]);
const recorders = new Map();

function startRecorder(id, format) {
  if (recorders.has(id)) return;
  const wanted = FORMATS[format] || FORMATS.mp4;
  const mimeType = MediaRecorder.isTypeSupported(wanted) ? wanted : FORMATS.webm;
  const recorder = new MediaRecorder(outStream, {
    mimeType,
    videoBitsPerSecond: VIDEO_BITRATE[canvas.height] || VIDEO_BITRATE[1080],
    audioBitsPerSecond: AUDIO_BITRATE,
    videoKeyFrameIntervalDuration: KEYFRAME_INTERVAL_MS,
  });
  recorder.ondataavailable = async (event) => {
    if (event.data && event.data.size > 0 && recorders.get(id) === recorder) {
      api.sendRelayChunk(id, await event.data.arrayBuffer());
    }
  };
  recorders.set(id, recorder);
  audioContext.resume();
  recorder.start(TIMESLICE_MS);
}

function stopRecorder(id) {
  const recorder = recorders.get(id);
  recorders.delete(id);
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

// --- Flux direct pour la page d'OBS (WebCodecs) ----------------------------------------
// Chaque image est encodée tout de suite (H.264 par la carte graphique quand
// c'est possible, sinon VP8) et envoyée telle quelle ; la page la décode et
// l'affiche aussitôt, à son rythme. Pas de mise en mémoire tampon par blocs
// (MSE), qui fait sauter des images en direct. Le son suit le même chemin (Opus).

// Images clés (lourdes, plus longues à encoder et à transmettre) : une à
// chaque nouveau client OBS, sinon seulement toutes les 10 s par sécurité.
const DIRECT_KEYFRAME_MS = 10_000;
// Deux versions possibles de l'image :
//  - « main » : H.264 si possible (encodé par la carte graphique), sinon VP8 ;
//    c'est aussi celle du flux MPEG-TS ;
//  - « vp8 » : pour un navigateur qui ne sait pas décoder le H.264 (c'est le
//    cas de certaines versions du navigateur intégré d'OBS).
// Chacune n'est encodée que si un client la demande.
// H.264 : plusieurs profils, car la carte graphique n'en accepte souvent qu'une
// partie (le flux /live.ts d'OBS exige du H.264).
const H264 = ["avc1.64002A", "avc1.640028", "avc1.4D402A", "avc1.4D4028", "avc1.42002A", "avc1.420028"];
const VARIANT_CODECS = { main: [...H264, "vp8"], vp8: ["vp8"] };
const variants = {
  main: { encoder: null, size: null, needKey: true, lastKey: 0, starting: null },
  vp8: { encoder: null, size: null, needKey: true, lastKey: 0, starting: null },
};
// Encodage par le processeur (pas de carte graphique disponible) : limité à
// 30 images/s, sinon il accapare l'ordinateur et tout saccade, y compris
// l'écran de projection.
const SOFTWARE_MIN_GAP_US = 30_000;
let encoderKind = null; // "hardware" ou "software", affiché dans la régie
const activeVariants = () =>
  ["main", "vp8"].filter((v) => (v === "main" ? clients.direct : clients.directVp8) > 0);

// D'abord par la carte graphique (tous les profils H.264, en temps réel puis
// en mode qualité, à 60 puis 30 images/s), sinon par le processeur à 30 i/s.
async function findEncoderConfig(name, base, { cpuOnly = false } = {}) {
  const hardware = [];
  for (const latencyMode of ["realtime", "quality"]) {
    for (const framerate of [FPS, 30]) hardware.push({ latencyMode, framerate, hardwareAcceleration: "prefer-hardware" });
  }
  const software = cpuOnly
    ? [{ hardwareAcceleration: "prefer-software" }, { hardwareAcceleration: "no-preference" }]
    : [{ framerate: 30, bitrate: Math.round(base.bitrate / 2), hardwareAcceleration: "no-preference" }];
  // Le H.264 passe avant le VP8, même par le processeur : /live.ts l'exige.
  const families = name === "main" ? [H264, ["vp8"]] : [["vp8"]];
  for (const codecs of families) {
    for (const mode of cpuOnly ? software : [...hardware, ...software]) {
      for (const codec of codecs) {
        const config = { ...base, ...mode, codec, ...(codec.startsWith("avc1") ? { avc: { format: "annexb" } } : {}) };
        try {
          if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
        } catch {
          // Essai suivant.
        }
      }
    }
  }
  return null;
}

// Dès l'ouverture : si seul le processeur peut encoder, le flux est préparé
// en 720p d'emblée (pas de redémarrage au lancement d'une vidéo).
let softwareOnly = false;
findEncoderConfig("main", { width: 1920, height: 1080, bitrate: VIDEO_BITRATE[1080], framerate: FPS, latencyMode: "realtime" })
  .then((config) => {
    softwareOnly = !config || config.hardwareAcceleration !== "prefer-hardware";
    if (softwareOnly) setCanvasHeight(720);
  })
  .catch(() => {});

let encoderCodec = null;

const encoderSizeKey = () =>
  cpuDirect() ? `cpu-${CPU_SIZE.width}x${CPU_SIZE.height}` : `${canvas.width}x${canvas.height}`;

async function ensureVideoEncoder(name) {
  const state = variants[name];
  const size = encoderSizeKey();
  if (state.encoder && state.encoder.state === "configured" && state.size === size) return;
  if (state.encoder && state.encoder.state !== "closed") state.encoder.close();
  state.encoder = null;
  const cpu = size.startsWith("cpu-");
  const dims = cpu ? CPU_SIZE : { width: canvas.width, height: canvas.height };
  const base = {
    ...dims,
    bitrate: VIDEO_BITRATE[dims.height] || VIDEO_BITRATE[1080],
    framerate: FPS,
    latencyMode: "realtime",
  };
  const config = await findEncoderConfig(name, base, { cpuOnly: cpu });
  if (!config) return;
  state.software = config.hardwareAcceleration !== "prefer-hardware";
  state.cpu = cpu;
  state.lastEncTs = -Infinity;
  if (name === "main" || !encoderKind) encoderKind = cpu ? "cpu" : state.software ? "software" : "hardware";
  encoderCodec = config.codec;
  // Encodage par le processeur : en 720p (2,25 fois moins de calcul qu'en
  // 1080p), sinon il prend l'ordinateur à la lecture et tout saccade.
  if (!cpu && state.software && canvas.height > 720) {
    setCanvasHeight(720);
    return;
  }
  const encoder = new VideoEncoder({
    output: (chunk) => sendDirectChunk("video", chunk, name),
    error: () => {
      if (state.encoder === encoder) state.encoder = null;
    },
  });
  encoder.configure(config);
  state.encoder = encoder;
  state.size = size;
  state.needKey = true;
  api.sendDirect({
    kind: "video-config",
    variant: name,
    config: { codec: config.codec, width: config.width, height: config.height },
  });
}

const PREROLL_FRAMES = 24;
// Fin de l'envoi groupé : les images suivantes passent après.
let prerollAfter = 0;

function encodeDirect(timestamp) {
  const names = activeVariants();
  if (!names.length) return;
  let frame = null;
  const now = performance.now();
  for (const name of names) {
    const state = variants[name];
    const sizeChanged = state.size !== encoderSizeKey();
    if (!state.encoder || state.encoder.state !== "configured" || sizeChanged) {
      if (!state.starting) state.starting = ensureVideoEncoder(name).finally(() => (state.starting = null));
      continue;
    }
    // Encodeur en retard : on saute l'image plutôt que d'accumuler du retard.
    if (state.encoder.encodeQueueSize > 4) continue;
    const keyFrame = state.needKey || now - state.lastKey >= DIRECT_KEYFRAME_MS;
    if (capped(state) && !keyFrame && timestamp - state.lastEncTs < SOFTWARE_MIN_GAP_US) continue;
    state.lastEncTs = timestamp;
    if (keyFrame) {
      state.needKey = false;
      state.lastKey = now;
    }
    if (!frame) frame = state.cpu && latest ? new VideoFrame(latest, { timestamp }) : new VideoFrame(canvas, { timestamp });
    state.encoder.encode(frame, { keyFrame });
    if (keyFrame && state.preroll) {
      state.preroll = false;
      prerollAfter = Math.max(prerollAfter, timestamp + PREROLL_FRAMES * 1000);
      // Connexion d'OBS (/live.ts) : FFmpeg ne commence à jouer qu'après avoir
      // vu ~20 images, et tout ce qu'il a lu entre-temps reste ensuite du
      // retard (la Source média joue au rythme réel, sans jamais rattraper) :
      // 0,7 s sur une vidéo à 30 i/s, 2 s sur une image fixe ou un noir.
      // Ces images lui sont donc envoyées d'un coup, la même image répétée à
      // 1 ms d'écart : OBS démarre aussitôt, sans retard sur l'écran.
      for (let i = 1; i <= PREROLL_FRAMES; i++) {
        const copy = new VideoFrame(frame, { timestamp: timestamp + i * 1000 });
        state.encoder.encode(copy, { keyFrame: false });
        copy.close();
      }
    }
  }
  if (frame) frame.close();
}

function closeVariant(name) {
  const state = variants[name];
  if (state.encoder && state.encoder.state !== "closed") state.encoder.close();
  state.encoder = null;
  state.size = null;
}

// Le son et l'image doivent partager la même horloge (celle de l'image :
// performance.now, en µs) pour rester synchronisés dans le flux MPEG-TS.
let audioClockOffset = null;

let lastAudioTs = null;
function sendDirectChunk(kind, chunk, variant) {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  let timestamp = chunk.timestamp;
  if (kind === "audio") {
    if (audioClockOffset === null) audioClockOffset = performance.now() * 1000 - chunk.timestamp;
    timestamp += audioClockOffset;
    // Son reçu morceau par morceau (fichier, fenêtre) : il arrive environ
    // 100 ms après avoir été joué (morceaux de 20 ms, réserve de 80 ms).
    // On le recale sur l'image, sinon il est en retard dans OBS.
    if (pcmOn) timestamp -= PCM_PIPELINE_US;
    // Ce recalage s'active au début de chaque fichier : les premiers
    // morceaux reculeraient alors de 80 ms sur les précédents (OBS rejouait
    // ou recalait un bout de son). Le son ne recule jamais : ils sont sautés.
    if (lastAudioTs !== null && timestamp < lastAudioTs + (chunk.duration || 20_000) - 1000) return;
    lastAudioTs = timestamp;
  }
  api.sendDirect({ kind, variant, key: chunk.type === "key", timestamp, data });
}

let audioEncoder = null;
let audioEncoderToken = 0;

async function startAudioEncoder() {
  if (audioEncoder) return;
  const mine = ++audioEncoderToken;
  const config = { codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: AUDIO_BITRATE };
  const encoder = new AudioEncoder({ output: (chunk) => sendDirectChunk("audio", chunk), error: () => {} });
  encoder.configure(config);
  audioEncoder = encoder;
  api.sendDirect({ kind: "audio-config", config: { codec: "opus", sampleRate: 48000, numberOfChannels: 2 } });
  const track = audioOut.stream.getAudioTracks()[0].clone();
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  audioContext.resume();
  for (;;) {
    const { value, done } = await reader.read();
    if (done || mine !== audioEncoderToken) {
      if (value) value.close();
      break;
    }
    if (encoder.state === "configured") encoder.encode(value);
    value.close();
  }
  track.stop();
}

function stopDirect() {
  audioEncoderToken++;
  audioClockOffset = null;
  lastAudioTs = null;
  if (audioEncoder && audioEncoder.state !== "closed") audioEncoder.close();
  audioEncoder = null;
  closeVariant("main");
  closeVariant("vp8");
}

// Nouveau client OBS : il doit commencer par une image clé.
api.onRelayKeyframe((request) => {
  const { variant, preroll } = typeof request === "object" && request ? request : { variant: request };
  for (const name of variant ? [variant] : ["main", "vp8"]) {
    variants[name].needKey = true;
    if (preroll) variants[name].preroll = true;
  }
});

// --- Messages de l'application --------------------------------------------------------

// Qualité du flux : 1080p (par défaut) ou 720p, plus léger pour l'ordinateur.
let requestedHeight = 1080;

function setCanvasHeight(h) {
  if (canvas.height === h) return;
  canvas.width = Math.round((h * 16) / 9);
  canvas.height = h;
  ctx.imageSmoothingQuality = "high";
  latestIsNew = true;
  // La capture repart à la bonne taille (les clients OBS se reconnectent).
  stopCapture();
  syncCapture();
}

api.onRelayQuality((height) => {
  requestedHeight = height === 720 ? 720 : 1080;
  // Encodage par le processeur : on reste en 720p.
  applyHeight();
});

// Allègement demandé par l'application (l'écran de projection perdait des
// images). Avec un encodage par la carte graphique, le flux ne coûte presque
// rien : il garde sa qualité. Le processeur, lui, reste en 720p / 30 i/s.
let light = false;
// Le décodage direct (720p, processeur) garde ses 60 images/s.
const capped = (state) => state.software && !state.cpu;

function applyHeight() {
  const software = softwareOnly || variants.main.software || variants.vp8.software;
  setCanvasHeight(software ? 720 : requestedHeight);
}

api.onRelayLight((on) => {
  light = !!on;
  applyHeight();
});

api.onRelaySource((next) => {
  source = next;
  sourceChangedAt = performance.now();
  latestIsNew = true;
  syncCapture();
});

api.onRelayClients((count) => {
  clients = { mjpeg: 0, webm: 0, direct: 0, directVp8: 0, ...count };
  if (clients.direct + clients.directVp8 > 0) {
    startAudioEncoder();
    if (!clients.direct) closeVariant("main");
    if (!clients.directVp8) closeVariant("vp8");
  } else {
    stopDirect();
  }
  syncCapture();
  if (totalClients() > 0) loop();
});

api.onRelayRecorder(({ id, start, format }) => (start ? startRecorder(id, format) : stopRecorder(id)));
