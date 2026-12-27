// GUI голосового плагина (Psychoscript, contract 1.20).
// Пилюля «Диктовка» — один клик: старт записи / стоп + вставка текста. Пилюля «Мик» — выбор устройства.
// Звук и распознавание — серверная часть (index.js: whisper.cpp large-v3 CUDA + ffmpeg), RPC id "voice-local".
// Каждый шаг пишется и на сервере (voice-diag.log в temp-каталоге пользователя) — по нему видно,
// дошёл ли клик до сервера, если пилюли не реагируют.
// 0.2.2: вставка текста больше не теряется — сначала Focus(), затем InsertText(), проверка через Text(),
//        при неудаче — добавление через SetText(Text() + текст). Каждый шаг в voice-gui.log.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const RPC = "voice-local"
const GUI_LOG = (require("path").join(require("os").tmpdir(), "opencode-voice-gui.log"))

let gfs = null
try {
  gfs = require("fs")
} catch (e) {
  gfs = null
}

function dbgFile(msg) {
  try {
    if (gfs) gfs.appendFileSync(GUI_LOG, new Date().toISOString() + " " + msg + "\n")
  } catch (e) {
    /* лог не критичен */
  }
}

function errText(e) {
  if (!e) return "unknown"
  return (e && (e.stack || e.message)) || String(e)
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec))
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0")
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Composer = ctx.GetService("Composer")
  const Popover = ctx.GetService("Popover")
  const changed = ctx.CreateSignal()

  // Диагностика: файл (если fs доступен) + серверный лог через RPC (работает всегда).
  function dbg(msg) {
    dbgFile(msg)
    try {
      const p = Server.RpcAsync(RPC, "guiLog", { msg: String(msg).slice(0, 300) })
      if (p && p.catch) p.catch(() => {})
    } catch (e) {
      /* RPC недоступен — остаётся файл */
    }
  }

  dbg("gui.setup trigger=" + String(ctx.Trigger || "") + " composer=" + (Composer ? Object.keys(Composer).join(",") : "null"))

  // Плоское состояние: перерисовку триггерит changed.Fire()
  let recording = false
  let busy = false
  let elapsed = 0
  let startedAt = 0
  let mics = null // {mics: string[], selected: string, auto: string}

  function safe(fn, fallback) {
    try {
      return fn()
    } catch (e) {
      dbg("safe.error " + errText(e))
      return fallback
    }
  }

  async function call(method, input) {
    const res = await Server.RpcAsync(RPC, method, input || {})
    const okFlag = res && res.ok
    dbg("rpc." + method + " ok=" + String(okFlag) + " keys=" + (res ? Object.keys(res).join(",") : "null"))
    if (!okFlag) {
      const body = res && res.json
      throw new Error((body && body.message) || (res && (res.error || res.text)) || "RPC error")
    }
    dbg("rpc." + method + " json=" + JSON.stringify(res.json).slice(0, 300))
    // Хост отдаёт тело как {output: <результат метода>}; раньше (до обновления Rune)
    // результат лежал плоско. Поддерживаем оба варианта.
    const body = res.json
    if (body && typeof body === "object" && body.output !== undefined) return body.output
    return body
  }

  async function loadMics() {
    try {
      mics = await call("mics")
      changed.Fire()
    } catch (e) {
      dbg("mics.error " + errText(e))
      Toast.Error("Не удалось получить список микрофонов", String((e && e.message) || e))
    }
  }

  async function pickMic(mic) {
    try {
      const res = await call("setMic", { mic })
      dbg("mic.set=" + String((res && res.mic) || "Авто"))
    } catch (e) {
      Toast.Error("Не удалось выбрать микрофон", String((e && e.message) || e))
    } finally {
      await loadMics()
    }
  }

  async function startRecording() {
    if (busy || recording) return
    busy = true
    changed.Fire()
    try {
      const res = await call("start")
      startedAt = Date.now()
      elapsed = 0
      recording = true
      dbg("start.mic=" + String((res && res.mic) || "default"))
    } catch (e) {
      recording = false
      dbg("start.error " + errText(e))
      Toast.Error("Не удалось начать запись", String((e && e.message) || e))
    } finally {
      busy = false
      changed.Fire()
    }
  }

  // Ответ на вопрос хоста диктовкой. В Rune 2.x док вопроса — не DOM-поле, а
  // серверная форма: GET /api/session/:id/form (ждущие формы, metadata.kind="question")
  // и POST /api/session/:id/form/:formID/reply c телом {answer:{q0:"текст"}}.
  // DOM-вставки в поле «Свой вариант» у плагинов больше нет — единственный путь
  // передать надиктованный текст в ответник — ответить на форму сервером.
  async function answerPendingForm(text) {
    const Sessions = ctx.GetService("Sessions")
    const sess = safe(() => Sessions.Routed(), null)
    if (!sess || !sess.id) return { handled: false, why: "no-session" }
    const base = "/api/session/" + Server.EncodeUri(sess.id) + "/form"
    const listRes = await Server.RequestAsync("GET", base)
    dbg("form.list ok=" + String(listRes && listRes.ok) + " st=" + String(listRes && listRes.status))
    if (!listRes || !listRes.ok) return { handled: false, why: "list-http-" + String(listRes && listRes.status) }
    const body = listRes.json || {}
    const forms = Array.isArray(body) ? body : body.data || []
    if (!Array.isArray(forms) || !forms.length) return { handled: false, why: "no-forms" }
    const form = forms.find((f) => f && f.metadata && f.metadata.kind === "question") || forms[0]
    const detRes = await Server.RequestAsync("GET", base + "/" + Server.EncodeUri(form.id))
    const det = detRes && detRes.json ? detRes.json.data || detRes.json : null
    if (!detRes || !detRes.ok || !det) return { handled: false, why: "detail-http" }
    if (det.state && det.state.status && det.state.status !== "pending") return { handled: false, why: "state-" + det.state.status }
    const fields = Array.isArray(det.fields) ? det.fields : []
    if (!fields.length) return { handled: false, why: "no-fields" }
    // Один текст = ответ на первый вопрос. Если вопросов несколько, автоответ
    // отправил бы пустые ответы на остальные — не делаем этого (вызывающий
    // скопирует текст в буфер и скажет вставить самому).
    if (fields.length > 1) return { handled: false, why: "multi-question" }
    const f0 = fields[0]
    let value = text
    if (f0.type === "multiselect") value = [text]
    else if (f0.type === "boolean") value = /^(да|yes|true)$/i.test(text.trim())
    else if (f0.type === "number" || f0.type === "integer") {
      const n = Number(text.replace(",", ".").trim())
      if (Number.isFinite(n)) value = n
    }
    const answer = {}
    answer[f0.key || "q0"] = value
    const reply = await Server.RequestAsync("POST", base + "/" + Server.EncodeUri(form.id) + "/reply", { answer })
    dbg("form.reply ok=" + String(reply && reply.ok) + " st=" + String(reply && reply.status))
    if (!reply || !reply.ok)
      return { handled: false, why: "reply-http-" + String(reply && reply.status) + " " + String((reply && (reply.error || reply.text)) || "").slice(0, 120) }
    return { handled: true }
  }

  // Копирование в буфер — запасной путь, когда вставить некуда/нельзя.
  function copyToClipboard(text) {
    try {
      const System = ctx.GetService("System")
      System.CopyText(text)
      return true
    } catch (e) {
      dbg("copy.error " + errText(e))
      return false
    }
  }

  // Вставка распознанного текста. Возвращает true, если хост принял вызов вставки.
  // ВАЖНО: Composer.Text() в Rune 1.1.1 всегда возвращает "" (проверено логом:
  // insert.before="" / afterInsert="" / afterSet="" при реально вставленном тексте),
  // поэтому «вырос ли текст» проверить нельзя — полагаемся на отсутствие исключения.
  function insertRecognized(text) {
    const active = safe(() => Composer.Active(), false)
    dbg("insert.begin active=" + String(active) + " len=" + text.length)
    if (!active) return { ok: false, reason: "нет активного поля ввода" }

    safe(() => Composer.Focus())

    let ok = false
    try {
      Composer.InsertText(text)
      ok = true
    } catch (e) {
      dbg("insert.throw " + errText(e))
    }
    if (!ok) {
      try {
        Composer.SetText(text)
        ok = true
        dbg("insert.fallbackSetText")
      } catch (e) {
        dbg("insert.setThrow " + errText(e))
      }
    }
    safe(() => Composer.Focus())
    return { ok, reason: ok ? "InsertText" : "хост отклонил вставку" }
  }

  async function stopRecording() {
    if (busy || !recording) return
    busy = true
    recording = false
    changed.Fire()
    try {
      const res = await call("stop")
      const text = (res && res.text) || ""
      dbg("stop.text=" + JSON.stringify(text).slice(0, 200))
      if (!text.trim()) {
        Toast.Info("Ничего не распознано", "Проверьте микрофон и говорите ближе")
        return
      }
      // 1) Открыт вопрос (док «Свой вариант»)? Отвечаем на него серверной формой.
      let routed = null
      try {
        routed = ctx.GetService("Sessions").Routed()
      } catch (e) {}
      const waiting = routed && routed.status === "waiting-question"
      dbg("insert.route waiting=" + String(waiting))
      if (waiting) {
        try {
          const ans = await answerPendingForm(text)
          dbg("form.answer " + JSON.stringify(ans))
          if (ans.handled) {
            Toast.Success("Ответ отправлен", text.length > 80 ? text.slice(0, 80) + "…" : text)
            return
          }
          if (ans.why === "multi-question") {
            copyToClipboard(text)
            Toast.Info("Скопировано в буфер", "Вопросов несколько — вставь текст в нужное поле (Ctrl+V)")
            return
          }
          // нет ждущей формы — падаем в обычный путь композера
        } catch (e) {
          dbg("form.answer.throw " + errText(e))
        }
      }
      // 2) Обычный путь: вставка в композер.
      const put = insertRecognized(text)
      dbg("insert.result=" + JSON.stringify(put))
      if (!put.ok) {
        if (copyToClipboard(text)) Toast.Info("Скопировано в буфер", "Вставь текст в нужное поле (Ctrl+V)")
        else Toast.Error("Не удалось вставить текст", put.reason)
      }
    } catch (e) {
      dbg("stop.error " + errText(e))
      Toast.Error("Не удалось остановить запись", String((e && e.message) || e))
    } finally {
      busy = false
      changed.Fire()
    }
  }

  function toggle() {
    if (recording) return stopRecording()
    return startRecording()
  }

  // Тикер длительности записи. setInterval вместо task.spawn — не зависит от глобала task.
  setInterval(() => {
    if (recording && !busy) {
      elapsed = Math.floor((Date.now() - startedAt) / 1000)
      changed.Fire()
    }
  }, 1000)

  // Пилюля-кнопка: меню нет, поэтому клик запускает run() — один клик старт, второй стоп.
  // Минимализм и центрирование: глиф в label (капсула центрирует текст), иконка-слот не используется.
  ctx.AddComposerPill({
    id: "dictate",
    order: 10,
    show: () =>
      recording
        ? {
            label: formatTime(elapsed),
            icon: "stop",
            tone: "danger",
            title: "Идёт запись — нажмите, чтобы остановить и вставить текст",
          }
        : {
            label: "",
            icon: "mic",
            tone: busy ? "warning" : undefined,
            title: mics
              ? "Диктовка (Ctrl+B) · gui 0.3.4 · микрофон: " + (mics.selected || mics.auto || "авто")
              : "Диктовка (Ctrl+B) · gui 0.3.4 — whisper.cpp large-v3",
          },
    run: () => {
      dbg("pill.dictate.click recording=" + String(recording))
      void toggle()
    },
  })

  // Выбор микрофона: поповер сразу со списком устройств, без лишних строк и кнопок.
  ctx.AddComposerPill({
    id: "voice-mic",
    order: 11,
    show: () => ({
      label: "",
      icon: "gear",
      title: "Микрофон: " + ((mics && (mics.selected || mics.auto)) || "выбор устройства"),
    }),
    // В этом билде Rune `rows` у пилюли не открывают поповер — содержимое даёт только renderMenu.
    renderMenu: () => {
      try {
        const list = (mics && mics.mics) || []
        if (!list.length) void loadMics()
        const sel = (mics && (mics.selected || mics.auto)) || ""
        dbg("menu.render list=" + list.length + " sel=" + sel)
        const rows = list.map((m) =>
          ui.button({
            key: "mic-" + m,
            text: m,
            w: "full",
            size: "small",
            variant: "ghost",
            pressed: m === sel,
            icon: m === sel ? "circle-check" : undefined,
            onPress: () => {
              dbg("menu.pick " + m)
              try {
                Popover.Close()
              } catch (err) {}
              void pickMic(m)
            },
          }),
        )
        if (!rows.length) rows.push(ui.text("Список устройств пуст", { key: "mic-empty" }))
        return ui.col({ key: "voice-mic-list", w: 300, gap: 2, pad: 4, maxH: 340, scrollY: true }, rows)
      } catch (e) {
        dbg("menu.error " + errText(e))
        return null
      }
    },
  })

  ctx.AddCommand({
    id: "dictate",
    title: "Диктовка (вставить текст с микрофона)",
    description: "Начать или остановить запись и вставить распознанный текст в композер",
    group: "Голос",
    order: 10,
    bind: "ctrl+b",
    editable: true,
    slash: { name: "rec" },
    run: async () => {
      await toggle()
    },
  })

  ctx.AddCommand({
    id: "voice-mic-refresh",
    title: "Голос: обновить список микрофонов",
    group: "Голос",
    order: 11,
    slash: { name: "mic" },
    run: async () => {
      await loadMics()
    },
  })

  void loadMics()
})
