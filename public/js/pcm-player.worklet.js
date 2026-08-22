/**
 * Transforma o PCM cru que vem do capturador nativo em uma trilha de áudio.
 *
 * Só entra em cena dentro do Concord Desktop: o programa em Rust captura o som
 * de um processo e manda os bytes para cá, e este worklet os devolve como áudio
 * tocável — que vira uma trilha de MediaStream e segue pelo WebRTC como
 * qualquer outra.
 *
 * Recebe blocos intercalados (L,R,L,R…) de float 32, 48 kHz.
 */

// Acima disto o áudio já estaria atrasado o bastante para incomodar, e a culpa
// é sempre de quem produz mais rápido do que a placa consome. Descartar o mais
// antigo troca um engasgo por um pulo — que é o mal menor numa transmissão.
const MAX_BUFFERED_SECONDS = 0.4;

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();

    this.queue = [];
    this.offset = 0;
    this.buffered = 0;

    this.port.onmessage = (event) => {
      if (event.data === 'flush') {
        this.queue = [];
        this.offset = 0;
        this.buffered = 0;
        return;
      }

      const chunk = new Float32Array(event.data);
      this.queue.push(chunk);
      this.buffered += chunk.length;

      const limit = MAX_BUFFERED_SECONDS * sampleRate * 2;
      while (this.buffered > limit && this.queue.length > 1) {
        this.buffered -= this.queue.shift().length;
        this.offset = 0;
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] ?? output[0];

    for (let i = 0; i < left.length; i += 1) {
      const chunk = this.queue[0];

      // Sem dados, silêncio: melhor um trecho mudo que ruído ou travamento.
      if (!chunk) {
        left[i] = 0;
        right[i] = 0;
        continue;
      }

      left[i] = chunk[this.offset];
      right[i] = chunk[this.offset + 1];

      this.offset += 2;
      this.buffered -= 2;

      if (this.offset >= chunk.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }

    return true;
  }
}

registerProcessor('concord-pcm', PcmPlayer);
