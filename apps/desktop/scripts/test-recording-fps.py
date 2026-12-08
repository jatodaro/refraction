"""Exercise the built macOS helper on synthetic clips. Requires ffmpeg and ffprobe."""
import json
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

helper = Path(__file__).resolve().parents[1] / "dist" / "record-screen"
with tempfile.TemporaryDirectory() as scratch:
    for name, selection in [("motion", "1"), ("sparse", "eq(n,0)+between(n,25,30)+eq(n,59)"),
                            ("single", "eq(n,0)")]:
        source = Path(scratch) / f"{name}.mp4"
        movie = Path(scratch) / f"{name}-60.mp4"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                        "testsrc2=size=160x96:rate=60:duration=1", "-vf", f"select='{selection}'",
                        "-fps_mode", "vfr", "-c:v", "libx264", "-movie_timescale", "60000", str(source)], check=True)
        subprocess.run([helper, "--finalize", source, movie], check=True, timeout=30)
        probe = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v",
            "-show_entries", "frame=pts:stream=time_base,duration_ts", "-of", "json", movie]))
        stream = probe["streams"][0]
        tick = Fraction(stream["time_base"])
        frames = probe["frames"]
        count = 1 if name == "single" else 60
        assert len(frames) == count, (name, len(frames))
        assert all(frame["pts"] * tick == Fraction(i, 60) for i, frame in enumerate(frames))
        assert stream["duration_ts"] * tick == Fraction(count, 60)
        if name == "sparse":
            # The first 25 ticks hold the first picture; the next tick must change.
            raw = subprocess.check_output(["ffmpeg", "-v", "error", "-i", movie,
                "-vf", "scale=16:12,format=gray", "-f", "rawvideo", "-"])
            pictures = [raw[i:i + 192] for i in range(0, len(raw), 192)]
            distance = lambda a, b: sum(abs(x - y) for x, y in zip(a, b)) / len(a)
            assert all(distance(pictures[0], frame) < 2 for frame in pictures[:25])
            assert distance(pictures[0], pictures[25]) > 3
        print(f"{name}: verified {count} consecutive 60 fps frame timestamps")
