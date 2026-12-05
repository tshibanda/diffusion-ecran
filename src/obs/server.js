// Serveur local du flux OBS (uniquement sur cet ordinateur, 127.0.0.1) :
//   /           page pour une « Source navigateur » d'OBS (image + son)
//   /direct     flux de cette page : images et son encodés, envoyés un par un
//   /live.ts    flux image + son (MPEG-TS, H.264/Opus) pour une « Source média » :
//               chaque image part dès qu'elle est encodée (le plus fluide)
//   /live.mp4   flux image + son (MP4, H.264/Opus), arrive par blocs
//   /live.webm  même flux en WebM (VP8/Opus), si H.264 pose problème
//   /flux.mjpg  flux image seule (MJPEG), le plus léger
//   /image.jpg  dernière image
const http = require("http");
const fs = require("fs");
const path = require("path");
const { createTsMuxer } = require("./ts");

const HOST = "127.0.0.1";
const FIRST_PORT = 8765;
const LAST_PORT = 8775;
const BOUNDARY = "diffusionecran";
const TABLES_EVERY_MS = 100;
// Identifiant de ce lancement de l'application : la page d'OBS le compare
// régulièrement et se recharge d'elle-même après un redémarrage ou une mise à
// jour (plus besoin de « Rafraîchir le cache de la page » dans OBS).
const BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const VIEWER = fs
  .readFileSync(path.join(__dirname, "viewer.html"), "utf8")
  .replace("__BOOT_ID__", BOOT_ID);
// Lecture du son dans la page (réserve régulière, voir pcm-worklet.js).
const PCM_WORKLET = fs.readFileSync(path.join(__dirname, "pcm-worklet.js"));
const NO_CACHE = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

// Flux /direct : une suite de messages [type (1 octet), image clé (1 octet),
// horodatage en µs (8 octets), longueur (4 octets), contenu].
const DIRECT_TYPES = { "video-config": 1, video: 2, "audio-config": 3, audio: 4 };
// Client en retard de plus de ce volume en attente : il saute jusqu'à la
// prochaine image clé (mieux qu'un retard qui s'accumule).
const DIRECT_MAX_PENDING = 8 * 1024 * 1024;

function directMessage(kind, key, timestamp, payload) {
  const header = Buffer.alloc(14);
  header.writeUInt8(DIRECT_TYPES[kind], 0);
  header.writeUInt8(key ? 1 : 0, 1);
  header.writeDoubleLE(timestamp || 0, 2);
  header.writeUInt32LE(payload.length, 10);
  return Buffer.concat([header, payload]);
}

