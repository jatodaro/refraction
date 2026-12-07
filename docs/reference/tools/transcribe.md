# transcribe

Transcribe a video, audio file, or scene mix locally with OpenAI Whisper and write the timed transcript to a JSON file, with word-level start/end times in seconds; returns the file's path and its segment and word counts. Commonly useful for footage with speakers (talking head, interview), where the word times let you cut on a line. A transcript marks only speech; the gaps are not necessarily silent (music, score, applause).

| | |
| --- | --- |
| MCP tool | `transcribe` |
| CLI | `diffusion transcribe <path>` |

## Input

| Field | Type | CLI | Description |
| --- | --- | --- | --- |
| `path` | `string`, required | `<path>` | absolute file path or URL (works with or without an open project), or a library path like `b-roll/clip.mp4` (needs an open project) |
| `scene` | `--scene <id>` | transcribe the open scene’s audible mix in scene time; supply either a path or a scene |
| `output` | `string` | `-o, --output <path>` | absolute path to write the transcript JSON to (default: a fresh file under the system temp dir) |

Times are in **seconds** of source/content time. An `output` naming an existing directory gets a fresh `dapi-transcript-*.json` inside it. The whole asset is transcribed once per app session (cached in memory, keyed by file content; an app restart or an edited file re-transcribes). Every call writes the file again, so a cached transcript returns at once. Whisper runs on the desktop and processes the extracted audio locally. It returns word timings without speaker identification. The desktop **Generate captions** command uses the same recognizer on the scene mix.

The desktop process needs the OpenAI `whisper` CLI and `ffmpeg` on PATH. By default it uses the cached multilingual `large-v3-turbo.pt` under `~/.cache/whisper` (or the Whisper folder under `XDG_CACHE_HOME`). Set `REFRACTION_WHISPER_MODEL` to the absolute path of another downloaded Whisper checkpoint to use it.

## Output

One JSON object, where the transcript went and how large it is:

```ts
{
  path:     string;   // absolute path of the transcript JSON
  segments: number;   // segments in the transcript
  words:    number;   // words across all segments
}
```

The file holds the transcript as indented JSON, so it searches line by line: a grep for a phrase lands on its segment's `text`, with the word times in the lines after it. Search it (grep, jq) or read the part you need rather than loading it whole — a long recording's word timings run to tens of thousands of tokens.

```ts
{
  segments: Array<{
    text:     string;   // spoken words only (no silence markers)
    speaker?: string;   // "A", "B", … when speakers are told apart
    words: Array<{ text: string; start: number; end: number }>;  // seconds
  }>;
}
```

## Errors

Fails when the path can't be resolved, the asset is not a video/audio asset, or no speech is detected in the audio at all (`No speech detected`).
