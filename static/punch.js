(() => {
  "use strict";

  const app = document.getElementById("punch-app");
  const video = document.getElementById("video");
  const startCameraButton = document.getElementById("start-camera");
  const startVerificationButton = document.getElementById("start-verification");
  const challengePanel = document.getElementById("challenge-panel");
  const challengeText = document.getElementById("challenge-text");
  const challengeCountdown = document.getElementById("challenge-countdown");
  const statusElement = document.getElementById("status");
  const elapsedElement = document.getElementById("elapsed-time");
  const typeSelect = document.getElementById("tipo");
  const cameraShell = document.getElementById("camera-shell");
  const cameraStateText = document.getElementById("camera-state-text");
  const faceGuide = document.getElementById("face-guide");
  const guideCaption = document.getElementById("guide-caption");
  const toggleVoiceButton = document.getElementById("toggle-voice");
  const toggleAutoCaptureButton = document.getElementById("toggle-auto-capture");
  const helpLiveButton = document.getElementById("help-live-assistant");
  const liveAssistantPanel = document.getElementById("live-assistant-panel");
  const liveAssistantStatus = document.getElementById("live-assistant-status");
  const stopLiveButton = document.getElementById("stop-live-assistant");
  const feedbackOverlay = document.getElementById("punch-feedback-overlay");
  const feedbackTitle = document.getElementById("feedback-title");
  const feedbackEmployeeName = document.getElementById("feedback-employee-name");
  const feedbackMeta = document.getElementById("feedback-meta");

  if (
    !app ||
    !video ||
    !startCameraButton ||
    !startVerificationButton ||
    !challengePanel ||
    !challengeText ||
    !challengeCountdown ||
    !statusElement ||
    !elapsedElement ||
    !typeSelect
  ) {
    return;
  }

  const submitUrl = app.dataset.submitUrl;
  const challengeUrl = app.dataset.challengeUrl;
  const assistantTokenUrl = app.dataset.assistantTokenUrl || "";
  const assistantEnabled = app.dataset.assistantEnabled === "1";
  const csrfToken = app.dataset.csrfToken;
  const liveAssistant =
    assistantEnabled && assistantTokenUrl && window.PotiguarPunchLiveAssistant
      ? window.PotiguarPunchLiveAssistant.create({
          tokenUrl: assistantTokenUrl,
          csrfToken,
          panel: liveAssistantPanel,
          statusEl: liveAssistantStatus,
        })
      : null;
  let lastErrorCode = "manual_help";
  let lastRetryAfterSeconds = null;
  let stream = null;
  let cameraStarting = false;
  let busy = false;
  let elapsedTimer = null;
  let operationStarted = 0;

  // Fase 1 — Guia Local Instantâneo (máquina de estados + voz PT-BR + auto-captura)
  let voiceEnabled = true;
  let autoCaptureEnabled = true;
  let guideTimer = null;
  let guideBusy = false;
  let stableSince = 0;
  let lastSpokenKey = "";
  let lastSpokenAt = 0;
  let consecutiveFailures = 0;
  let cooldownUntil = 0;
  const analysisCanvas = document.createElement("canvas");
  analysisCanvas.width = 160;
  analysisCanvas.height = 120;
  const analysisCtx = analysisCanvas.getContext("2d", { willReadFrequently: true });
  const faceDetector =
    typeof window.FaceDetector === "function"
      ? new window.FaceDetector({ fastMode: true, maxDetectedFaces: 2 })
      : null;

  const setGuideState = (state, caption) => {
    if (faceGuide) faceGuide.dataset.guideState = state;
    if (guideCaption && caption) guideCaption.textContent = caption;
  };

  const cancelSpeech = () => {
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
  };

  let feedbackTimer = null;

  const hideFeedbackOverlay = () => {
    window.clearTimeout(feedbackTimer);
    feedbackTimer = null;
    if (feedbackOverlay) {
      feedbackOverlay.classList.add("hidden");
      feedbackOverlay.dataset.feedbackState = "idle";
    }
  };

  const showFeedbackOverlay = ({ state, title = "", employeeName = "", meta = "", durationMs = 4200 }) => {
    if (!feedbackOverlay) return;
    window.clearTimeout(feedbackTimer);
    if (feedbackTitle) feedbackTitle.textContent = title;
    if (feedbackEmployeeName) feedbackEmployeeName.textContent = employeeName;
    if (feedbackMeta) feedbackMeta.textContent = meta;
    feedbackOverlay.dataset.feedbackState = state;
    feedbackOverlay.classList.remove("hidden");
    feedbackTimer = window.setTimeout(hideFeedbackOverlay, durationMs);
  };

  const playChime = (kind) => {
    if (window.PotiguarPunchAudio?.playFeedbackChime) {
      window.PotiguarPunchAudio.playFeedbackChime(kind);
    } else if (liveAssistant?.playFeedbackChime) {
      liveAssistant.playFeedbackChime(kind);
    }
  };

  const speakGuide = (key, text, { force = false } = {}) => {
    // Árbitro de Voz Única: nunca sobrepõe a voz do navegador quando Gemini 4 Live está ativa
    if (liveAssistant && liveAssistant.isActive()) return;
    if (!voiceEnabled || !text || !("speechSynthesis" in window)) return;
    const now = performance.now();
    if (!force && key === lastSpokenKey && now - lastSpokenAt < 3500) return;
    if (!force && now - lastSpokenAt < 1200) return;
    lastSpokenKey = key;
    lastSpokenAt = now;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "pt-BR";
      utterance.rate = 1.04;
      window.speechSynthesis.speak(utterance);
    } catch (_) {}
  };

  const syncControlChips = () => {
    if (toggleVoiceButton) {
      toggleVoiceButton.setAttribute("aria-pressed", String(voiceEnabled));
      const label = toggleVoiceButton.querySelector("span");
      if (label) label.textContent = voiceEnabled ? "Voz guiada: ligada" : "Voz guiada: desligada";
    }
    if (toggleAutoCaptureButton) {
      toggleAutoCaptureButton.setAttribute("aria-pressed", String(autoCaptureEnabled));
      const label = toggleAutoCaptureButton.querySelector("span");
      if (label) {
        label.textContent = autoCaptureEnabled
          ? "Captura automática: ligada"
          : "Captura automática: desligada";
      }
    }
  };

  const stopGuideLoop = () => {
    window.clearInterval(guideTimer);
    guideTimer = null;
    stableSince = 0;
  };

  const analyzeLiveFrame = async () => {
    if (guideBusy || busy || !stream || !video.videoWidth || !video.videoHeight || !analysisCtx) {
      return;
    }
    if (performance.now() < cooldownUntil) return;
    guideBusy = true;
    try {
      analysisCtx.drawImage(video, 0, 0, analysisCanvas.width, analysisCanvas.height);
      const { data, width, height } = analysisCtx.getImageData(0, 0, analysisCanvas.width, analysisCanvas.height);
      let sum = 0;
      const pixelCount = width * height;
      for (let i = 0; i < data.length; i += 16) {
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
      const brightness = sum / (pixelCount / 4);

      if (brightness < 38) {
        stableSince = 0;
        setGuideState("aligning", "Ambiente escuro — procure um local mais claro");
        speakGuide("too_dark", "Está um pouco escuro. Dê um passo para um local mais claro.");
        return;
      }
      if (brightness > 225) {
        stableSince = 0;
        setGuideState("aligning", "Luz muito forte — evite contraluz atrás do rosto");
        speakGuide("too_bright", "A luz está muito forte atrás de você. Vire um pouco para a sombra.");
        return;
      }

      if (faceDetector) {
        const faces = await faceDetector.detect(video);
        if (!faces.length) {
          stableSince = 0;
          setGuideState("aligning", "Olhe de frente e centralize o rosto no guia");
          speakGuide("no_face", "Olhe de frente para a câmera e centralize o rosto.");
          return;
        }
        if (faces.length > 1) {
          stableSince = 0;
          setGuideState("error", "Apenas uma pessoa por vez diante da câmera");
          speakGuide("multiple_faces", "Uma pessoa por vez diante da câmera, por favor.");
          return;
        }
        const box = faces[0].boundingBox;
        const faceRatio = (box.width * box.height) / Math.max(1, video.videoWidth * video.videoHeight);
        const cx = (box.x + box.width / 2) / video.videoWidth;
        const cy = (box.y + box.height / 2) / video.videoHeight;

        if (faceRatio < 0.055) {
          stableSince = 0;
          setGuideState("aligning", "Chegue um pouco mais perto da câmera");
          speakGuide("move_closer", "Chegue um pouquinho mais perto da câmera.");
          return;
        }
        if (faceRatio > 0.58) {
          stableSince = 0;
          setGuideState("aligning", "Afaste um pouco o rosto da câmera");
          speakGuide("move_back", "Afaste um pouco o rosto da câmera.");
          return;
        }
        if (cx < 0.3 || cx > 0.7 || cy < 0.22 || cy > 0.78) {
          stableSince = 0;
          setGuideState("aligning", "Centralize o rosto dentro do guia");
          speakGuide("center_face", "Centralize o rosto dentro do guia.");
          return;
        }

        const now = performance.now();
        if (!stableSince) stableSince = now;
        setGuideState("ready", autoCaptureEnabled ? "Ótimo! Segure parado — capturando..." : "Ótimo! Pode tocar em Identificar e registrar ponto");
        if (autoCaptureEnabled && now - stableSince >= 800) {
          stableSince = 0;
          speakGuide("capturing", "Ótimo, segure parado.", { force: true });
          verifyAndPunch();
        }
      } else {
        setGuideState("ready", "Iluminação boa — centralize o rosto e toque em Identificar");
      }
    } catch (_) {
      // Falha silenciosa na heurística local nunca bloqueia a captura manual
    } finally {
      guideBusy = false;
    }
  };

  const startGuideLoop = () => {
    stopGuideLoop();
    guideTimer = window.setInterval(analyzeLiveFrame, 220);
  };

  const sleep = (milliseconds) =>
    new Promise((resolve) => window.setTimeout(resolve, milliseconds));

  const setStatus = (message, kind = "info") => {
    statusElement.textContent = message;
    statusElement.classList.toggle("text-red-700", kind === "error");
    statusElement.classList.toggle("text-green-700", kind === "success");
    statusElement.classList.toggle("text-gray-700", kind === "info");
  };

  const startTimer = () => {
    operationStarted = performance.now();
    window.clearInterval(elapsedTimer);
    elapsedTimer = window.setInterval(() => {
      elapsedElement.textContent = `${((performance.now() - operationStarted) / 1000).toFixed(1).replace(".", ",")}s`;
    }, 100);
  };

  const stopTimer = () => {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
    if (operationStarted) {
      elapsedElement.textContent = `${((performance.now() - operationStarted) / 1000).toFixed(1).replace(".", ",")}s`;
    }
  };

  const setBusy = (value) => {
    busy = value;
    startCameraButton.disabled = value;
    startVerificationButton.disabled = value || !stream;
    typeSelect.disabled = value;
  };

  const setCameraState = (active) => {
    app.dataset.cameraState = active ? "active" : "idle";
    if (cameraShell) cameraShell.classList.toggle("hidden", !active);
    if (cameraStateText) {
      cameraStateText.textContent = active
        ? "Câmera ativa"
        : "Captura segura e em tempo real";
    }
  };

  const stopCamera = () => {
    stopGuideLoop();
    hideFeedbackOverlay();
    cancelSpeech();
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      stream = null;
    }
    video.srcObject = null;
    video.classList.add("hidden");
    setCameraState(false);
    setGuideState("idle", "Centralize o rosto no guia");
  };

  const secureCameraAvailable = () =>
    window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);

  const startCamera = async () => {
    if (cameraStarting) return;
    if (!secureCameraAvailable()) {
      setStatus(
        "A câmera exige HTTPS no celular. Acesse o endereço https exibido pelo instalador e instale o certificado local.",
        "error",
      );
      return;
    }

    cameraStarting = true;
    startCameraButton.disabled = true;
    try {
      stopCamera();
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 640, max: 640 },
          height: { ideal: 480, max: 480 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
      video.classList.remove("hidden");
      setCameraState(true);
      startCameraButton.classList.add("hidden");
      startVerificationButton.classList.remove("hidden");
      startVerificationButton.disabled = false;
      setGuideState("aligning", "Centralize o rosto no guia");
      setStatus("Câmera pronta. Uma pessoa por vez diante do equipamento.");
      speakGuide("camera_ready", "Câmera pronta. Olhe de frente e centralize o rosto no guia.", { force: true });
      startGuideLoop();
    } catch (error) {
      console.error("secure_camera_failed", error);
      stopCamera();
      const message = error.name === "NotReadableError" || error.name === "TrackStartError"
        ? "A câmera está ocupada ou indisponível. Feche o aplicativo que a utiliza ou tente em outro dispositivo."
        : error.name === "NotAllowedError" || error.name === "PermissionDeniedError"
          ? "Permissão da câmera negada. Autorize o acesso nas configurações deste site."
          : error.name === "NotFoundError" || error.name === "DevicesNotFoundError"
            ? "Nenhuma câmera foi encontrada. Conecte uma câmera ou use outro dispositivo."
            : "Não foi possível iniciar a câmera. Confira a conexão e tente novamente.";
      setStatus(message, "error");
    } finally {
      cameraStarting = false;
      startCameraButton.disabled = false;
    }
  };

  const captureFrame = () =>
    new Promise((resolve, reject) => {
      if (!stream || !video.videoWidth || !video.videoHeight) {
        reject(new Error("camera_not_ready"));
        return;
      }
      const maxDimension = 480;
      const scale = Math.min(
        1,
        maxDimension / Math.max(video.videoWidth, video.videoHeight),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("frame_encode_failed"))),
        "image/jpeg",
        0.82,
      );
    });

  const parseResponse = async (response) => {
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return response.json();
    }
    const text = await response.text();
    return { message: text || "Resposta inválida do servidor." };
  };

  const requestChallenge = async () => {
    const response = await fetch(challengeUrl, {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) {
      throw new Error("challenge_request_failed");
    }
    return response.json();
  };

  const captureBurst = async (frameCount, intervalMs) => {
    const frames = [];
    for (let index = 0; index < frameCount; index += 1) {
      frames.push(await captureFrame());
      challengeCountdown.textContent = `Capturando ${index + 1}/${frameCount}`;
      if (index + 1 < frameCount) {
        await sleep(intervalMs);
      }
    }
    return frames;
  };

  const verifyAndPunch = async () => {
    if (busy || !stream) {
      return;
    }

    setBusy(true);
    stableSince = 0;
    hideFeedbackOverlay();
    startTimer();
    challengePanel.classList.remove("hidden");
    setGuideState("processing", "Segure parado — validando presença...");
    setStatus("Preparando prova de vida...");

    try {
      const challenge = await requestChallenge();
      challengeText.textContent = challenge.prompt;
      challengeCountdown.textContent = "Prepare-se";
      await sleep(650);

      const frames = await captureBurst(
        Number(challenge.frame_count || 6),
        Number(challenge.capture_interval_ms || 240),
      );
      challengeCountdown.textContent = "Identificando funcionário...";
      setStatus("Prova de vida capturada. Identificando funcionário...");

      const formData = new FormData();
      frames.forEach((frame, index) => {
        formData.append("frames", frame, `quadro-${index + 1}.jpg`);
      });
      formData.append("challenge_id", challenge.challenge_id);
      formData.append("tipo", typeSelect.value);
      formData.append("csrf_token", csrfToken);

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 12000);
      let response;
      try {
        response = await fetch(submitUrl, {
          method: "POST",
          body: formData,
          headers: { Accept: "application/json" },
          credentials: "same-origin",
          signal: controller.signal,
        });
      } finally {
        window.clearTimeout(timeoutId);
      }

      const data = await parseResponse(response);
      if (response.ok) {
        consecutiveFailures = 0;
        lastErrorCode = "manual_help";
        lastRetryAfterSeconds = null;
        cooldownUntil = performance.now() + 4500;
        const seconds = Number(data.processing_ms || 0) / 1000;
        const employeeName = String(data.user?.name || "").trim();
        const punchType = String(data.punch?.tipo || typeSelect.value || "ENTRADA").toUpperCase();
        const punchLabel = punchType === "SAIDA" ? "Saída" : "Entrada";
        const greeting = punchType === "SAIDA" ? "Bom descanso!" : "Bom trabalho!";
        const timeText = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
        const spokenSuccess = employeeName
          ? `${punchLabel} registrada com sucesso, ${employeeName}! ${greeting}`
          : `${punchLabel} registrada com sucesso! ${greeting}`;

        playChime("success");
        setGuideState("success", employeeName ? `${punchLabel} registrada — ${employeeName}` : data.message);
        showFeedbackOverlay({
          state: "success",
          title: "Ponto registrado com sucesso",
          employeeName: employeeName || "Colaborador identificado",
          meta: `${punchLabel} • ${timeText}`,
          durationMs: 4500,
        });
        setStatus(`${data.message} Processamento: ${seconds.toFixed(1).replace(".", ",")}s.`, "success");

        const announcedByLive = liveAssistant
          ? liveAssistant.announceResult({
              ok: true,
              employeeName,
              punchType,
              message: spokenSuccess,
            })
          : false;
        if (!announcedByLive) {
          speakGuide("punch_ok", spokenSuccess, { force: true });
        }
        challengeCountdown.textContent = data.target_met
          ? "Meta de desempenho atingida"
          : "Registro concluído; desempenho acima da meta";
      } else if (data.code === "duplicate_punch" && data.retry_after_seconds) {
        lastErrorCode = "duplicate_punch";
        lastRetryAfterSeconds = Number(data.retry_after_seconds);
        cooldownUntil = performance.now() + 4000;
        const voiceMsg = data.guidance?.voice_prompt || `${data.message} Aguarde ${data.retry_after_seconds} segundos.`;
        playChime("error");
        setGuideState("error", `${data.message} Aguarde ${data.retry_after_seconds}s.`);
        showFeedbackOverlay({
          state: "error",
          title: "Ponto já registrado",
          employeeName: "",
          meta: `Aguarde ${data.retry_after_seconds}s antes de registrar novamente.`,
          durationMs: 3800,
        });
        setStatus(`${data.message} Aguarde ${data.retry_after_seconds}s.`, "error");
        const announcedByLive = liveAssistant
          ? liveAssistant.announceResult({
              ok: false,
              punchType: typeSelect.value,
              message: voiceMsg,
              errorCode: "duplicate_punch",
            })
          : false;
        if (!announcedByLive) {
          speakGuide("duplicate_punch", voiceMsg, { force: true });
        }
        challengeCountdown.textContent = "Registro não duplicado";
      } else {
        consecutiveFailures += 1;
        lastErrorCode = data.code || "liveness_failed";
        lastRetryAfterSeconds = null;
        cooldownUntil = performance.now() + 3000;
        const voiceMsg = data.guidance?.voice_prompt || data.message || "Verificação não concluída. Tente novamente.";
        const escalateLimit = Number(data.guidance?.escalate_live_after || 2);
        const captionMsg = consecutiveFailures >= escalateLimit
          ? `${voiceMsg} ${liveAssistant ? "Ativando atendente de voz para ajudar..." : "Se continuar falhando, procure o encarregado."}`
          : voiceMsg;
        playChime("error");
        setGuideState("error", captionMsg);
        showFeedbackOverlay({
          state: "error",
          title: "Não foi possível registrar",
          employeeName: "",
          meta: data.message || voiceMsg,
          durationMs: 3800,
        });
        setStatus(data.message || "Verificação não concluída.", "error");
        if (liveAssistant && liveAssistant.isActive()) {
          liveAssistant.announceResult({
            ok: false,
            punchType: typeSelect.value,
            message: voiceMsg,
            errorCode: lastErrorCode,
          });
        } else if (liveAssistant && consecutiveFailures >= escalateLimit) {
          cancelSpeech();
          liveAssistant.start({
            errorCode: lastErrorCode,
            consecutiveFailures,
            punchType: typeSelect.value,
            retryAfterSeconds: lastRetryAfterSeconds,
          });
        } else {
          speakGuide(`err_${data.code || "generic"}`, captionMsg, { force: true });
        }
        challengeCountdown.textContent = "Tente novamente";
      }
    } catch (error) {
      console.error("live_punch_failed", error);
      consecutiveFailures += 1;
      cooldownUntil = performance.now() + 3000;
      playChime("error");
      if (error.name === "AbortError") {
        lastErrorCode = "timeout";
        const msg = "Demorou mais que o normal. Segure o rosto parado e tente de novo.";
        setGuideState("error", "Demorou mais que o normal. Tente novamente.");
        showFeedbackOverlay({ state: "error", title: "Tempo excedido", employeeName: "", meta: msg, durationMs: 3800 });
        setStatus("O processamento excedeu 12 segundos. Tente novamente.", "error");
        if (!(liveAssistant && liveAssistant.announceResult({ ok: false, punchType: typeSelect.value, message: msg, errorCode: "timeout" }))) {
          speakGuide("timeout", msg, { force: true });
        }
      } else {
        lastErrorCode = "network_error";
        const msg = "Falha de comunicação com o servidor. Tente novamente.";
        setGuideState("error", "Falha de comunicação. Tente novamente.");
        showFeedbackOverlay({ state: "error", title: "Falha de comunicação", employeeName: "", meta: msg, durationMs: 3800 });
        setStatus("Falha na prova de vida ou comunicação com o servidor.", "error");
        if (!(liveAssistant && liveAssistant.announceResult({ ok: false, punchType: typeSelect.value, message: msg, errorCode: "network_error" }))) {
          speakGuide("network_error", msg, { force: true });
        }
      }
      challengeCountdown.textContent = "Verificação interrompida";
    } finally {
      stopTimer();
      setBusy(false);
      window.setTimeout(() => challengePanel.classList.add("hidden"), 1800);
    }
  };

  if (toggleVoiceButton) {
    toggleVoiceButton.addEventListener("click", () => {
      voiceEnabled = !voiceEnabled;
      if (!voiceEnabled) cancelSpeech();
      syncControlChips();
    });
  }
  if (toggleAutoCaptureButton) {
    toggleAutoCaptureButton.addEventListener("click", () => {
      autoCaptureEnabled = !autoCaptureEnabled;
      stableSince = 0;
      syncControlChips();
    });
  }
  if (helpLiveButton && liveAssistant) {
    helpLiveButton.addEventListener("click", () => {
      cancelSpeech();
      liveAssistant.start({
        errorCode: lastErrorCode,
        consecutiveFailures,
        punchType: typeSelect.value,
        retryAfterSeconds: lastRetryAfterSeconds,
      });
    });
  }
  if (stopLiveButton && liveAssistant) {
    stopLiveButton.addEventListener("click", () => {
      liveAssistant.stop("");
    });
  }
  syncControlChips();

  startCameraButton.addEventListener("click", startCamera);
  startVerificationButton.addEventListener("click", verifyAndPunch);
  window.addEventListener("pagehide", () => {
    if (liveAssistant) liveAssistant.stop("");
    stopCamera();
    window.clearInterval(elapsedTimer);
  });

  if (secureCameraAvailable()) {
    setStatus("Clique em Abrir câmera segura para começar.");
  } else {

    setStatus(
      "Câmera bloqueada neste endereço. No celular, use o endereço HTTPS e confie no certificado local.",
      "error",
    );
  }
})();
