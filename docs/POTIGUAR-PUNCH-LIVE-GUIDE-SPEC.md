# Especificação Técnica — Guia ao Vivo do Ponto Facial (Potiguar)

**Status:** Fase 1 implementada na branch `feat/punch-live-guide-phase1-20261206`  
**Escopo:** Arquitetura híbrida em 2 camadas para orientação humana em tempo real na tela `/punch`.

## 1. Princípios de Arquitetura e Privacidade

- **Zero envio de rosto/vídeo para LLMs externos:** a análise visual contínua roda 100% no cliente (Camada 1) e a prova de vida/reconhecimento continua exclusivamente no backend local (`dlib` + `analyze_passive_face_liveness`).
- **Meta de desempenho (< 10s):** a Camada 1 responde em `< 150 ms` sem handshake de nuvem e dispara a captura automaticamente quando o enquadramento fica estável.
- **Resiliência offline/sem cota:** falhas de rede ou ausência de cota Gemini nunca bloqueiam a batida de ponto.

## 2. Máquina de Estados do Guia Local (Camada 1)

```
IDLE
  └─(clique "Abrir câmera segura")─► CAMERA_READY
       └─(análise local ~5 FPS)─► ALIGNING (ajusta luz / distância / centro / 1 pessoa)
            └─(sinais estáveis >= 800ms)─► HOLDING (auto-captura ou clique manual)
                 └─(POST /punch)─► PROCESSING
                      ├─(HTTP 201)─► SUCCESS (confirmação falada + visual, reseta contador de falhas)
                      └─(HTTP 4xx/5xx)─► ERROR_RECOVERY (orientação específica via `guidance.voice_prompt`)
                                             └─(>= 2 falhas seguidas)─► gancho de escalonamento (Fase 2: Gemini Live áudio-only)
```

### Regras de Áudio (PT-BR)
- Desbloqueio de áudio no gesto do clique em `#start-camera` (compatível com iOS/Android).
- **Debounce:** só fala se o estado/diagnóstico persistir ou mudar de categoria.
- **Cooldown:** intervalo mínimo de 3.500 ms para repetir a mesma orientação.
- **Barge-in:** cancela imediatamente a fala anterior ao avançar de estado (`PROCESSING`, `SUCCESS`, `ERROR_RECOVERY`).
- **Legenda sincronizada:** toda orientação falada é espelhada em `#guide-caption` com alto contraste.

## 3. Contratos de API

### 3.1 `POST /punch` — Diagnósticos Granulares (Fase 1)
Além dos campos já existentes (`status`, `code`, `message`, `processing_ms`), as respostas de erro passam a incluir o bloco aditivo `guidance`:

```json
{
  "status": "error",
  "code": "too_dark",
  "message": "Ambiente muito escuro. Procure um local mais iluminado.",
  "processing_ms": 412,
  "guidance": {
    "voice_prompt": "Está muito escuro. Dê um passo para um local mais claro e tente de novo.",
    "recovery_action": "improve_light",
    "escalate_live_after": 2
  }
}
```

Códigos granulares produzidos por `analyze_passive_face_liveness`:
- `no_face` — nenhum rosto detectado nos quadros.
- `multiple_faces` — mais de uma pessoa na câmera.
- `too_dark` — brilho médio abaixo de `LIVENESS_MIN_BRIGHTNESS`.
- `too_bright` — brilho médio acima de `LIVENESS_MAX_BRIGHTNESS` (estouro/contraluz).
- `blurry_frame` — nitidez abaixo de `LIVENESS_MIN_SHARPNESS` (movimento/desfoque).
- `face_too_small` — área do rosto abaixo de `LIVENESS_MIN_FACE_RATIO` (muito longe).
- `inconsistent_face` — vetores faciais inconsistentes entre quadros.
- `liveness_failed` — sequência estática sem variação natural.
- `insufficient_quality_frames` — fallback quando não há causa única dominante.

### 3.2 Contrato Previsto — Fase 2 (Gemini Live Áudio-Only)
- `POST /punch/assistant/session-token`
  - Protegido por `station_token` vinculado ao escopo de `_configured_station_scope()` + cota diária por estação.
  - Entrada: `{ "error_code": "...", "consecutive_failures": 2, "punch_type": "ENTRADA", "retry_after_seconds": null }` (sem imagem, sem nome/CPF).
  - Sessão efêmera somente áudio, encerramento automático após 30 segundos de silêncio ou após confirmação do ponto.
