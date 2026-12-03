// Capture vidéo d'une fenêtre ou d'un écran (identifiant fourni par
// desktopCapturer). Utilisé par l'aperçu et par la fenêtre de projection.
window.captureSource = async function captureSource(
  sourceId,
  { maxWidth, maxHeight, maxFrameRate }
) {
  // Au démarrage de la capture d'une fenêtre, Chromium la met au premier
  // plan (ce qui ferait changer de bureau virtuel) : on l'en empêche.
  const guard = sourceId.startsWith("window:") && window.diffusion.holdForeground;
  if (guard) await window.diffusion.holdForeground(true);
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: "desktop",
          chromeMediaSourceId: sourceId,
          maxWidth,
          maxHeight,
          maxFrameRate,
        },
      },
    });
  } finally {
    if (guard) window.diffusion.holdForeground(false);
  }
};

// Mesure de la fluidité d'une vidéo réellement affichée (écran de projection) :
// images affichées par seconde, images perdues et plus long arrêt sur image.
window.watchSmoothness = function watchSmoothness(video, send) {
  if (!video.requestVideoFrameCallback) return;
  let frames = 0;
  let maxGap = 0;
  let last = null;
  let since = performance.now();
  let dropped0 = null;
  // Cadence propre de la vidéo (fichier) : plus petit écart de position.
  let lastMedia = null;
  let mediaStep = Infinity;
  const onFrame = (now, meta) => {
    if (last !== null) maxGap = Math.max(maxGap, now - last);
    last = now;
    frames++;
    if (meta && typeof meta.mediaTime === "number" && video.currentSrc && !video.srcObject) {
      const step = lastMedia === null ? Infinity : meta.mediaTime - lastMedia;
      if (step > 0.005 && step < mediaStep) mediaStep = step;
      lastMedia = meta.mediaTime;
    }
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
  video.addEventListener("loadstart", () => {
    lastMedia = null;
    mediaStep = Infinity;
  });
  setInterval(() => {
    const now = performance.now();
    const quality = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    const dropped = quality ? quality.droppedVideoFrames : 0;
    const active = !video.hidden && !video.paused && (video.srcObject || video.currentSrc);
    if (active && dropped0 !== null) {
      send({
        fps: Math.round((frames * 1000) / (now - since)),
        dropped: Math.max(0, dropped - dropped0),
        maxGapMs: Math.round(maxGap),
        sourceFps: isFinite(mediaStep) ? Math.round(1 / mediaStep) : null,
        visibility: document.visibilityState,
        focus: document.hasFocus(),
        size: video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : null,
      });
    }
    dropped0 = dropped;
    frames = 0;
    maxGap = 0;
    since = now;
    if (last !== null && now - last > 2000) last = null;
  }, 2000);
};

window.stopStream = function stopStream(stream) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
};
