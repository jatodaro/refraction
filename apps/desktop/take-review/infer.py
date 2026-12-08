"""App-managed inference. Called with networking denied by the native host."""
import json
import sys
import wave
import numpy as np

mode, model_dir, audio = sys.argv[1:4]
if mode == "align":
    from faster_whisper import WhisperModel
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", local_files_only=True)
    with wave.open(audio) as stream:
        pcm = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(np.float32) / 32768
    segments, _ = model.transcribe(pcm, word_timestamps=True, vad_filter=True)
    print(json.dumps([dict(text=w.word.strip(), start=w.start, end=w.end)
                      for segment in segments for w in (segment.words or [])]))
else:
    import mlx.core as mx
    from mlx_vlm import load, generate
    from mlx_vlm.prompt_utils import apply_chat_template
    model, processor = load(model_dir, lazy=True)
    if hasattr(model, "disable_talker"):
        model.disable_talker()
    with wave.open(audio) as stream:
        samples = stream.getnframes()
    feature = processor.feature_extractor
    feature.n_samples = max(feature.n_samples, ((samples + feature.hop_length - 1) // feature.hop_length) * feature.hop_length)
    feature.nb_max_frames = feature.n_samples // feature.hop_length
    mx.eval(model.parameters())
    mx.clear_cache()
    prompt = apply_chat_template(processor, model.config, sys.argv[4], num_audios=1)
    result = generate(model, processor, prompt, audio=[audio], temperature=0.0, max_tokens=900, verbose=False)
    print(result.text)
