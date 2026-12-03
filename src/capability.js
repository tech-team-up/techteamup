import { execFile } from './spawner.js'; // never from the app itself (SYS-1346)
import os from 'node:os';

// What the server the app runs on can do, for the Connections page: CPU threads, memory and an
// NVIDIA GPU (what the speech models use). Read once at start, then at most every ten minutes.
// The services can run on another machine; the page says so.
let cached = null;
let at = 0;

function gpuOf(run = execFile) {
  return new Promise((resolve) => {
    try {
      run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, out) => {
        if (err) return resolve(null);
        const [name, mb] = String(out).split('\n')[0].split(',').map((s) => s.trim());
        resolve(name ? { name, gb: Math.round((Number(mb) || 0) / 1024) } : null);
      });
    } catch {
      resolve(null);
    }
  });
}

export async function hostCapability({ run, now = Date.now() } = {}) {
  if (cached && now - at < 10 * 60_000 && !run) return cached;
  const threads = os.availableParallelism?.() || os.cpus().length || 1;
  const memGb = Math.round(os.totalmem() / 1024 ** 3);
  const gpu = await gpuOf(run);
  const apple = process.platform === 'darwin' && process.arch === 'arm64';
  cached = { threads, memGb, gpu, apple };
  at = now;
  return cached;
}

// What fits this server, in one line per feature, by the same rule the Whisper service picks its
// model with (transcribe/server.py default_model): large-v3-turbo (a minute typed up in about 20 s on
// 16 threads) from 12 threads and 6 GB of memory, small from 4 threads and 3 GB (10 s of speech in
// 3.3 s on 4 threads), else base, which is quick but garbles words: there a hosted service fits better. The call's local voice
// wants a GPU to answer quickly; without one, hosted hearing and voice keys keep calls quick.
export function fits(cap) {
  if (!cap) return {};
  // The Whisper service types up on the CPU, GPU or not.
  const big = cap.apple || (cap.threads >= 12 && cap.memGb >= 6);
  const mid = cap.threads >= 4 && cap.memGb >= 3;
  return {
    transcribe: big
      ? 'Your own Whisper suits this server.'
      : mid
        ? 'Your own Whisper works here with its smaller model (it picks it itself), or use a hosted service.'
        : 'This server is small for Whisper: a hosted service is the better fit.',
    voice: cap.gpu
      ? 'The voice service can run its local speech models on this GPU.'
      : 'No GPU here: give the voice service Deepgram and ElevenLabs keys so calls stay quick (its local voice works on the CPU, but answers come slower).',
  };
}

export const describeHost = (cap) => (cap ? `This server: ${cap.threads} CPU threads, ${cap.memGb} GB memory, ${cap.gpu ? `GPU ${cap.gpu.name}${cap.gpu.gb && !/\d\s?GB/i.test(cap.gpu.name) ? ` (${cap.gpu.gb} GB)` : ''}` : cap.apple ? 'Apple silicon' : 'no NVIDIA GPU'}.` : '');
