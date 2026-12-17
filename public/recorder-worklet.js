/**
 * Audio worklet: runs on Chrome's audio thread and hands batches of samples to
 * the page. The AudioContext runs at 16 kHz, so Chrome has already resampled
 * the tab/mic audio to the rate Whisper expects.
 *
 * Messages to the page:   { samples: Float32Array, flushed?: true }
 * Messages from the page: "flush"  -> send whatever is buffered right now
 */

// ~128 ms per batch at 16 kHz: few enough messages, small enough delay.
const BATCH = 2048;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(BATCH);
    this.filled = 0;
    // On button release the page asks for the partial batch, so the last
    // word isn't lost waiting for the batch to fill.
    this.port.onmessage = (event) => {
      if (event.data === "flush") this.send(true);
    };
  }

  /** Post the buffered samples (a copy) and start a new batch. */
  send(flushed = false) {
    const samples = this.buffer.slice(0, this.filled);
    this.port.postMessage({ samples, flushed }, [samples.buffer]);
    this.filled = 0;
  }

  /** Called by Chrome for every 128-sample block of input. */
  process(inputs) {
    const channels = inputs[0];
    if (channels && channels.length > 0) {
      const frames = channels[0].length;
      for (let i = 0; i < frames; i++) {
        // Down-mix to mono: tab audio is usually stereo.
        let sum = 0;
        for (const channel of channels) sum += channel[i];
        this.buffer[this.filled++] = sum / channels.length;
        if (this.filled === BATCH) this.send();
      }
    }
    return true; // keep the processor alive
  }
}

registerProcessor("recorder", RecorderProcessor);
