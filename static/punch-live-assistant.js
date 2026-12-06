(() => {
  "use strict";

  const WS_BASE =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

  const int16ToBase64 = (int16Array) => {
    const bytes = new Uint8Array(int16Array.buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary);
  };

  const base64ToInt16 = (base64) => {
    const binary = window.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Int16Array(bytes.buffer);
  };

  const downsampleFloat32ToInt16 = (input, inputRate, targetRate) => {
    if (inputRate <= targetRate) {
      const out = new Int16Array(input.length);
      for (let i = 0; i < input.length; i += 1) {
        const s = Math.max(-1, Math.min(1, input[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out;
    }
    const ratio = inputRate / targetRate;
    const length = Math.round(input.length / ratio);
    const out = new Int16Array(length);
    let offset = 0;
    for (let i = 0; i < length; i += 1) {
      const nextOffset = Math.min(input.length, Math.round((i + 1) * ratio));
      let acc = 0;
      let count = 0;
      for (let j = offset; j < nextOffset; j += 1) {
        acc += input[j];
        count += 1;
      }
      const s = Math.max(-1, Math.min(1, count ? acc / count : 0));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      offset = nextOffset;
    }
    return out;
  };

  let chimeAudioCtx = null;

  const scheduleFeedbackChime = (ctx, kind) => {
    const now = ctx.currentTime;
    const isError = kind === "error";
    const tones = isError
      ? [
          { freq: 220, start: 0, duration: 0.11, peakGain: 0.12 },
          { freq: 165, start: 0.1, duration: 0.12, peakGain: 0.12 },
        ]
      : [
          { freq: 587, start: 0, duration: 0.11, peakGain: 0.13 },
          { freq: 880, start: 0.095, duration: 0.125, peakGain: 0.13 },
        ];

    for (const tone of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const startAt = now + tone.start;
      const endAt = startAt + tone.duration;

      osc.type = "sine";
      osc.frequency.setValueAtTime(tone.freq, startAt);

      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.linearRampToValueAtTime(tone.peakGain, startAt + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, endAt);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.onended = () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch (_) {}
      };

      osc.start(startAt);
      osc.stop(endAt + 0.01);
    }
  };

  const playFeedbackChime = (kind = "success") => {
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return;
      if (!chimeAudioCtx || chimeAudioCtx.state === "closed") {
        chimeAudioCtx = new AudioContextCtor();
      }
      if (chimeAudioCtx.state === "running") {
        scheduleFeedbackChime(chimeAudioCtx, kind);
        return;
      }
      if (chimeAudioCtx.state === "suspended") {
        const ctxRef = chimeAudioCtx;
        ctxRef
          .resume()
          .then(() => {
            if (ctxRef.state === "running") {
              scheduleFeedbackChime(ctxRef, kind);
            }
          })
          .catch(() => {});
      }
    } catch (_) {}
  };

  const createPunchLiveAssistant = ({ tokenUrl, csrfToken, panel, statusEl }) => {
    let ws = null;
    let micStream = null;
    let audioCtx = null;
    let processor = null;
    let silenceTimer = null;
    let closingTimer = null;
    let closingScheduled = false;
    let currentAutoCloseSeconds = 30;
    let nextPlayTime = 0;
    let active = false;

    const setAssistantStatus = (msg) => {
      if (statusEl) statusEl.textContent = msg;
    };

    const resetSilenceTimer = (seconds) => {
      if (closingScheduled) return;
      window.clearTimeout(silenceTimer);
      silenceTimer = window.setTimeout(() => {
        stop("Sessão de ajuda encerrada automaticamente por inatividade.");
      }, Math.max(10, Number(seconds || 30)) * 1000);
    };

    const playPcm24k = (base64Pcm) => {
      if (!audioCtx) return;
      try {
        const pcm16 = base64ToInt16(base64Pcm);
        const buffer = audioCtx.createBuffer(1, pcm16.length, 24000);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < pcm16.length; i += 1) {
          channel[i] = pcm16[i] / 32768;
        }
        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);
        const startAt = Math.max(audioCtx.currentTime, nextPlayTime);
        source.start(startAt);
        nextPlayTime = startAt + buffer.duration;
      } catch (_) {}
    };

    const stop = (reasonText) => {
      active = false;
      closingScheduled = false;
      window.clearTimeout(silenceTimer);
      silenceTimer = null;
      window.clearTimeout(closingTimer);
      closingTimer = null;
      if (processor) {
        try { processor.disconnect(); } catch (_) {}
        processor = null;
      }
      if (micStream) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
      }
      if (ws) {
        try { ws.close(); } catch (_) {}
        ws = null;
      }
      if (audioCtx) {
        try { audioCtx.close(); } catch (_) {}
        audioCtx = null;
      }
      nextPlayTime = 0;
      if (reasonText) {
        setAssistantStatus(reasonText);
      } else if (panel) {
        panel.classList.add("hidden");
      }
    };

    const start = async ({
      errorCode = "manual_help",
      consecutiveFailures = 0,
      punchType = "ENTRADA",
      retryAfterSeconds = null,
    } = {}) => {
      if (active) return;
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        if (panel) panel.classList.remove("hidden");
        setAssistantStatus("Ajuda por voz exige HTTPS e microfone disponível.");
        return;
      }

      active = true;
      if (panel) panel.classList.remove("hidden");
      setAssistantStatus("Conectando atendente de voz (somente áudio)...");

      try {
        const resp = await fetch(tokenUrl, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-CSRFToken": csrfToken,
          },
          body: JSON.stringify({
            error_code: errorCode,
            consecutive_failures: consecutiveFailures,
            punch_type: punchType,
            retry_after_seconds: retryAfterSeconds,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.token) {
          stop(data.error || "Atendente de voz indisponível agora. Continue usando a câmera normalmente.");
          return;
        }

        const autoCloseSeconds = Number(data.auto_close_seconds || 30);
        currentAutoCloseSeconds = autoCloseSeconds;
        closingScheduled = false;
        try {
          micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch (micErr) {
          console.warn("punch_live_mic_fallback", micErr);
          micStream = null;
        }
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AudioContextCtor();
        if (audioCtx.state === "suspended") await audioCtx.resume();

        ws = new WebSocket(`${WS_BASE}?access_token=${encodeURIComponent(data.token)}`);
        ws.onopen = () => {
          resetSilenceTimer(autoCloseSeconds);
          ws.send(JSON.stringify({
            setup: {
              model: `models/${data.model}`,
              generationConfig: { responseModalities: ["AUDIO"] },
              systemInstruction: {
                parts: [{ text: data.system_instruction }],
              },
            },
          }));
          setAssistantStatus(
            micStream
              ? "Atendente conectada — pode falar sua dúvida."
              : "Atendente conectada (somente áudio de saída — microfone indisponível).",
          );

          if (micStream) {
            const source = audioCtx.createMediaStreamSource(micStream);
            processor = audioCtx.createScriptProcessor(4096, 1, 1);
            processor.onaudioprocess = (event) => {
              if (!ws || ws.readyState !== WebSocket.OPEN) return;
              const input = event.inputBuffer.getChannelData(0);
              const pcm16 = downsampleFloat32ToInt16(input, audioCtx.sampleRate, 16000);
              ws.send(JSON.stringify({
                realtimeInput: {
                  mediaChunks: [{
                    mimeType: "audio/pcm;rate=16000",
                    data: int16ToBase64(pcm16),
                  }],
                },
              }));
            };
            source.connect(processor);
            processor.connect(audioCtx.destination);
          }

          // Pede saudação imediata contextualizada ao erro
          ws.send(JSON.stringify({
            clientContent: {
              turns: [{
                role: "user",
                parts: [{ text: "Oi, preciso de orientação para bater o ponto agora." }],
              }],
              turnComplete: true,
            },
          }));
        };

        ws.onmessage = async (event) => {
          resetSilenceTimer(autoCloseSeconds);
          try {
            const raw = event.data instanceof Blob ? await event.data.text() : String(event.data || "");
            const msg = JSON.parse(raw);
            const parts = msg?.serverContent?.modelTurn?.parts || [];
            for (const part of parts) {
              if (part?.inlineData?.data && String(part.inlineData.mimeType || "").startsWith("audio/pcm")) {
                playPcm24k(part.inlineData.data);
              }
            }
          } catch (_) {}
        };

        ws.onerror = () => {
          stop("Não foi possível manter a conexão de voz. Siga as instruções na tela.");
        };

        ws.onclose = () => {
          if (active) stop("Atendimento de voz encerrado.");
        };
      } catch (err) {
        console.error("punch_live_assistant_failed", err);
        stop("Microfone indisponível ou permissão negada. Siga as orientações da tela.");
      }
    };

    const announceResult = ({
      ok = false,
      employeeName = "",
      punchType = "ENTRADA",
      message = "",
      errorCode = "",
    } = {}) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return false;
      }

      const normalizedType = String(punchType || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toUpperCase();
      const isSaida = normalizedType === "SAIDA";
      const punchLabel = isSaida ? "Saída" : "Entrada";
      const closingGreeting = isSaida ? "Bom descanso!" : "Bom trabalho!";
      const safeName = String(employeeName || "").trim();

      let promptText;
      if (ok === true) {
        promptText = safeName
          ? `Confirme em voz alta em uma frase curta e simpática: ${punchLabel} registrada com sucesso, ${safeName}! ${closingGreeting}`
          : `Confirme em voz alta em uma frase curta e simpática: ${punchLabel} registrada com sucesso! ${closingGreeting}`;
      } else {
        const details = [
          message ? `Mensagem: "${String(message).trim()}".` : "",
          errorCode ? `Código do erro: ${String(errorCode).trim()}.` : "",
        ]
          .filter(Boolean)
          .join(" ");
        promptText = details
          ? `O registro de ponto falhou. ${details} Oriente o colaborador em voz alta em 1 frase curta, clara e acolhedora sobre como prosseguir e aguarde a resposta dele.`
          : "O registro de ponto falhou. Oriente o colaborador em voz alta em 1 frase curta, clara e acolhedora para tentar novamente e aguarde a resposta dele.";
      }

      try {
        ws.send(
          JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: "user",
                  parts: [{ text: promptText }],
                },
              ],
              turnComplete: true,
            },
          }),
        );
      } catch (_) {
        return false;
      }

      if (ok === true) {
        closingScheduled = true;
        window.clearTimeout(silenceTimer);
        silenceTimer = null;
        window.clearTimeout(closingTimer);
        setAssistantStatus("Confirmando registro por voz...");
        closingTimer = window.setTimeout(() => {
          stop("Ponto registrado com sucesso. Atendimento encerrado.");
        }, 6000);
      } else {
        closingScheduled = false;
        window.clearTimeout(closingTimer);
        closingTimer = null;
        resetSilenceTimer(currentAutoCloseSeconds);
      }

      return true;
    };

    return {
      start,
      stop,
      isActive: () => active,
      announceResult,
      playFeedbackChime,
    };
  };

  window.PotiguarPunchAudio = { playFeedbackChime };
  window.PotiguarPunchLiveAssistant = { create: createPunchLiveAssistant };
})();
