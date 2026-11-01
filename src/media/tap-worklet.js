// Copie le son du fichier diffusé pour le flux OBS : PCM 16 bits stéréo,
// envoyé par paquets d'environ 20 ms. N'agit pas sur le son des haut-parleurs.
const CHANNELS = 2;
const BATCH_FRAMES = 960; // 20 ms à 48 kHz

class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(BATCH_FRAMES * CHANNELS);
    this.frames = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const left = input[0];
    const right = input[1] || input[0];
    for (let i = 0; i < left.length; i++) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      this.buffer[this.frames * 2] = l * 32767;
      this.buffer[this.frames * 2 + 1] = r * 32767;
      this.frames++;
      if (this.frames === BATCH_FRAMES) {
        const out = this.buffer;
        this.port.postMessage(out.buffer, [out.buffer]);
        this.buffer = new Int16Array(BATCH_FRAMES * CHANNELS);
        this.frames = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-tap", PcmTap);
