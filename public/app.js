let currentProductionId = null;
let billingApproved = false;
let hasEstimate = false;
let currentMode = "pilot";
let currentRecoverySelection = null;
let productionCanStart = false;
let polling = false;
let progressTerminal = false;

async function api(url, options = {}) {
  const isForm = options.body instanceof FormData;
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(isForm ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  if (!text.trim()) {
    throw new Error(`The server returned an empty response (HTTP ${response.status}). Please retry.`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`The server returned an invalid response (HTTP ${response.status}). Please retry.`);
  }
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[char]);
}

function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);
  return `${minutes}:${String(remaining).padStart(2, "0")}`;
}

function updateStartButton() {
  document.querySelector("#startProduction").disabled =
    !productionCanStart || !billingApproved || !hasEstimate ||
    !document.querySelector("#approveBudget").checked;
  document.querySelector("#approvePilot").disabled =
    !document.querySelector("#approvePilotQuality").checked;
}

function canRetryPilotStartup(production) {
  const capacityFailure = production.status === "failed" &&
    production.scenes?.length === 4 &&
    (production.completedScenes || 0) === 0 &&
    production.scenes.every((scene) => scene.status === "pending") &&
    /not enough free gpu|insufficient.*gpu|no available.*gpu|host machine/i.test(production.error || "");
  return production.status === "prepared" ||
    (production.status === "failed" && production.phase === "startup-failed") ||
    capacityFailure;
}

function updateProductionStartAction(production) {
  productionCanStart = canRetryPilotStartup(production);
  document.querySelector("#budgetApproval").hidden = !productionCanStart;
  document.querySelector("#startProduction").hidden = !productionCanStart;
  document.querySelector("#startProduction").textContent =
    production.status === "failed" ? "Retry four-scene pilot" :
      currentMode === "pilot" ? "Generate 20-second pilot" : "Generate full video";
}

async function refreshHealth() {
  try {
    const health = await api("/api/health");
    billingApproved = health.billingApproved;
    document.querySelector("#health").textContent = "Server active";
    document.querySelector("#runpodApi").textContent = health.runpodConfigured ? "Configured" : "Missing credentials";
    document.querySelector("#watchdogState").textContent =
      health.watchdogConfigured ? "Configured; verified before paid start" : "Required before paid start";
    document.querySelector("#maxBudget").textContent = `US$${health.maxBudgetUsd.toFixed(2)}`;
    if (!billingApproved) {
      document.querySelector("#health").textContent = "Paid start disabled";
    }
    updateStartButton();
  } catch {
    document.querySelector("#health").textContent = "Server disconnected";
  }
}

async function refreshPods() {
  try {
    const pods = await api("/api/runpod/pods");
    document.querySelector("#podState").textContent =
      pods.map((pod) => `${escapeHtml(pod.name || pod.id)}: ${escapeHtml(pod.desiredStatus)}`).join(", ") || "No Pods found";
  } catch (error) {
    document.querySelector("#podState").textContent = error.message;
  }
}

function showEstimate(estimate, error) {
  const element = document.querySelector("#estimate");
  const errorElement = document.querySelector("#estimateError");
  hasEstimate = Boolean(estimate);
  if (!estimate) {
    element.textContent = "";
    errorElement.hidden = !error;
    errorElement.textContent = error || "Could not estimate production cost.";
    updateStartButton();
    return;
  }
  errorElement.hidden = true;
  const liveGpu = estimate.gpuName
    ? `<span>Live selection: ${escapeHtml(estimate.gpuName)} · ${estimate.vramGb} GB VRAM · CUDA ${escapeHtml(estimate.availableCudaVersions.join(", "))} · GPU ${escapeHtml(estimate.gpuAvailability)} / data-center ${escapeHtml(estimate.availability)} stock at ${escapeHtml(estimate.dataCenterId)}</span>
       <span>Persistent volume verified at ${escapeHtml(estimate.globalMountPath)}</span>`
    : "";
  element.innerHTML = `
    <strong>Estimated GPU cost: US$${estimate.estimatedCostUsd.toFixed(2)}</strong>
    ${liveGpu}
    <span>${estimate.sceneCount} scenes · ${Math.ceil(estimate.estimatedGpuSeconds / 60)} estimated GPU minutes · US$${estimate.hourlyRateUsd.toFixed(2)}/hour</span>
    <span>Budget remaining before approval: US$${estimate.remainingUsd.toFixed(2)} (pilot limit US$${estimate.budgetLimitUsd.toFixed(2)})</span>
    <small>${escapeHtml(estimate.timingBasis)} · ${estimate.retryReserveFactor}× retry allowance · includes startup and shutdown margin. Actual cost can vary; the approved budget is enforced by a separately hosted watchdog.</small>`;
  updateStartButton();
}

