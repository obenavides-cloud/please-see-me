import { createHash } from "node:crypto";
import { buildWanWorkflow } from "./wan.js";

export const SCENE_SECONDS = 121 / 24;
export const SCENE_WIDTH = 832;
export const SCENE_HEIGHT = 480;
export const SCENE_FRAMES = 121;
export const PILOT_SCENE_COUNT = 4;

const sceneBeats = [
  "Establish the setting with a gentle camera push-in and a quiet, observant gesture.",
  "The character begins moving through the environment; follow with a smooth lateral camera move.",
  "Introduce a meaningful interaction with the surroundings and a subtle change in expression.",
  "Build emotional tension through a closer shot, natural body language, and changing light.",
  "Show a moment of choice or discovery with a slow camera orbit and clear character movement.",
  "Let the character respond with hopeful, expressive movement while keeping the same appearance.",
  "Widen the frame to reveal the environment and other characters reacting naturally.",
  "Resolve the beat with a calm camera pullback and a clear visual transition into the next scene."
];

function lyricLines(value, language) {
  const lines = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error(`${language} lyrics are required for synchronized subtitles`);
  if (lines.length > 500) throw new Error(`${language} lyrics may contain at most 500 lines`);
  return lines;
}

export function createStoryboard({
  id,
  duration,
  concept,
  characterDescription,
  lyricsEnglish,
  lyricsSpanish
}) {
  if (!Number.isFinite(duration) || duration < 1 || duration > 900) {
    throw new Error("Song duration must be between 1 second and 15 minutes");
  }
  const story = String(concept || "").trim();
  if (!story) throw new Error("A story concept is required to generate the storyboard");
  if (story.length > 2000) throw new Error("Story concept must be 2000 characters or fewer");
  const character = String(characterDescription || "").trim();
  if (character.length > 1000) throw new Error("Character description must be 1000 characters or fewer");

  const english = lyricLines(lyricsEnglish, "English");
  const spanish = lyricLines(lyricsSpanish, "Spanish");
  if (english.length !== spanish.length) {
    throw new Error("English and Spanish lyrics must contain the same number of corresponding lines");
  }
  const count = Math.ceil(duration / SCENE_SECONDS);
  if (count > 180) throw new Error("This production would require more than 180 generated scenes");

  const hash = createHash("sha256").update(id).digest();
  const seedBase = hash.readUInt32BE(0);
  const identity = character || "the same main character shown in the uploaded reference image";

  const scenes = Array.from({ length: count }, (_unused, index) => {
    const lyricIndex = Math.min(english.length - 1, Math.floor(index * english.length / count));
    const spanishIndex = Math.min(spanish.length - 1, Math.floor(index * spanish.length / count));
    const start = index * SCENE_SECONDS;
    const end = Math.min(duration, (index + 1) * SCENE_SECONDS);
    const lyricMoment = english[lyricIndex].slice(0, 280);
    return {
      index: index + 1,
      startSeconds: Number(start.toFixed(3)),
      endSeconds: Number(end.toFixed(3)),
      lyricEnglish: lyricMoment,
      lyricSpanish: spanish[spanishIndex].slice(0, 280),
      prompt: [
        "Cinematic animated short film, natural fluid character animation, coherent composition, detailed environment.",
        `Story: ${story}`,
        `Character continuity: ${identity}. Match the uploaded reference image for face, hair, clothing, age, body proportions, and color palette in every scene.`,
        `Scene ${index + 1} of ${count}. Visual interpretation of this lyric moment: "${lyricMoment}".`,
        sceneBeats[index % sceneBeats.length],
        "Keep the lead character clearly visible and anatomically consistent; no titles, captions, logos, or frozen frames."
      ].join(" ")
    };
  });

  return { scenes, seedBase };
}

export function createPilotStoryboard(input) {
  if (!Number.isFinite(input.duration) || input.duration < 19.8) {
    throw new Error("The song must be at least 19.8 seconds long to create a four-scene quality pilot");
  }
  const storyboard = createStoryboard(input);
  if (storyboard.scenes.length < PILOT_SCENE_COUNT) {
    throw new Error("The song must be at least 20 seconds long to create a four-scene quality pilot");
  }
  return {
    ...storyboard,
    scenes: storyboard.scenes.slice(0, PILOT_SCENE_COUNT).map((scene, index) => ({
      ...scene,
      index: index + 1,
      fullSceneIndex: scene.index,
      startSeconds: Number((index * SCENE_SECONDS).toFixed(3)),
      endSeconds: Number(((index + 1) * SCENE_SECONDS).toFixed(3))
    }))
  };
}

export function createWanWorkflow({
  prompt,
  referenceImage,
  seed,
  filenamePrefix,
  unet = "wan2.2_ti2v_5B_fp16.safetensors",
  clip = "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
  vae = "wan2.2_vae.safetensors"
}) {
  return buildWanWorkflow({
    prompt,
    image: referenceImage,
    seed,
    filenamePrefix,
    unet,
    clip,
    vae
  });
}
