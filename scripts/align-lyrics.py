import contextlib
import json
import math
import os
import sys
from types import SimpleNamespace

import whisperx
import torch


class ChunkedAlignmentModel:
    sample_rate = 16000
    frame_stride = 320
    core_seconds = 30
    context_seconds = 5

    def __init__(self, model, model_type):
        self.model = model
        self.model_type = model_type

    def __call__(self, audio, lengths=None):
        core_samples = self.core_seconds * self.sample_rate
        context_samples = self.context_seconds * self.sample_rate
        emissions = []
        for core_start in range(0, audio.shape[-1], core_samples):
            core_end = min(audio.shape[-1], core_start + core_samples)
            window_start = max(0, core_start - context_samples)
            window_end = min(audio.shape[-1], core_end + context_samples)
            window = audio[:, window_start:window_end]
            with torch.inference_mode():
                if self.model_type == "torchaudio":
                    chunk_emissions, _ = self.model(window)
                else:
                    chunk_emissions = self.model(window).logits

            first_frame = (core_start - window_start) // self.frame_stride
            last_frame = min(
                chunk_emissions.shape[1],
                math.ceil((core_end - window_start) / self.frame_stride),
            )
            emissions.append(chunk_emissions[:, first_frame:last_frame])

        joined = torch.cat(emissions, dim=1)
        if self.model_type == "torchaudio":
            return joined, None
        return SimpleNamespace(logits=joined)


def main():
    audio_path, lyrics_path, language = sys.argv[1:4]
    with open(lyrics_path, encoding="utf-8") as file:
        lyrics = json.load(file)
    english_lines = lyrics["english"]
    spanish_lines = lyrics["spanish"]
    if language not in ("en", "es"):
        raise ValueError("LYRIC_ALIGNMENT_LANGUAGE must be en or es")
    source_lines = english_lines if language == "en" else spanish_lines
    with contextlib.redirect_stdout(sys.stderr):
        print("WhisperX: loading saved audio", flush=True)
        audio = whisperx.load_audio(audio_path)
        duration = len(audio) / 16000
        print("WhisperX: loading cached alignment model on CPU", flush=True)
        model, metadata = whisperx.load_align_model(
            language_code=language,
            device="cpu",
            model_name=os.environ.get("WHISPERX_ALIGN_MODEL") or None,
        )
        model_type = metadata["type"]
        model = ChunkedAlignmentModel(model, model_type)
        print(
            f"WhisperX: aligning source-language lyric words in {model.core_seconds}-second CPU windows",
            flush=True,
        )
        aligned = whisperx.align(
            [{"start": 0.0, "end": duration, "text": " ".join(source_lines)}],
            model,
            metadata,
            audio,
            "cpu",
            return_char_alignments=False,
        )
        print("WhisperX: validating bilingual word timings", flush=True)

    aligned_words = aligned.get("word_segments", [])
    expected_words = [word for line in source_lines for word in line.split()]
    if len(aligned_words) != len(expected_words):
        raise ValueError(
            f"Forced alignment matched {len(aligned_words)} of {len(expected_words)} source-language words"
        )

    lines = []
    offset = 0
    for english, spanish in zip(english_lines, spanish_lines):
        source_text = english if language == "en" else spanish
        translated_text = spanish if language == "en" else english
        source_tokens = source_text.split()
        translated_tokens = translated_text.split()
        source = aligned_words[offset:offset + len(source_tokens)]
        offset += len(source_tokens)
        source_timing = []
        for expected, word in zip(source_tokens, source):
            start = word.get("start")
            end = word.get("end")
            if start is None or end is None or end <= start:
                raise ValueError(f"Could not align lyric word: {expected}")
            source_timing.append({"word": expected, "start": float(start), "end": float(end)})

        line_start = source_timing[0]["start"]
        line_end = source_timing[-1]["end"]
        weights = [max(1, len(word)) for word in translated_tokens]
        total = sum(weights)
        elapsed = 0.0
        translated_timing = []
        for index, (word, weight) in enumerate(zip(translated_tokens, weights)):
            start = line_start + (line_end - line_start) * elapsed / total
            elapsed += weight
            end = line_end if index == len(translated_tokens) - 1 else (
                line_start + (line_end - line_start) * elapsed / total
            )
            translated_timing.append({"word": word, "start": start, "end": end})
        timings = (
            {"english": source_timing, "spanish": translated_timing}
            if language == "en"
            else {"english": translated_timing, "spanish": source_timing}
        )
        lines.append(timings)

    print(json.dumps({"lines": lines}, ensure_ascii=False))


if __name__ == "__main__":
    main()
