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

    # Each picture has a different luma. Alternate timestamps on opposite
    # sides of the half-frame boundary, like the variable-refresh input trace.
    jitter = Path(scratch) / "jitter-input.mp4"
    aligned = Path(scratch) / "jitter-output.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                    "nullsrc=s=160x96:r=60:d=2,geq=lum=30+3*N:cb=128:cr=128",
                    "-vf", "settb=1/60000,setpts='N*1000+if(between(N,1,58),if(mod(N,2),700,300),0)'",
                    "-enc_time_base", "1/60000", "-fps_mode", "vfr", "-c:v", "libx264",
                    "-frames:v", "61", "-bf", "0", "-movie_timescale", "60000", str(jitter)], check=True)
    subprocess.run([helper, "--finalize", jitter, aligned], check=True, timeout=30)

    def luma(path):
        return subprocess.check_output(["ffmpeg", "-v", "error", "-i", path, "-vf",
            "crop=2:2:0:0,extractplanes=y,setpts=N/60/TB", "-fps_mode", "passthrough", "-f", "rawvideo", "-"])[::4]

    # The extra terminal packet delimits the last of the 60 measured pictures.
    original, encoded = luma(jitter)[:60], luma(aligned)[:60]
    assert len(original) == len(encoded) == 60, (len(original), len(encoded))
    assert len(set(encoded)) == 60 and all(abs(a - b) <= 1 for a, b in zip(original, encoded))
    print("jitter: all 60 input pictures preserved in order")
