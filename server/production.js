import { createHash } from "node:crypto";

export const SCENE_SECONDS = 121 / 24;
export const SCENE_WIDTH = 832;
export const SCENE_HEIGHT = 480;
export const SCENE_FRAMES = 121;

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

export function createWanWorkflow({ prompt, referenceImage, seed, filenamePrefix, videoFormat = "auto" }) {
  return {
    "1": {
      class_type: "UNETLoader",
      inputs: { unet_name: "wan2.2_ti2v_5B_fp16.safetensors", weight_dtype: "default" }
    },
    "2": {
      class_type: "CLIPLoader",
      inputs: {
        clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
        type: "wan",
        device: "default"
      }
    },
    "3": {
      class_type: "VAELoader",
      inputs: { vae_name: "wan2.2_vae.safetensors" }
    },
    "4": {
      class_type: "LoadImage",
      inputs: { image: referenceImage }
    },
    "5": {
      class_type: "CLIPTextEncode",
      inputs: { clip: ["2", 0], text: prompt }
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: {
        clip: ["2", 0],
        text: "static image, frozen frame, flicker, inconsistent face, changing clothes, extra limbs, distorted hands, text, subtitles, watermark"
      }
    },
    "7": {
      class_type: "ModelSamplingSD3",
      inputs: { model: ["1", 0], shift: 8 }
    },
    "8": {
      class_type: "Wan22ImageToVideoLatent",
      inputs: {
        vae: ["3", 0],
        start_image: ["4", 0],
        width: SCENE_WIDTH,
        height: SCENE_HEIGHT,
        length: SCENE_FRAMES,
        batch_size: 1
      }
    },
    "9": {
      class_type: "KSampler",
      inputs: {
        model: ["7", 0],
        positive: ["5", 0],
        negative: ["6", 0],
        latent_image: ["8", 0],
        seed,
        steps: 20,
        cfg: 5,
        sampler_name: "uni_pc",
        scheduler: "simple",
        denoise: 1
      }
    },
    "10": {
      class_type: "VAEDecode",
      inputs: { samples: ["9", 0], vae: ["3", 0] }
    },
    "11": {
      class_type: "CreateVideo",
      inputs: { images: ["10", 0], fps: 24 }
    },
    "12": {
      class_type: "SaveVideo",
      inputs: {
        video: ["11", 0],
        filename_prefix: filenamePrefix,
        format: videoFormat,
        codec: "auto"
      }
    }
  };
}
