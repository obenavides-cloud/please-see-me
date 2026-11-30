import argparse

import whisperx


parser = argparse.ArgumentParser()
parser.add_argument("--language", default="en", choices=["en", "es"])
parser.add_argument("--model")
args = parser.parse_args()

whisperx.load_align_model(
    language_code=args.language,
    device="cpu",
    model_name=args.model,
)
print(f"Cached WhisperX {args.language} forced-alignment model")
