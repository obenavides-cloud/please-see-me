import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, unlink } from "node:fs/promises";

const execFileAsync = promisify(execFile);

export async function probeVideo(file) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate",
    "-of", "json",
    file
  ]);
  return JSON.parse(stdout);
}

export async function validateVideo(file, { minDuration = 1, width = 1920, height = 1080 } = {}) {
  const probe = await probeVideo(file);
  const video = probe.streams?.find((stream) => stream.codec_type === "video");
  const audio = probe.streams?.find((stream) => stream.codec_type === "audio");
  const duration = Number(probe.format?.duration || 0);
  if (!video) throw new Error("No video stream found");
  if (duration + 0.05 < minDuration) throw new Error(`Duration ${duration.toFixed(2)}s is below ${minDuration}s`);
  if (video.width !== width || video.height !== height) {
    throw new Error(`Resolution ${video.width}x${video.height} is not ${width}x${height}`);
  }
  return {
    duration,
    width: video.width,
    height: video.height,
    codec: video.codec_name,
    hasAudio: Boolean(audio)
  };
}

export async function validateImage(file) {
  const probe = await probeVideo(file);
  const image = probe.streams?.find((stream) => stream.codec_type === "video");
  if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height)) {
    throw new Error("Reference upload is not a readable image");
  }
  if (image.width < 1 || image.height < 1 || image.width > 8192 || image.height > 8192) {
    throw new Error("Reference image dimensions must be between 1 and 8192 pixels");
  }
  return { width: image.width, height: image.height };
}

export async function extractLastFrame(input, output) {
  await execFileAsync("ffmpeg", [
    "-y", "-v", "error", "-sseof", "-0.05", "-i", input,
    "-frames:v", "1", "-update", "1", output
  ]);
  return validateImage(output);
}

export async function concatVideos(inputs, output) {
  if (inputs.length < 1) throw new Error("At least one input is required");
  const list = inputs.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n");
  const listFile = `${output}.txt`;
  await writeFile(listFile, list);
  await execFileAsync("ffmpeg", [
    "-y", "-v", "error", "-f", "concat", "-safe", "0",
    "-i", listFile, "-an", "-c:v", "libx264",
    "-pix_fmt", "yuv420p", "-r", "24", "-s", "1920x1080", output
  ]);
  await unlink(listFile).catch(() => {});
}

function assTime(seconds) {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const remainder = centiseconds % 6000;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(Math.floor(remainder / 100)).padStart(2, "0")}.${String(remainder % 100).padStart(2, "0")}`;
}

function safeSubtitleText(value) {
  return String(value || "").replace(/[{}\r\n]/g, " ").replace(/\\/g, "\\\\").trim();
}

function karaokeText(value, row, language) {
  const words = safeSubtitleText(value).split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const timings = row[language];
  if (!Array.isArray(timings) || timings.length !== words.length) {
    throw new Error(`Missing aligned ${language} word timings for subtitle line`);
  }
  let cursor = row.start;
  const karaoke = [];
  for (const [index, word] of words.entries()) {
    const start = Math.max(row.start, Math.min(row.end, timings[index].start));
    const end = Math.max(start, Math.min(row.end, timings[index].end));
    if (start > cursor) karaoke.push(`{\\k${Math.round((start - cursor) * 100)}}`);
    karaoke.push(`{\\k${Math.max(1, Math.round((end - start) * 100))}}${word}`);
    cursor = end;
  }
  return karaoke.join(" ");
}

function pairedLyrics(english, spanish, duration, lyricTimings) {
  if (!Array.isArray(lyricTimings) || lyricTimings.length !== english.length || english.length !== spanish.length) {
    throw new Error("Aligned bilingual lyric timings are required for video assembly");
  }
  return lyricTimings.flatMap((timing, index) => {
    const englishWords = timing.english || [];
    const spanishWords = timing.spanish || [];
    if (!englishWords.length || !spanishWords.length) return [];
    const start = Math.min(...englishWords.map((word) => word.start));
    const end = Math.min(duration, Math.max(...englishWords.map((word) => word.end)));
    if (start >= duration || end <= start) return [];
    return [{
      start,
      end,
      english: english[index] || "",
      spanish: spanish[index] || "",
      englishTimings: englishWords,
      spanishTimings: spanishWords
    }];
  });
}

function srtTime(seconds) {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(milliseconds / 3600000);
  const minutes = Math.floor((milliseconds % 3600000) / 60000);
  const remainder = milliseconds % 60000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(Math.floor(remainder / 1000)).padStart(2, "0")},${String(remainder % 1000).padStart(3, "0")}`;
}