function showStoryboard(production) {
  currentRecoverySelection = null;
  document.querySelector("#productionPanel").hidden = false;
  currentMode = production.mode || "pilot";
  updateProductionStartAction(production);
  const isPilotReview = production.status === "quality-review";
  const pilotReview = document.querySelector("#pilotReview");
  pilotReview.hidden = !production.pilotOutput;
  document.querySelector("#approvePilotQuality").closest("label").hidden = !isPilotReview;
  document.querySelector("#approvePilot").hidden = !isPilotReview;
  if (production.pilotOutput) {
    const preview = document.querySelector("#pilotPreview");
    if (preview.getAttribute("src") !== production.pilotOutput) preview.src = production.pilotOutput;
    const validation = production.pilotValidation;
    document.querySelector("#pilotValidation").textContent = validation
      ? `${validation.duration.toFixed(2)} seconds · ${validation.width}×${validation.height} · song excerpt with burned-in lyrics. Judge visual quality from this real rendered clip.`
      : "Pilot preview is available.";
  }
  if (!isPilotReview) document.querySelector("#approvePilotQuality").checked = false;
  document.querySelector("#productionSummary").innerHTML =
    `<p>${formatDuration(production.songDuration || production.duration)} song · ${production.scenes.length} generated animated scenes · ` +
    `scene-to-scene reference frames preserve character continuity · ${currentMode === "pilot" ? "pilot" : "full production"}</p>`;
  document.querySelector("#storyboard").innerHTML = production.scenes.map((scene) => `
    <details class="storyboard-scene">
      <summary>Scene ${scene.index} · ${formatDuration(scene.startSeconds)}–${formatDuration(scene.endSeconds)} · ${escapeHtml(scene.lyricEnglish)}</summary>
      <p>${escapeHtml(scene.prompt)}</p>
      <p class="help">${escapeHtml(scene.lyricSpanish)}</p>
    </details>`).join("");
  currentProductionId = production.id;
  document.querySelector("#progressPanel").hidden = false;
  renderProgress(production);
}

function renderProgress(production) {
  progressTerminal = ["quality-review", "completed", "failed"].includes(production.status);
  updateProductionStartAction(production);
  document.querySelector("#productionProgress").textContent =
    `${production.status.toUpperCase()} · ${production.progressMessage || production.phase || ""} · ` +
    `${production.completedScenes || 0}/${production.totalScenes || production.scenes.length} scenes`;
  const error = document.querySelector("#productionError");
  error.hidden = !production.error;
  error.textContent = production.error || "";
  document.querySelector("#sceneProgress").innerHTML = production.scenes.map((scene) => `
    <tr>
      <td>${scene.index}</td>
      <td>${formatDuration(scene.startSeconds)}–${formatDuration(scene.endSeconds)}</td>
      <td>${escapeHtml(scene.status)}${scene.error ? `<div class="error">${escapeHtml(scene.error)}</div>` : ""}</td>
      <td>${scene.attempts || 0}</td>
    </tr>`).join("");
  const output = document.querySelector("#finalOutput");
  if (production.status === "quality-review" && production.pilotOutput) {
    output.innerHTML = `<a class="button-link" href="${escapeHtml(production.pilotOutput)}" download>Download pilot preview</a>`;
  } else
  if (production.status === "completed" && production.output) {
    output.innerHTML = `
      <a class="button-link primary" href="${escapeHtml(production.output)}" download>Download 1080p MP4</a>
      <a class="button-link" href="${escapeHtml(production.subtitlesEnglish)}" download>English SRT</a>
      <a class="button-link" href="${escapeHtml(production.subtitlesSpanish)}" download>Spanish SRT</a>
      <span>${production.validation.duration.toFixed(2)} seconds · ${production.validation.width}×${production.validation.height} · song audio included · GPU stopped</span>`;
  }
  updateStartButton();
}

async function loadProduction(id) {
  const result = await api(`/api/production/${encodeURIComponent(id)}`);
  showStoryboard(result.production);
  await showProductionEstimate(result.production, result.estimate, result.estimateError);
  return result.production;
}

async function showProductionEstimate(production, estimate, error) {
  if (production.mode === "pilot" && canRetryPilotStartup(production)) {
    try {
      const liveEstimate = await api(
        `/api/production/${encodeURIComponent(production.id)}/recovery-estimate`
      );
      currentRecoverySelection = liveEstimate.selection;
      showEstimate(liveEstimate.estimate, null);
      return;
    } catch (estimateError) {
      currentRecoverySelection = null;
      showEstimate(null, estimateError.message);
      return;
    }
  }
  currentRecoverySelection = null;
  showEstimate(estimate, error);
}

