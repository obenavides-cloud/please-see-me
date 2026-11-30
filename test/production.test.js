import test from "node:test";
import assert from "node:assert/strict";
import { createStoryboard, createWanWorkflow, SCENE_FRAMES, SCENE_SECONDS } from "../server/production.js";

test("storyboard derives ordered scenes from the song duration and bilingual lyric lines", () => {
  const storyboard = createStoryboard({
    id: "production-test",
    duration: SCENE_SECONDS * 2 + 0.1,
    concept: "A child finds confidence at school",
    lyricsEnglish: "I walk alone\nA light begins to shine\nI find my way",
    lyricsSpanish: "Camino solo\nUna luz comienza a brillar\nEncuentro mi camino"
  });

  assert.equal(storyboard.scenes.length, 3);
  assert.equal(storyboard.scenes[0].index, 1);
  assert.equal(storyboard.scenes[0].lyricEnglish, "I walk alone");
  assert.equal(storyboard.scenes[2].lyricSpanish, "Encuentro mi camino");
  assert.match(storyboard.scenes[0].prompt, /uploaded reference image/);
  assert.ok(storyboard.scenes[2].endSeconds > storyboard.scenes[2].startSeconds);
});

test("storyboard rejects missing bilingual lyrics and clips requiring excessive scenes", () => {
  const input = {
    id: "production-test",
    duration: 10,
    concept: "A story",
    lyricsEnglish: "A line",
    lyricsSpanish: "Una frase"
  };
  assert.throws(() => createStoryboard({ ...input, lyricsEnglish: "" }), /English lyrics are required/);
  assert.throws(() => createStoryboard({ ...input, duration: 901 }), /15 minutes/);
});

test("Wan workflow matches the validated 5B I2V settings and reference image input", () => {
  const workflow = createWanWorkflow({
    prompt: "Keep the lead character consistent",
    referenceImage: "production-reference.png",
    seed: 8,
    filenamePrefix: "please-see-me/test/scene_001",
    videoFormat: "auto"
  });
  const byType = (type) => Object.values(workflow).find((node) => node.class_type === type).inputs;

  assert.equal(byType("UNETLoader").unet_name, "wan2.2_ti2v_5B_fp16.safetensors");
  assert.equal(byType("CLIPLoader").clip_name, "umt5_xxl_fp8_e4m3fn_scaled.safetensors");
  assert.equal(byType("CLIPLoader").type, "wan");
  assert.equal(byType("VAELoader").vae_name, "wan2.2_vae.safetensors");
  assert.equal(byType("Wan22ImageToVideoLatent").start_image[0], "4");
  assert.equal(byType("Wan22ImageToVideoLatent").width, 832);
  assert.equal(byType("Wan22ImageToVideoLatent").height, 480);
  assert.equal(byType("Wan22ImageToVideoLatent").length, SCENE_FRAMES);
  assert.equal(byType("ModelSamplingSD3").shift, 8);
  assert.equal(byType("KSampler").steps, 20);
  assert.equal(byType("KSampler").cfg, 5);
  assert.equal(byType("KSampler").sampler_name, "uni_pc");
  assert.equal(byType("KSampler").scheduler, "simple");
  assert.equal(byType("CreateVideo").fps, 24);
  assert.equal(byType("SaveVideo").format, "auto");
  assert.equal(byType("SaveVideo").codec, "auto");
});
