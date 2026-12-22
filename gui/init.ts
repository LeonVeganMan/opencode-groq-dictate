import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import {
  DEFAULT_MODEL,
  MAX_SECONDS,
  MODELS,
  RPM_LIMIT,
  SAMPLE_RATE,
  audioSeconds,
  cost,
  logLine,
  parseConfig,
  peakDbfs,
  recentRpm,
  summarize,
  type Model,
  type Totals,
} from "./voice.ts"

// Desktop counterpart of the TUI dictation commands: alt+v toggles a host
// microphone capture, the WAV goes to Groq as multipart form data, and the
// transcription is inserted at the composer caret (nothing is sent unless
// you stop with the submit command). Settings live in the host Store, shared
// by every Desktop window; the TUI keeps its own storage.
export default plugin.defineWindow((ctx) => {
  const Audio = ctx.GetService("Audio")
  const Composer = ctx.GetService("Composer")
  const Http = ctx.GetService("Http")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const Store = ctx.GetService("Store")
  const Commands = ctx.GetService("Commands")
  const Process = ctx.GetService("Process")
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()

  const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
  const COST_LOG = "~/.cache/groq-dictate-costs.log"
  const apiKeyStore = Store.Value<string>("apiKey", "")
  const modelStore = Store.Value<string>("model", DEFAULT_MODEL)
  const languageStore = Store.Value<string>("language", "it")
  const rpmStore = Store.Value<number[]>("rpm", [])
  const quotaStore = Store.Value<{ remaining: number; limit: number }>("quota", { remaining: 0, limit: 0 })

  let costTotals: Totals = { today: 0, total: 0, todayCount: 0 }
  void Process.RunAsync({ program: "sh", args: ["-c", `cat ${COST_LOG} 2>/dev/null`], timeout: 10 })
    .then((res) => {
      costTotals = summarize(res.stdout || "", new Date())
    })
    .catch(() => {})

  let handle: any = null
  let busy = false
  let phase: "idle" | "recording" | "transcribing" = "idle"
  let recordStart = 0
  let ticker: ReturnType<typeof setInterval> | null = null

  const fmtElapsed = (ms: number) => {
    const s = Math.floor(ms / 1000)
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
  }
  function stopTicker() {
    if (ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }
  function startTicker() {
    stopTicker()
    ticker = setInterval(() => {
      if (phase === "recording" && Composer.Active())
        Composer.SetGhostText(`● ${fmtElapsed(Date.now() - recordStart)}`)
    }, 1000)
  }

  const settings = () =>
    parseConfig({ apiKey: apiKeyStore.Get(), model: modelStore.Get(), language: languageStore.Get() })

  async function askKey(): Promise<string> {
    const apiKey = await Dialog.PromptAsync({ title: "Groq API key", placeholder: "gsk_...", secret: true })
    if (!apiKey?.trim()) return ""
    apiKeyStore.Set(apiKey.trim())
    return apiKey.trim()
  }

  function multipart(model: string, language: string, wav: Uint8Array) {
    const boundary = `----groq-dictate-${Date.now()}`
    const enc = new TextEncoder()
    const chunks: Uint8Array[] = []
    const push = (text: string) => chunks.push(enc.encode(text))
    push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n`)
    chunks.push(wav)
    push(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n`)
    if (language !== "auto") push(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${language}\r\n`)
    push(`--${boundary}--\r\n`)
    const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.length
    }
    return { boundary, body }
  }

  async function transcribe(wav: Uint8Array, submit: boolean) {
    const { apiKey, language, model } = settings()
    const key = apiKey || (await askKey())
    if (!key) return

    const peak = peakDbfs(wav)
    if (peak > -0.5) Toast.Info("Audio clips at 0 dB: lower the mic gain")
    else if (peak < -35) Toast.Info("Audio is very quiet: raise the mic gain")

    const stamps = recentRpm(rpmStore.Get(), Date.now())
    if (stamps.length >= RPM_LIMIT) {
      Toast.Error(`Groq free tier: ${RPM_LIMIT}/min reached, wait a moment`)
      return
    }
    rpmStore.Set([...stamps, Date.now()])

    if (Composer.Active()) Composer.SetGhostText("Transcribing…")
    const { boundary, body } = multipart(model, language, wav)
    const res = await Http.FetchAsync({
      url: GROQ_URL,
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": `multipart/form-data; boundary=${boundary}` },
      bytes: body,
      timeout: 60,
    })
    const quotaLimit = Number(res.headers["x-ratelimit-limit-requests"] || 0)
    const quotaRemaining = Number(res.headers["x-ratelimit-remaining-requests"] || 0)
    if (quotaLimit > 0) quotaStore.Set({ remaining: quotaRemaining, limit: quotaLimit })
    if (res.status === 401) {
      apiKeyStore.Set("")
      Toast.Error("Groq API key rejected")
      return
    }
    if (!res.ok) {
      Toast.Error(`Groq ${res.status}`, (res.text || "").slice(0, 200))
      return
    }
    const text = ((res.json as { text?: string } | undefined)?.text ?? "").trim()
    if (!text) {
      Toast.Info("Nothing transcribed")
      return
    }
    if (!Composer.Active()) {
      Toast.Error("No composer is open", "Open a session or draft, then dictate again")
      return
    }
    const seconds = audioSeconds(wav.length)
    const usd = cost(seconds, model)
    costTotals = { today: costTotals.today + usd, total: costTotals.total + usd, todayCount: costTotals.todayCount + 1 }
    const line = `${logLine(new Date(), seconds, usd, model)}\n`
    const quoted = `'${line.replaceAll("'", "'\\''")}'`
    void Process.RunAsync({
      program: "sh",
      args: ["-c", `mkdir -p ~/.cache && printf %s ${quoted} >> ${COST_LOG}`],
      timeout: 10,
    }).catch(() => {})
    let submitted = false
    if (submit) {
      // prompt.submit is outside the server-write Commands.Run allowlist, so
      // send the message directly; paste + legacy submit is the fallback.
      try {
        const routed = Sessions.Routed()
        if (routed?.id) {
          const res = await Server.RequestAsync("POST", `/api/session/${routed.id}/message`, {
            role: "user",
            parts: [{ type: "text", text }],
          })
          submitted = Boolean((res as { ok?: boolean } | undefined)?.ok)
        }
      } catch {}
    }
    if (!submitted) {
      Composer.InsertText(text)
      Composer.Focus()
      if (submit) {
        try {
          submitted = Commands.Run("prompt.submit")
        } catch {}
      }
    }
    changed.Fire()
    Toast.Success(
      submitted ? "Sent" : submit ? "Pasted, review it (submit unavailable)" : "Pasted, review it",
      quotaLimit > 0
        ? `${seconds.toFixed(1)}s · $${usd.toFixed(4)} · ${quotaLimit - quotaRemaining} today, ${quotaRemaining} left`
        : `${seconds.toFixed(1)}s · $${usd.toFixed(4)}`,
    )
  }

  async function toggle(submit = false) {
    if (busy) return
    if (handle) {
      const capture = handle
      handle = null
      busy = true
      phase = "transcribing"
      try {
        const wav = await capture.StopAsync()
        await transcribe(wav, submit)
      } catch (error) {
        Toast.Error("Dictation failed", String(error))
      } finally {
        busy = false
        phase = "idle"
        stopTicker()
        Composer.ClearGhostText()
      }
      return
    }
    if (!settings().apiKey && !(await askKey())) return
    busy = true
    try {
      handle = await Audio.StartCaptureAsync({ format: "wav", sampleRate: SAMPLE_RATE, channels: 1, maxSeconds: MAX_SECONDS })
      if (!handle) {
        Toast.Error("Microphone unavailable")
        return
      }
      phase = "recording"
      recordStart = Date.now()
      if (Composer.Active()) Composer.SetGhostText("● 0:00")
      startTicker()
      Toast.Info("Recording — toggle again to stop")
    } catch (error) {
      Toast.Error("Microphone unavailable", String(error))
    } finally {
      busy = false
    }
  }

  async function cancel() {
    if (!handle || busy) return
    const capture = handle
    handle = null
    phase = "idle"
    stopTicker()
    Composer.ClearGhostText()
    try {
      await capture.StopAsync()
    } catch {
      // Discarding the take: nothing to report.
    }
    Toast.Info("Dictation cancelled")
  }

  ctx.AddComposerPill({
    id: "dictate",
    show: () =>
      phase === "recording"
        ? { label: `● Dictating ${fmtElapsed(Date.now() - recordStart)} — click to stop` }
        : phase === "transcribing"
          ? { label: "… Transcribing", title: "Groq Whisper is transcribing" }
          : null,
    run: () => void toggle(false),
  })

  ctx.AddCommand({
    id: "toggle",
    title: "Dictate (Groq)",
    group: "Groq Dictate",
    bind: "alt+v",
    slash: { name: "dictate" },
    run: () => void toggle(false),
  })
  ctx.AddCommand({
    id: "toggleSubmit",
    title: "Dictate (Groq) and submit",
    group: "Groq Dictate",
    bind: "ctrl+alt+v",
    slash: { name: "dictate-send" },
    run: () => void toggle(true),
  })
  ctx.AddCommand({
    id: "cancel",
    title: "Dictate (Groq) cancel",
    group: "Groq Dictate",
    slash: { name: "dictate-cancel" },
    run: () => void cancel(),
  })

  ctx.AddSettingsPage({
    id: "settings",
    title: "Groq dictation",
    render: (view: any) =>
      view.Memo("groq-settings", `${changed.Version()}`, () => {
        const current = settings()
        return ui.col({ gap: 10, pad: 12 }, [
          ui.text("Groq dictation", { weight: "semibold" }),
          ui.settingsRow(
            { id: "apiKey", title: "API key" },
            ui.row({ gap: 8 }, [
              ui.text(current.apiKey ? "API key set" : "No API key", { color: "text-weak" }),
              ui.button({
                text: current.apiKey ? "Change" : "Set API key",
                size: "small",
                onPress: view.Handler(() => void askKey().then(() => changed.Fire())),
              }),
            ]),
          ),
          ui.settingsRow(
            { id: "model", title: "Model" },
            ui.segmented({
              items: MODELS.map((model: Model) => ({ id: model, label: model.replace("whisper-", "") })),
              value: current.model,
              showLabels: true,
              onChange: view.Handler((event: any) => {
                modelStore.Set(event.value)
                changed.Fire()
              }),
            }),
          ),
          ui.settingsRow(
            { id: "language", title: "Language" },
            ui.segmented({
              items: [
                { id: "it", label: "Italiano" },
                { id: "en", label: "English" },
                { id: "auto", label: "Auto" },
              ],
              value: current.language,
              showLabels: true,
              onChange: view.Handler((event: any) => {
                languageStore.Set(event.value)
                changed.Fire()
              }),
            }),
          ),
          ui.text("Toggle with alt+v, send with ctrl+alt+v. The key stays in Desktop's plugin storage.", {
            color: "text-weak",
          }),
          ui.settingsRow(
            { id: "quota", title: "Quota (requests)" },
            ui.text(
              quotaStore.Get().limit > 0 ? `${quotaStore.Get().remaining} / ${quotaStore.Get().limit} remaining` : "—",
              { color: "text-weak", mono: true },
            ),
          ),
          ui.settingsRow(
            { id: "cost", title: "Cost" },
            ui.text(`today $${costTotals.today.toFixed(4)} · total $${costTotals.total.toFixed(4)} (${costTotals.todayCount} today)`, {
              color: "text-weak",
              mono: true,
            }),
          ),
        ])
      }),
  })
})
