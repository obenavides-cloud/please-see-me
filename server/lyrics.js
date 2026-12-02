import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const alignmentScript = new URL("../scripts/align-lyrics.py", import.meta.url);

function commandForAligner() {
  if (!process.env.LYRIC_ALIGNER_COMMAND) {
    return [process.env.WHISPERX_PYTHON || "python3", alignmentScript.pathname];
  }
  const command = JSON.parse(process.env.LYRIC_ALIGNER_COMMAND);
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) {
    throw new Error("LYRIC_ALIGNER_COMMAND must be a JSON array of executable and arguments");
  }
  return command;
}

export async function alignBilingualLyrics({ audio, english, spanish, duration }) {
  if (!Array.isArray(english) || !Array.isArray(spanish) || english.length !== spanish.length) {
    throw new Error("English and Spanish lyrics must have the same number of corresponding lines");
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), "please-see-me-align-"));
  const input = path.join(directory, "lyrics.json");
  const timeoutMs = Number(process.env.LYRIC_ALIGNMENT_TIMEOUT_MS || 1800000);
  const startedAt = Date.now();
  try {
    await writeFile(input, JSON.stringify({ english, spanish, duration }));
    const [executable, ...args] = commandForAligner();
    const { stdout } = await execFileAsync(executable, [
      ...args,
      audio,
      input,
      process.env.LYRIC_ALIGNMENT_LANGUAGE || "en"
    ], {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        CUDA_VISIBLE_DEVICES: ""
      }
    });
    if (!stdout.trim()) throw new Error("WhisperX returned no alignment JSON");
    let result;
    try {
      result = JSON.parse(stdout);
    } catch (error) {
      throw new Error(`WhisperX returned invalid alignment JSON: ${error.message}`);
    }
    if (!Array.isArray(result.lines) || result.lines.length !== english.length) {
      throw new Error("Aligner returned an incomplete lyric line map");
    }
    for (const [index, line] of result.lines.entries()) {
      if (!Array.isArray(line.english) || line.english.length !== english[index].split(/\s+/).length ||
          !Array.isArray(line.spanish) || line.spanish.length !== spanish[index].split(/\s+/).length) {
        throw new Error(`Aligner returned invalid bilingual word timings for lyric line ${index + 1}`);
      }
      for (const word of [...line.english, ...line.spanish]) {
        if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start) {
          throw new Error(`Aligner returned invalid word timing for lyric line ${index + 1}`);
        }
      }
    }
    return result.lines;
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Offline bilingual lyric aligner is unavailable; install WhisperX and cache its alignment model before production");
    }
    const exitStatus = typeof error.code === "number" ? `exit code ${error.code}` : `signal ${error.signal || "unknown"}`;
    const processDetails = `${exitStatus}; killed=${Boolean(error.killed)}; elapsed=${Date.now() - startedAt}ms; timeout=${timeoutMs}ms`;
    const stdout = String(error.stdout || "").trim();
    const stderr = String(error.stderr || "").trim();
    console.error(`WhisperX process failed (${processDetails})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    if (error.killed && error.signal === "SIGTERM") {
      throw new Error(`Bilingual lyric alignment failed: WhisperX exceeded its ${Math.ceil(timeoutMs / 1000)} second timeout`);
    }
    const diagnostic = [stderr, stdout].filter(Boolean).join("\n") || error.message;
    throw new Error(`Bilingual lyric alignment failed (${processDetails}): ${diagnostic}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