function createObsServer({ onClientsChanged, onWebmClient, onDirectClient }) {
  const clients = new Set(); // flux MJPEG
  const webmClients = new Map(); // id -> réponse HTTP
  const directClients = new Set(); // { res, waitingKey, variant }
  // Dernières configurations : vidéo par version (« main » ou « vp8 ») et son.
  const directConfig = { video: {}, audio: null };
  const tsClients = new Set(); // { res, waitingKey }
  const ts = createTsMuxer();
  let directVideoCodec = null;
  let nextWebmId = 1;
  let lastFrame = null;
  let port = null;

  // Le flux MPEG-TS utilise les mêmes encodeurs que le flux direct.
  const directCount = (variant) => [...directClients].filter((c) => c.variant === variant).length;
  const counts = () => ({
    mjpeg: clients.size,
    webm: webmClients.size,
    direct: directCount("main") + tsClients.size,
    directVp8: directCount("vp8"),
  });

  // Mode de lecture de chaque client OBS (affiché dans la régie).
  function viewers() {
    const list = [];
    for (const c of directClients) list.push(c.variant === "vp8" ? "page-vp8" : "page-direct");
    for (let i = 0; i < tsClients.size; i++) list.push("ts");
    for (let i = 0; i < webmClients.size; i++) list.push("mp4");
    for (let i = 0; i < clients.size; i++) list.push("mjpeg");
    return list;
  }
  const notify = () => onClientsChanged(counts());

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...NO_CACHE });
      return res.end(VIEWER);
    }
    if (url.pathname === "/pcm-worklet.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", ...NO_CACHE });
      return res.end(PCM_WORKLET);
    }
    if (url.pathname === "/version") {
      res.writeHead(200, { "Content-Type": "application/json", ...NO_CACHE });
      return res.end(JSON.stringify({ boot: BOOT_ID }));
    }
    if (url.pathname === "/image.jpg") {
      if (!lastFrame) {
        res.writeHead(503);
        return res.end();
      }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      return res.end(lastFrame);
    }
    if (url.pathname === "/direct") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", ...NO_CACHE, Connection: "close" });
      const variant = url.searchParams.get("variant") === "vp8" ? "vp8" : "main";
      const client = { res, waitingKey: true, variant };
      if (directConfig.video[variant]) res.write(directConfig.video[variant]);
      if (directConfig.audio) res.write(directConfig.audio);
      directClients.add(client);
      req.on("close", () => {
        directClients.delete(client);
        notify();
      });
      notify();
      onDirectClient(variant);
      return;
    }
    if (url.pathname === "/live.ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t", ...NO_CACHE, Connection: "close" });
      const client = { res, waitingKey: true };
      tsClients.add(client);
      req.on("close", () => {
        tsClients.delete(client);
        notify();
      });
      notify();
      // Démarrage d'OBS : image clé + envoi groupé (voir obs/relay.js).
      onDirectClient("main", { preroll: true });
      return;
    }
    if (url.pathname === "/live.mp4" || url.pathname === "/live.webm") {
      const format = url.pathname === "/live.mp4" ? "mp4" : "webm";
      res.writeHead(200, {
        "Content-Type": format === "mp4" ? "video/mp4" : "video/webm",
        ...NO_CACHE,
        Connection: "close",
      });
      const id = nextWebmId++;
      webmClients.set(id, res);
      req.on("close", () => {
        webmClients.delete(id);
        onWebmClient(id, false);
        notify();
      });
      notify();
      onWebmClient(id, true, format);
      return;
    }
    if (url.pathname === "/flux.mjpg") {
      res.writeHead(200, {
        "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        ...NO_CACHE,
        Connection: "close",
      });
      const client = { res, busy: false };
      clients.add(client);
      res.on("drain", () => (client.busy = false));
      req.on("close", () => {
        clients.delete(client);
        notify();
      });
      notify();
      if (lastFrame) writeFrame(client, lastFrame);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  function writeFrame(client, frame) {
    // Client en retard (OBS occupé) : on saute des images plutôt que d'accumuler.
    if (client.busy) return;
    client.res.write(
      `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`
    );
    client.res.write(frame);
    client.busy = !client.res.write("\r\n");
  }

  function pushFrame(frame) {
    lastFrame = frame;
    for (const client of clients) writeFrame(client, frame);
  }

  function pushChunk(id, chunk) {
    const res = webmClients.get(id);
    if (res) res.write(chunk);
  }

  // Message du flux direct (voir obs/relay.js : sendDirect).
  function pushDirect({ kind, variant = "main", key, timestamp, data, config }) {
    // Le flux MPEG-TS suit la version « main » (et le son).
    if (kind === "video-config" && variant === "main") directVideoCodec = config.codec;
    if (tsClients.size && (kind.startsWith("audio") || variant === "main")) pushTs(kind, key, timestamp, data);
    if (kind === "video-config" || kind === "audio-config") {
      const message = directMessage(kind, false, 0, Buffer.from(JSON.stringify(config)));
      if (kind === "audio-config") directConfig.audio = message;
      else directConfig.video[variant] = message;
      for (const client of directClients) {
        if (kind === "video-config" && client.variant !== variant) continue;
        client.res.write(message);
        if (kind === "video-config") client.waitingKey = true;
      }
      return;
    }
    const message = directMessage(kind, key, timestamp, Buffer.from(data));
    for (const client of directClients) {
      if (kind === "video" && client.variant !== variant) continue;
      // On commence (et on reprend après un retard) par une image clé ; le son
      // ne part qu'une fois l'image lancée.
      if (client.waitingKey) {
        if (kind !== "video" || !key) continue;
        client.waitingKey = false;
      }
      if (client.res.writableLength > DIRECT_MAX_PENDING) {
        client.waitingKey = true;
        onDirectClient(client.variant);
        continue;
      }
      client.res.write(message);
    }
  }

  // MPEG-TS : H.264 seulement (si la carte graphique et le système n'offrent
  // que VP8, utilisez la Source navigateur ou /live.mp4).
  function pushTs(kind, key, timestamp, data) {
    if (kind === "video-config") {
      for (const client of tsClients) client.waitingKey = true;
      return;
    }
    if (kind === "audio-config" || !directVideoCodec || !directVideoCodec.startsWith("avc1")) return;
    let packets = null;
    let tables = null;
    for (const client of tsClients) {
      if (client.waitingKey) {
        if (kind !== "video" || !key) continue;
        client.waitingKey = false;
      }
      if (client.res.writableLength > DIRECT_MAX_PENDING) {
        client.waitingKey = true;
        onDirectClient("main");
        continue;
      }
      if (!packets) packets = kind === "video" ? ts.video(timestamp, data, key) : ts.audio(timestamp, data);
      // Tables du programme à chaque image clé (point d'entrée) et toutes les
      // 100 ms, comme en télévision. OBS (FFmpeg) termine son analyse de départ
      // dès qu'il les revoit : envoyées seulement aux images clés (toutes les
      // 10 s), il analysait 5 s de flux, puis les jouait en temps réel, et la
      // Source média restait 5 s en retard sur l'écran (elle ne rattrape
      // jamais) : la fin de la vidéo précédente passait après la coupure.
      const now = Date.now();
      if ((kind === "video" && key) || now - (client.tablesAt || 0) >= TABLES_EVERY_MS) {
        client.res.write(tables || (tables = ts.tables()));
        client.tablesAt = now;
      }
      client.res.write(packets);
    }
  }

  function listen(candidate = FIRST_PORT) {
    return new Promise((resolve) => {
      server.once("error", () => {
        if (candidate >= LAST_PORT) return resolve(null);
        resolve(listen(candidate + 1));
      });
      server.listen(candidate, HOST, () => {
        port = candidate;
        resolve(port);
      });
    });
  }

  return {
    listen,
    pushFrame,
    pushChunk,
    pushDirect,
    urls: () =>
      port
        ? {
            page: `http://${HOST}:${port}/`,
            stream: `http://${HOST}:${port}/live.ts`,
            mjpeg: `http://${HOST}:${port}/flux.mjpg`,
          }
        : null,
    counts,
    viewers,
    // Coupe les flux WebM : les clients se reconnectent (nouvelle qualité).
    dropWebmClients: () => {
      for (const res of webmClients.values()) res.end();
    },
    clientCount: () => clients.size + webmClients.size + directClients.size + tsClients.size,
    close: () => {
      for (const { res } of clients) res.end();
      for (const res of webmClients.values()) res.end();
      for (const { res } of directClients) res.end();
      for (const { res } of tsClients) res.end();
      server.close();
    },
  };
}

module.exports = { createObsServer };
