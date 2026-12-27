// Голосовой плагин OpenCode: STT = whisper.cpp, TTS = Piper (оба локальные, без интернета).
// Инструменты: voice_speak, voice_transcribe. Команды: /say, /listen.
// RPC voice.start/voice.stop — для GUI-кнопки диктовки (gui/init.js, пилюля в композере).
//
// Все внешние бинарники настраиваются через options плагина в opencode.json, пример:
//   {
//     "package": "./plugins/voice",
//     "options": {
//       "whisper": "C:/tools/whisper.cpp/build/bin/Release/whisper-cli.exe",
//       "whisperModel": "C:/models/ggml-large-v3.bin",
//       "vadModel": "C:/models/ggml-silero-v5.1.2.bin",
//       "piperModel": "C:/voices/ru_RU-dmitri-medium.onnx",
//       "python": "python",
//       "language": "ru"
//     }
//   }
// ffmpeg/ffplay по умолчанию берутся из PATH (winget install Gyan.FFmpeg кладёт их туда).
// processGuard (необязательно) — путь к process-guard.mjs (Job Object guard, чтобы дочерние
// процессы умирали вместе с сервером); без него используется обычный child_process.spawn.
import { Plugin } from "@opencode/plugin"
import { Voice } from "./rpc.js"
import { spawn as nodeSpawn } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

let spawn = nodeSpawn // подменяется на guardSpawn, если задан options.processGuard
let initGuard = () => {}

let BIN = {} // заполняется в setup() из ctx.options
function missingBin(name, path, option) {
  return new Error(`${name} не найден: «${path}». Укажи "${option}" в options плагина (opencode.json) и перезапусти OpenCode.`)
}

// Диагностика: каждый шаг дописывается в voice-diag.log в temp-каталоге текущего пользователя,
// чтобы было видно, дошёл ли клик GUI до сервера, когда renderer-логов нет.
const DIAG_PATH = join(tmpdir(), "opencode-voice-diag.log")
function diag(step, extra) {
  const line = `${new Date().toISOString()} ${step}${extra ? " " + extra : ""}\n`
  appendFile(DIAG_PATH, line, "utf8").catch(() => {})
}

function run(cmd, args, { timeout = 120000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal })
    } catch (e) {
      return reject(e)
    }
    let out = ""
    let err = ""
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill()
      reject(new Error(`timeout after ${Math.round(timeout / 1000)}s`))
    }, timeout)
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("error", (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code === 0) resolve({ out, err })
      else reject(new Error(`exit ${code}: ${err.slice(-800)}`))
    })
  })
}

// TTS: piper через python (-m piper) или через отдельный piper.exe (options.piper).
async function speak(opts, text, play) {
  if (!BIN.piperModel) throw missingBin("Модель Piper", BIN.piperModel ?? "", "piperModel")
  if (!existsSync(BIN.piperModel)) throw missingBin("Модель Piper", BIN.piperModel, "piperModel")
  const dir = await mkdtemp(join(tmpdir(), "opvoice-"))
  const txt = join(dir, "in.txt")
  const wav = join(dir, "out.wav")
  await writeFile(txt, text.trim(), "utf8")
  const args = ["-m", BIN.piperModel, "-i", txt, "-f", wav]
  const speed = Number(opts.speed) || 1
  if (speed !== 1) args.push("--length-scale", String(speed))
  if (BIN.piper) {
    await run(BIN.piper, args, { timeout: 300000 })
  } else {
    await run(BIN.python, ["-m", "piper", ...args], { timeout: 300000 })
  }
  if (play !== false) {
    const p = spawn(BIN.ffplay, ["-nodisp", "-autoexit", "-loglevel", "quiet", wav], {
      windowsHide: true,
      stdio: "ignore",
      detached: true,
    })
    p.unref()
  }
  return wav
}

// Уровень записанного WAV: -91 дБ = микрофон писал тишину (устройство занято/выключено).
async function wavStats(path) {
  try {
    const { err } = await run(BIN.ffmpeg, ["-hide_banner", "-i", path, "-af", "volumedetect", "-f", "null", "-"], { timeout: 30000 })
    const mean = (err.match(/mean_volume:\s*(-?[\d.]+)/) || [])[1]
    const max = (err.match(/max_volume:\s*(-?[\d.]+)/) || [])[1]
    return `mean=${mean ?? "?"}dB max=${max ?? "?"}dB`
  } catch (e) {
    return `stats_fail=${String(e?.message ?? e).slice(0, 80)}`
  }
}

