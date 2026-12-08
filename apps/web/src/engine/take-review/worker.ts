import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import type { SourceRange } from "@desktop/take-review-types";

self.onmessage = async ({
  data,
}: MessageEvent<{ file: File; ranges: SourceRange[] }>) => {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(data.file),
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error("The selected recording has no audio track.");
    const sink = new AudioSampleSink(track);
    const parts: Float32Array<ArrayBuffer>[] = [];
    for (const { start, end } of data.ranges) {
      const part = new Float32Array(Math.round((end - start) * 16000));
      for await (const sample of sink.samples(start, end)) {
        try {
          const format = { format: "f32" as const, planeIndex: 0 };
          const data = new Float32Array(sample.allocationSize(format) / 4);
          sample.copyTo(data, format);
          const channels = sample.numberOfChannels;
          const offset = (sample.timestamp - start) * 16000;
          const limit = Math.min(
            part.length,
            Math.ceil(
              offset + (sample.numberOfFrames * 16000) / sample.sampleRate,
            ),
          );
          for (let i = Math.max(0, Math.ceil(offset)); i < limit; i++) {
            const pos =
              Math.min(
                sample.numberOfFrames - 1,
                Math.floor(((i - offset) * sample.sampleRate) / 16000),
              ) * channels;
            let value = 0;
            for (let c = 0; c < channels; c++) value += data[pos + c]!;
            part[i] = value / channels;
          }
        } finally {
          sample.close();
        }
      }
      parts.push(part);
    }
    self.postMessage({ parts }, { transfer: parts.map((p) => p.buffer) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  } finally {
    input.dispose();
  }
};
