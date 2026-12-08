/** PCM helpers for streaming tests (16-bit little-endian mono). */

export const bytesPerMs = (sampleRate: number) => (sampleRate * 2) / 1000;

export const silence = (ms: number, sampleRate: number): Uint8Array => new Uint8Array(Math.round(ms * bytesPerMs(sampleRate)));

/** Split PCM into fixed-duration chunks (the last one may be shorter). */
export function chunks(pcm: Uint8Array, ms: number, sampleRate: number): Uint8Array[] {
  const size = Math.max(2, Math.round(ms * bytesPerMs(sampleRate)) & ~1);
  const out: Uint8Array[] = [];
  for (let i = 0; i < pcm.length; i += size) out.push(pcm.subarray(i, i + size));
  return out;
}

/** WAV header facts, enough to check what TTS returned. */
export function parseWav(buf: Uint8Array): { sampleRate: number; channels: number; bitsPerSample: number; dataBytes: number; pcm: Uint8Array } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let off = 12;
  let fmt: { sampleRate: number; channels: number; bitsPerSample: number } | undefined;
  while (off + 8 <= buf.length) {
    const id = tag(off);
    let size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') {
      fmt = { channels: dv.getUint16(off + 10, true), sampleRate: dv.getUint32(off + 12, true), bitsPerSample: dv.getUint16(off + 22, true) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before fmt');
      // Streamed WAVs may carry a placeholder size; trust the bytes actually present.
      if (size === 0 || size === 0xffffffff || off + 8 + size > buf.length) size = buf.length - off - 8;
      return { ...fmt, dataBytes: size, pcm: buf.subarray(off + 8, off + 8 + size) };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error('WAV has no data chunk');
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Lowercase, strip punctuation, collapse spaces — for comparing transcripts. */
export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