async function transcribe(opts, inputPath, language, signal, inputArgs = []) {
  if (!existsSync(BIN.whisperModel)) throw missingBin("Модель whisper.cpp", BIN.whisperModel, "whisperModel")
  const dir = await mkdtemp(join(tmpdir(), "opvoice-"))
  const wav = join(dir, "in16k.wav")
  await run(
    BIN.ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", ...inputArgs, "-i", inputPath, "-ar", "16000", "-ac", "1", wav],
    { timeout: 120000, signal },
  )
  diag("wav16k", await wavStats(wav))
  const base = join(dir, "tr")
  // --vad + silero отсекает тишину: без неё large-v3 на шуме/паузе выдаёт галлюцинации
  // ("Редактор субтитров А.Семкин..."); проверено: тишина -> пусто, речь -> тот же текст.
  const vad = BIN.vadModel && existsSync(BIN.vadModel) ? ["--vad", "-vm", BIN.vadModel] : []
  diag("whisper.args", `vad=${vad.length ? 1 : 0} model=${existsSync(BIN.whisperModel) ? 1 : 0}`)
  try {
    await run(
      BIN.whisper,
      ["-m", BIN.whisperModel, "-l", language || opts.language || "ru", ...vad, "-sns", "-f", wav, "-otxt", "-of", base],
      { timeout: 600000, signal },
    )
  } catch (e) {
    diag("whisper.fail", String(e?.message ?? e).slice(0, 300).replace(/\s+/g, " "))
    throw e
  }
  const text = (await readFile(`${base}.txt`, "utf8")).trim()
  diag("text", JSON.stringify(text.slice(0, 120)))
  setTimeout(() => rm(dir, { recursive: true, force: true }).catch(() => {}), 5000).unref()
  return text
}

// --- Выбор микрофона: список устройств dshow + сохранённый выбор (mic.json рядом с плагином)
const SETTINGS_PATH = join(dirname(fileURLToPath(import.meta.url)), "mic.json")
let selectedMic = "" // "" = авто

async function loadSettings() {
  try {
    const j = JSON.parse(await readFile(SETTINGS_PATH, "utf8"))
    if (typeof j.mic === "string") selectedMic = j.mic
  } catch {}
}
async function saveSettings() {
  try {
    await writeFile(SETTINGS_PATH, JSON.stringify({ mic: selectedMic }), "utf8")
  } catch {}
}

// ffmpeg dshow печатает список в stderr; берём строки '"имя" (audio)' до секции DirectVideo
async function listMics() {
  const { err } = await run(BIN.ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { timeout: 30000 })
  const names = []
  for (const line of err.split("\n")) {
    if (/DirectVideo devices/i.test(line)) break
    const m = line.match(/"(.+?)"\s*\(audio\)/)
    if (m) names.push(m[1])
  }
  return names
}

let cachedMic
// ffmpeg dshow не понимает @device:paudio в этой сборке — определяем микрофон по списку устройств
async function autoMic() {
  if (cachedMic !== undefined) return cachedMic
  try {
    const names = await listMics()
    cachedMic = names.find((n) => /микроф|mic/i.test(n)) || names[0] || ""
  } catch {
    cachedMic = ""
  }
  return cachedMic
}
async function resolveMic(mic) {
  const want = mic || selectedMic
  if (want) return want
  return autoMic()
}

async function record(seconds, mic, signal) {
  const dir = await mkdtemp(join(tmpdir(), "opvoice-"))
  const wav = join(dir, "rec.wav")
  const dev = await resolveMic(mic)
  if (!dev) throw new Error("микрофон не найден (ffmpeg dshow list пуст)")
  await run(
    BIN.ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", "-f", "dshow", "-i", `audio=${dev}`, "-t", String(seconds), "-ar", "16000", "-ac", "1", wav],
    { timeout: (seconds + 30) * 1000, signal },
  )
  return wav
}