function makeSrt(rows, language) {
  return rows.flatMap((row, index) => {
    const text = safeSubtitleText(row[language]);
    if (!text) return [];
    return [
      String(index + 1),
      `${srtTime(row.start)} --> ${srtTime(row.end)}`,
      text,
      ""
    ];
  }).join("\n");
}

async function writeSubtitles(english, spanish, duration, output, lyricTimings) {
  const rows = pairedLyrics(english, spanish, duration, lyricTimings);
  const assFile = `${output}.ass`;
  const englishFile = `${output}.en.srt`;
  const spanishFile = `${output}.es.srt`;
  const dialogue = rows.flatMap((row) => {
    const start = assTime(row.start);
    const end = assTime(row.end);
    return [
      row.english && `Dialogue: 0,${start},${end},English,,0,0,0,,${karaokeText(row.english, row, "englishTimings")}`,
      row.spanish && `Dialogue: 0,${start},${end},Spanish,,0,0,0,,${karaokeText(row.spanish, row, "spanishTimings")}`
    ].filter(Boolean);
  });
  const ass = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: English,Arial,40,&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,1,0,0,0,100,100,0,0,1,2,1,2,80,80,110,1",
    "Style: Spanish,Arial,40,&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,1,0,0,0,100,100,0,0,1,2,1,2,80,80,55,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...dialogue,
    ""
  ].join("\n");
  await Promise.all([
    writeFile(assFile, ass),
    writeFile(englishFile, makeSrt(rows, "english")),
    writeFile(spanishFile, makeSrt(rows, "spanish"))
  ]);
  return { assFile, englishFile, spanishFile };
}

export async function assembleProduction({ inputs, audio, output, lyricsEnglish, lyricsSpanish, duration, lyricTimings }) {
  if (!inputs.length) throw new Error("At least one generated scene is required");
  const listFile = `${output}.concat.txt`;
  const subtitles = await writeSubtitles(lyricsEnglish, lyricsSpanish, duration, output, lyricTimings);
  const list = inputs.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n");
  await writeFile(listFile, list);

  const assPath = subtitles.assFile.replace(/\\/g, "/").replace(/:/g, "\\:");
  const filter = `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,subtitles='${assPath}'`;
  try {
    await execFileAsync("ffmpeg", [
      "-y", "-v", "error",
      "-f", "concat", "-safe", "0", "-i", listFile,
      "-i", audio, "-i", subtitles.englishFile, "-i", subtitles.spanishFile,
      "-map", "0:v:0", "-map", "1:a:0", "-map", "2:0", "-map", "3:0",
      "-vf", filter,
      "-t", String(duration),
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-c:s", "mov_text",
      "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=spa",
      "-movflags", "+faststart",
      output
    ]);
  } finally {
    await unlink(listFile).catch(() => {});
  }
  return {
    subtitlesEnglish: subtitles.englishFile,
    subtitlesSpanish: subtitles.spanishFile
  };
}

// Normalize actual generated footage without changing its aspect ratio.
export async function normalizeVideo(input, output) {
  await execFileAsync("ffmpeg", ["-y", "-v", "error", "-i", input, "-map", "0:v:0", "-an", "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output]);
  return validateVideo(output);
}
