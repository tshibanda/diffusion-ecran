// Décodage d'un fichier vidéo (MP4, MOV) pour le flux OBS, par le
// processeur, sans lecteur vidéo ni carte graphique : la carte graphique
// reste entièrement à l'écran de projection.
//
// Le fichier est lu par morceaux (via l'application), découpé en images
// encodées (mp4box), décodé (WebCodecs, logiciel) un peu en avance, et chaque
// image est rendue à l'heure demandée par frameAt(position en secondes).
import {
  createFile,
  DataStream,
  Endianness,
  MP4BoxBuffer,
} from "../../node_modules/mp4box/dist/mp4box.all.mjs";

const CHUNK = 1024 * 1024;
const AHEAD = 24; // images décodées d'avance (0,4 s à 60 i/s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Description du codec (avcC, hvcC…) attendue par VideoDecoder.
function codecDescription(file, track) {
  const trak = file.getTrackById(track.id);
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8); // sans l'en-tête de la boîte
    }
  }
  return undefined;
}

async function decoderConfig(file, track) {
  const base = {
    codec: track.codec.startsWith("vp08") ? "vp8" : track.codec,
    codedWidth: track.video.width,
    codedHeight: track.video.height,
    description: codecDescription(file, track),
    optimizeForLatency: false,
  };
  for (const hardwareAcceleration of ["prefer-software", "no-preference"]) {
    const config = { ...base, hardwareAcceleration };
    try {
      if ((await VideoDecoder.isConfigSupported(config)).supported) return config;
    } catch {
      // Essai suivant.
    }
  }
  return null;
}

// readChunk(offset, length) -> Uint8Array (vide en fin de fichier).
export async function openFileDecoder(readChunk) {
  let file = createFile();
  const initBuffers = []; // [octets, position] : de quoi reconstruire le découpeur
  let info = null;
  let failure = null;
  file.onReady = (movie) => (info = movie);
  file.onError = (_module, message) => (failure = message);

  // Repère ftyp et moov parmi les boîtes principales (le moov est souvent à
  // la fin du fichier) : seules celles-ci sont lues pour commencer.
  let pos = 0;
  while (!info && !failure) {
    const head = await readChunk(pos, 16);
    if (!head || head.byteLength < 8) break;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = view.getUint32(0);
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    if (size === 1) size = Number(view.getBigUint64(8));
    if (size < 8) break;
    if (type === "ftyp" || type === "moov") {
      const box = await readChunk(pos, size);
      if (!box || box.byteLength < size) break;
      initBuffers.push([box.slice(), pos]);
      file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(box.slice().buffer, pos));
    } else {
      initBuffers.push([head.slice(0, Math.min(16, size)), pos]);
      // Autre boîte (les images, « mdat ») : son en-tête suffit pour la sauter.
      file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(head.slice(0, Math.min(16, size)).buffer, pos));
    }
    pos += size;
  }
  if (!info) throw new Error(failure || "fichier illisible");
  const track = info.videoTracks[0];
  if (!track) throw new Error("pas d'image dans ce fichier");
  const config = await decoderConfig(file, track);
  if (!config) throw new Error(`format d'image non pris en charge (${track.codec})`);

  const frames = []; // images décodées, dans l'ordre d'affichage
  let decoder = null;
  let generation = 0;
  let readPos = 0;
  let ended = false;
  let closed = false;
  let lastAsked = 0;
  // Après un saut, le décodage repart de l'image clé précédente : on le
  // laisse rattraper la position voulue avant de juger qu'il est trop loin.
  let catchUpUntil = 0;

  function newDecoder() {
    if (decoder && decoder.state !== "closed") decoder.close();
    const mine = generation;
    decoder = new VideoDecoder({
      output: (frame) => {
        if (mine !== generation || closed) return frame.close();
        frames.push(frame);
      },
      error: () => {},
    });
    decoder.configure(config);
  }

  const onSamples = (id, _user, samples) => {
    for (const s of samples) {
      if (decoder && decoder.state === "configured") {
        decoder.decode(
          new EncodedVideoChunk({
            type: s.is_sync ? "key" : "delta",
            timestamp: Math.round((s.cts * 1e6) / s.timescale),
            duration: Math.round((s.duration * 1e6) / s.timescale),
            data: s.data,
          })
        );
      }
      file.releaseUsedSamples(id, s.number + 1);
    }
  };

  // Découpeur neuf (après un saut : l'ancien garde ce qu'il a déjà lu et ne
  // revient pas en arrière).
  function rebuild() {
    if (file) file.stop();
    file = createFile();
    for (const [bytes, at] of initBuffers) file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes.slice().buffer, at));
    file.onSamples = onSamples;
    file.setExtractionOptions(track.id, null, { nbSamples: 8 });
  }

  // Repart d'une image clé à la position voulue.
  function seek(seconds) {
    generation++;
    for (const f of frames.splice(0)) f.close();
    newDecoder();
    rebuild();
    const { offset } = file.seek(Math.max(0, seconds), true);
    readPos = offset;
    ended = false;
    catchUpUntil = performance.now() + 3000;
    file.start();
  }

  seek(0);

  // Lecture du fichier, juste assez en avance.
  (async () => {
    while (!closed) {
      if (ended || frames.length + decoder.decodeQueueSize >= AHEAD) {
        await sleep(4);
        continue;
      }
      const mine = generation;
      const at = readPos;
      let data = null;
      try {
        data = await readChunk(at, CHUNK);
      } catch {
        closed = true; // fichier changé ou retiré : ce décodeur s'arrête
        break;
      }
      if (closed || mine !== generation) continue;
      if (!data || data.byteLength === 0) {
        ended = true;
        decoder.flush().catch(() => {});
        continue;
      }
      const next = file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(data.slice().buffer, at));
      readPos = next > at ? next : at + data.byteLength;
    }
  })();

  return {
    width: track.video.width,
    height: track.video.height,
    // Image à afficher à cette position (secondes), ou null si pas encore là.
    frameAt(seconds) {
      const us = seconds * 1e6;
      const ahead = frames.length ? frames[frames.length - 1].timestamp : null;
      const first = frames.length ? frames[0].timestamp : null;
      // Saut en arrière, ou trop loin devant ce qui est décodé : on s'y place.
      const jumpedBack = seconds < lastAsked - 0.25;
      if (ahead !== null && ahead >= us - 50_000) catchUpUntil = 0;
      const tooFar = ahead !== null && us > ahead + 1e6 && performance.now() > catchUpUntil;
      const behind = first !== null && us < first - 250_000;
      lastAsked = seconds;
      if (jumpedBack || tooFar || behind) {
        seek(seconds);
        return null;
      }
      let chosen = null;
      while (frames.length && frames[0].timestamp <= us + 2000) {
        if (chosen) chosen.close();
        chosen = frames.shift();
      }
      return chosen;
    },
    seek,
    close() {
      closed = true;
      generation++;
      for (const f of frames.splice(0)) f.close();
      if (decoder && decoder.state !== "closed") decoder.close();
      file.stop();
    },
  };
}