// --- Интерактивная запись для GUI-кнопки: ffmpeg пишет 16k моно WAV, стоп по букве "q" в stdin
// (иначе заголовок WAV останется битым), запасной kill через 3 с. Авто-стоп по maxSec.
const MAX_REC_SECONDS = 120
let activeRec = null // { child, wav, dir, mic, timer, closed }

function startRec(micOpt) {
  if (activeRec) return Promise.reject(new Error("запись уже идёт"))
  return resolveMic(micOpt).then((dev) => {
    if (!dev) throw new Error("no_mic")
    return mkdtemp(join(tmpdir(), "opvoice-")).then((dir) => {
      const wav = join(dir, "rec.wav")
      const child = spawn(
        BIN.ffmpeg,
        ["-hide_banner", "-loglevel", "error", "-y", "-f", "dshow", "-i", `audio=${dev}`, "-ar", "16000", "-ac", "1", wav],
        { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] },
      )
      let err = ""
      child.stderr.on("data", (d) => (err += d))
      const closed = new Promise((resolve) => child.on("close", () => resolve()))
      const rec = { child, wav, dir, mic: dev, closed, stopped: false }
      rec.timer = setTimeout(() => stopRec().catch(() => {}), MAX_REC_SECONDS * 1000)
      activeRec = rec
      child.on("close", () => {
        if (activeRec === rec) activeRec = null
      })
      return rec
    })
  })
}

async function stopRec() {
  const rec = activeRec
  if (!rec) throw new Error("not_recording")
  activeRec = null
  clearTimeout(rec.timer)
  rec.stopped = true
  try {
    rec.child.stdin.write("q")
    rec.child.stdin.end()
  } catch {}
  // ждём корректного закрытия WAV-заголовка максимум 3 с
  await Promise.race([rec.closed, new Promise((r) => setTimeout(r, 3000))])
  await new Promise((r) => setTimeout(r, 150))
  if (rec.child.exitCode === null) {
    rec.child.kill()
    await Promise.race([rec.closed, new Promise((r) => setTimeout(r, 1000))])
  }
  return rec
}

