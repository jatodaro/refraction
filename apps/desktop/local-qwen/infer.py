"""Run the app-managed Qwen audio model with networking denied by the host."""
import sys
import wave
import mlx.core as mx
from mlx_vlm import load, generate
from mlx_vlm.prompt_utils import apply_chat_template
model_dir, audio, question = sys.argv[1:]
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
prompt = apply_chat_template(processor, model.config, question, num_audios=1)
result = generate(model, processor, prompt, audio=[audio], temperature=0.0, max_tokens=900, verbose=False)
print(result.text)