async function waitForPreparation(id) {
  let result;
  do {
    result = await api(`/api/production/preparation/${encodeURIComponent(id)}`);
    if (result.status === "failed") throw new Error(result.error || "Storyboard preparation failed.");
    if (result.status === "preparing") {
      document.querySelector("#prepareMessage").textContent = result.message || "Preparing the storyboard...";
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } while (result.status === "preparing");
  return result;
}

async function loadLatestProduction() {
  try {
    const productions = await api("/api/productions");
    const active = productions.find((production) =>
      ["starting", "running", "assembling", "stopping"].includes(production.status)
    );
    const latest = active || productions[0];
    if (latest?.status === "preparing") {
      const result = await waitForPreparation(latest.id);
      showStoryboard(result.production);
      await showProductionEstimate(result.production, result.estimate, result.estimateError);
    } else if (latest) {
      await loadProduction(latest.id);
    }
  } catch (error) {
    document.querySelector("#prepareMessage").textContent = `Could not restore the last production: ${error.message}`;
  }
}

document.querySelector("#productionForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = document.querySelector("#prepareProduction");
  const message = document.querySelector("#prepareMessage");
  button.disabled = true;
  message.textContent = "Checking uploads and generating storyboard...";
  try {
    const accepted = await api("/api/production/prepare", {
      method: "POST",
      body: new FormData(event.currentTarget)
    });
    const result = await waitForPreparation(accepted.preparationId);
    showStoryboard(result.production);
    await showProductionEstimate(result.production, result.estimate, result.estimateError);
    progressTerminal = false;
    message.textContent = "Storyboard ready. Review the estimate and approve before rendering.";
    document.querySelector("#approveBudget").checked = false;
    updateStartButton();
  } catch (error) {
    message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#approveBudget").addEventListener("change", updateStartButton);
document.querySelector("#approvePilotQuality").addEventListener("change", updateStartButton);

document.querySelector("#approvePilot").addEventListener("click", async () => {
  const button = document.querySelector("#approvePilot");
  button.disabled = true;
  try {
    const result = await api(`/api/production/${encodeURIComponent(currentProductionId)}/approve-quality`, {
      method: "POST",
      body: JSON.stringify({ qualityApproved: true })
    });
    document.querySelector("#approveBudget").checked = false;
    showStoryboard(result.production);
    await showProductionEstimate(result.production, result.estimate, result.estimateError);
    document.querySelector("#prepareMessage").textContent =
      "Pilot quality approved. Review the full-production estimate, then explicitly approve its budget.";
  } catch (error) {
    document.querySelector("#estimateError").hidden = false;
    document.querySelector("#estimateError").textContent = error.message;
    button.disabled = false;
  }
});

document.querySelector("#startProduction").addEventListener("click", async () => {
  const button = document.querySelector("#startProduction");
  button.disabled = true;
  try {
    const result = await api(`/api/production/${encodeURIComponent(currentProductionId)}/start`, {
      method: "POST",
      body: JSON.stringify({ approved: true, selection: currentRecoverySelection })
    });
    showStoryboard(result.production);
    document.querySelector("#approveBudget").checked = false;
    await refreshPods();
  } catch (error) {
    document.querySelector("#approveBudget").checked = false;
    try {
      await loadProduction(currentProductionId);
    } catch {
      currentRecoverySelection = null;
    }
    document.querySelector("#estimateError").hidden = false;
    document.querySelector("#estimateError").textContent = error.message;
    updateStartButton();
  }
});

document.querySelector("#stopPod").addEventListener("click", async () => {
  if (!confirm("Stop the configured RunPod now? This will interrupt any active production.")) return;
  try {
    await api("/api/runpod/stop", { method: "POST", body: JSON.stringify({}) });
  } catch (error) {
    alert(error.message);
  }
  await refreshPods();
});

document.querySelector("#checkComfy").addEventListener("click", async () => {
  const state = document.querySelector("#comfyState");
  state.textContent = "Checking ComfyUI...";
  try {
    const result = await api("/api/comfy/status");
    state.textContent = `Connected · ${result.system?.device_name || "GPU ready"}`;
  } catch (error) {
    state.textContent = error.message;
  }
});

async function refreshProgress() {
  if (!currentProductionId || polling || progressTerminal) return;
  polling = true;
  try {
    const result = await api(`/api/production/${encodeURIComponent(currentProductionId)}`);
    renderProgress(result.production);
    if (result.production.status === "completed" || result.production.status === "failed") {
      await refreshPods();
    }
  } catch {
    // The next scheduled poll retries transient connection errors.
  } finally {
    polling = false;
  }
}

document.querySelector("#approveBudget").checked = false;
refreshHealth();
refreshPods();
loadLatestProduction();
setInterval(refreshHealth, 15000);
setInterval(refreshProgress, 3000);