export default Plugin.define({
  id: "voice-local",
  async setup(ctx) {
    const opts = ctx.options || {}
    BIN = {
      ffmpeg: opts.ffmpeg || "ffmpeg",
      ffplay: opts.ffplay || "ffplay",
      whisper: opts.whisper || "whisper-cli",
      whisperModel: opts.whisperModel || "",
      vadModel: opts.vadModel || "",
      python: opts.python || "python",
      piper: opts.piper || "", // piper.exe (альтернатива python -m piper)
      piperModel: opts.piperModel || "",
    }
    if (opts.processGuard && existsSync(opts.processGuard)) {
      try {
        const m = await import(pathToFileURL(opts.processGuard).href)
        if (typeof m.guardSpawn === "function") spawn = m.guardSpawn
        if (typeof m.initGuard === "function") initGuard = m.initGuard
      } catch (e) {
        console.log("[voice] processGuard не загрузился:", String(e?.message ?? e).slice(0, 200))
      }
    }
    initGuard() // поднять Job Object-хелпер (если guard подключён) + убрать сирот прошлых запусков
    console.log("[voice] loaded: whisper.cpp + piper (пути из options)")
    await loadSettings()
    diag("server.setup", `mic=${selectedMic || "(auto)"} whisper=${BIN.whisper} model=${BIN.whisperModel || "(не задан)"}`)

    // RPC для GUI-кнопки диктовки: start → запись с микрофона, stop → текст от whisper
    const rpcReg = await ctx.rpc.register(Voice, {
      // Канал диагностики GUI: консоль окна не видна, а fs в GUI может быть недоступен.
      guiLog: async ({ msg }) => {
        diag("gui", String(msg).replace(/\s+/g, " ").slice(0, 400))
        return { ok: true }
      },
      mics: async () => {
        let mics = []
        try {
          mics = await listMics()
        } catch (e) {
          console.log("[voice] listMics failed:", String(e?.message ?? e).slice(0, 200))
        }
        const auto = await autoMic()
        diag("rpc.mics", `n=${mics.length} selected=${selectedMic || "(auto)"} auto=${auto}`)
        return { mics, selected: selectedMic || auto, auto }
      },
      setMic: async ({ mic }) => {
        selectedMic = mic
        await saveSettings()
        diag("rpc.setMic", mic || "(auto)")
        return { mic }
      },
      start: async (_input, context) => {
        try {
          const rec = await startRec(opts.mic)
          diag("rpc.start", rec.mic)
          return { mic: rec.mic }
        } catch (e) {
          diag("rpc.start.fail", String(e?.message ?? e).slice(0, 200))
          if (String(e?.message).includes("no_mic")) return context.error("no_mic", "Микрофон не найден", { message: "Микрофон не найден (ffmpeg dshow)" })
          return context.error("busy", "Запись уже идёт", { message: "Запись уже идёт" })
        }
      },
      stop: async (_input, context) => {
        let rec
        try {
          rec = await stopRec()
        } catch {
          diag("rpc.stop.fail", "not_recording")
          return context.error("not_recording", "Запись не идёт", { message: "Запись не идёт" })
        }
        // Микрофон мог писать цифровую тишину (устройство занято/выключено/замучено):
        // тогда whisper либо пуст, либо выдаёт галлюцинацию — говорим об этом прямо.
        const stats = await wavStats(rec.wav)
        diag("rec.wav", `mic=${rec.mic} ${stats}`)
        const maxDb = Number((stats.match(/max=(-?\d+(?:\.\d+)?)dB/) || [])[1])
        if (Number.isFinite(maxDb) && maxDb < -55) {
          setTimeout(() => rm(rec.dir, { recursive: true, force: true }).catch(() => {}), 5000).unref()
          diag("rpc.stop", `silent max=${maxDb}dB`)
          return context.error("silent_mic", "Микрофон пишет тишину", {
            message: `Микрофон «${rec.mic}» записал тишину (${maxDb} дБ). Выберите другое устройство в пилюле «Мик» или проверьте, не замьючен ли микрофон в Windows.`,
          })
        }
        const text = await transcribe(opts, rec.wav, opts.language)
        diag("rpc.stop", `chars=${text.length}`)
        setTimeout(() => rm(rec.dir, { recursive: true, force: true }).catch(() => {}), 5000).unref()
        return { text }
      },
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "voice_speak",
        description:
          "Озвучить текст голосом (Piper TTS, локально, без интернета). Текст озвучивается сразу; возвращает путь к созданному WAV.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Текст для озвучивания" },
            play: { type: "boolean", description: "Проиграть в динамиках (по умолчанию true)" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const wav = await speak(opts, input.text, input.play, context.signal)
          return { content: `Озвучено. Аудио: ${wav}` }
        },
      })
      editor.add({
        name: "voice_transcribe",
        description:
          "Распознать речь из аудиофайла (whisper.cpp, по умолчанию русский). Принимает путь к файлу (wav/mp3/m4a/ogg...), возвращает текст.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Путь к аудиофайлу" },
            language: { type: "string", description: "Код языка (по умолчанию ru)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const text = await transcribe(opts, input.path, input.language, context.signal)
          return { content: text || "(пусто — речь не распознана)" }
        },
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "say",
        description: "Озвучить указанный текст голосом (Piper, локально)",
        execute: async ({ prompt }) => {
          const text = prompt?.text?.trim()
          if (!text) return
          await speak(opts, text, true)
        },
      })
      editor.add({
        name: "listen",
        description: "Записать с микрофона и распознать речь. Аргумент — секунды записи (по умолчанию 6, макс 60). Результат подставляется как твой запрос.",
        execute: async ({ sessionID, prompt, delivery }) => {
          let secs = parseInt(String(prompt?.text || "").trim(), 10)
          if (!Number.isFinite(secs) || secs <= 0) secs = 6
          if (secs > 60) secs = 60
          const wav = await record(secs, opts.mic)
          const text = await transcribe(opts, wav, opts.language)
          if (!text) return
          await ctx.session.prompt({ ...prompt, sessionID, text, delivery })
        },
      })
    })

    return () => {
      stopRec().catch(() => {})
      rpcReg?.dispose?.()
    }
  },
})
