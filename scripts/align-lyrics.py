import contextlib
import json
import os
import sys

import whisperx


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
        audio = whisperx.load_audio(audio_path)
        duration = len(audio) / 16000
        model, metadata = whisperx.load_align_model(
            language_code=language,
            device="cpu",
            model_name=os.environ.get("WHISPERX_ALIGN_MODEL") or None,
        )
        aligned = whisperx.align(
            [{"start": 0.0, "end": duration, "text": " ".join(source_lines)}],
            model,
            metadata,
            audio,
            "cpu",
            return_char_alignments=False,
        )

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
