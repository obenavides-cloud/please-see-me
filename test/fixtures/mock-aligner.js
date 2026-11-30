import { readFile } from "node:fs/promises";

const lyrics = JSON.parse(await readFile(process.argv[3], "utf8"));
const lines = lyrics.english.map((englishLine, index) => {
  const start = index * 3;
  const englishWords = englishLine.split(/\s+/);
  const spanishWords = lyrics.spanish[index].split(/\s+/);
  const english = englishWords.map((word, wordIndex) => ({
    word,
    start: start + wordIndex * 0.4,
    end: start + wordIndex * 0.4 + 0.3
  }));
  const spanish = spanishWords.map((word, wordIndex) => ({
    word,
    start: start + wordIndex * 0.4,
    end: start + wordIndex * 0.4 + 0.3
  }));
  return { english, spanish };
});
process.stdout.write(JSON.stringify({ lines }));
