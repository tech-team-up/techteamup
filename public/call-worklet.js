/* global sampleRate, registerProcessor, AudioWorkletProcessor */
// The call's microphone: whatever rate the device runs at, sent on as 16 kHz 16-bit
// mono in 20 ms frames (each output sample is the average of the input samples it stands for).
class CallMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.sum = 0;
    this.n = 0;
    this.out = new Int16Array(320);
    this.k = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        const v = this.sum / this.n;
        this.sum = 0;
        this.n = 0;
        this.out[this.k++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
        if (this.k === this.out.length) {
          this.port.postMessage(this.out.buffer.slice(0));
          this.k = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('call-mic', CallMic);
