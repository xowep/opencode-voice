// GUI-часть плагина voice: кнопка диктовки над композером (как в Hermes) + Ctrl+B и /rec,
// плюс вторая кнопка «Микрофон» — по клику открывается меню устройств (выбор сохраняется на сервере).
// Пишется на Solid; собирается vite-пресетом gui() в dist/gui-experimental.cjs.
import { createSignal, onCleanup } from "solid-js"
import { Command, ComposerPill, Plugin, Style } from "@opencode/plugin/gui"
import { Voice } from "../rpc.js"

type MicInfo = { mics: string[]; selected: string; auto: string }

export default Plugin.define({
  i18n: {
    en: {
      "pill.dictate": "Dictate",
      "pill.recording": "Recording",
      "command.dictate": "Voice dictation (whisper, local)",
      "error.start": "Cannot start recording",
      "error.stop": "Recognition failed",
      "toast.empty": "Nothing recognized",
      "pill.mic": "Microphone",
      "command.mic": "Choose microphone",
      "mic.auto": "Auto (system default)",
      "mic.refresh": "Refresh list",
      "mic.autotag": "auto",
      "error.mic": "Cannot read microphone list",
    },
    ru: {
      "pill.dictate": "Диктовка",
      "pill.recording": "Идёт запись",
      "command.dictate": "Голосовая диктовка (whisper, локально)",
      "error.start": "Не удалось начать запись",
      "error.stop": "Распознавание не удалось",
      "toast.empty": "Ничего не распознано",
      "pill.mic": "Микрофон",
      "command.mic": "Выбор микрофона",
      "mic.auto": "Авто (системный по умолчанию)",
      "mic.refresh": "Обновить список",
      "mic.autotag": "авто",
      "error.mic": "Не удалось получить список микрофонов",
    },
  },
  setup(ctx) {
    // Пустая подпись у pill'а всё равно рендерится span'ом и оставляет flex-gap 8px —
    // скрываем пустые span'ы, чтобы иконка встала ровно по центру кнопки.
    ctx.add(Style, `[data-slot="session-plugin-pill"] span:empty { display: none }`)

    const [recording, setRecording] = createSignal(false)
    const [busy, setBusy] = createSignal(false)
    const [elapsed, setElapsed] = createSignal(0)
    const [mic, setMic] = createSignal<MicInfo | undefined>(undefined)
    let ticker: ReturnType<typeof setInterval> | undefined

    // Поле, которое держало фокус последним (кроме наших пилов): когда открыт диалог вопроса,
    // фокус в его поле ответа, а клик по пилу уводит фокус на кнопку — ловим focusin, чтобы
    // помнить настоящее поле. Текст диктовки уходит туда, а не в композер за диалогом.
    let lastField: HTMLElement | null = null
    const isEditable = (t: EventTarget | null): t is HTMLElement => {
      const el = t as HTMLElement | null
      return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true) && !el.closest('[data-slot="session-plugin-pill"]')
    }
    const onFocusIn = (e: FocusEvent) => {
      if (isEditable(e.target)) lastField = e.target
    }
    document.addEventListener("focusin", onFocusIn, true)
    onCleanup(() => document.removeEventListener("focusin", onFocusIn, true))
    const visible = (el: HTMLElement | null): el is HTMLElement =>
      !!el && el.isConnected && el.getClientRects().length > 0

    // Вставка в поле диалога: value + input-событие (Solid-биндинг подхватит), contenteditable — execCommand
    const appendToField = (el: HTMLElement, text: string) => {
      el.focus()
      if (el.isContentEditable) {
        document.execCommand("insertText", false, text)
        return
      }
      const input = el as HTMLInputElement | HTMLTextAreaElement
      const s = input.selectionStart ?? input.value.length
      const e = input.selectionEnd ?? input.value.length
      input.value = input.value.slice(0, s) + text + input.value.slice(e)
      input.selectionStart = input.selectionEnd = s + text.length
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }

    const stopTicker = () => {
      if (ticker !== undefined) clearInterval(ticker)
      ticker = undefined
    }
    const startTicker = () => {
      stopTicker()
      setElapsed(0)
      ticker = setInterval(() => setElapsed((n) => n + 1), 1000)
    }
    onCleanup(stopTicker)

    async function loadMics() {
      try {
        setMic((await ctx.client.rpc(Voice).mics({})) as MicInfo)
      } catch (e) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("error.mic"),
          description: String((e as { message?: string })?.message ?? e),
        })
      }
    }
    void loadMics()

    async function pickMic(name: string) {
      try {
        await ctx.client.rpc(Voice).setMic({ mic: name })
        await loadMics()
      } catch (e) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("error.mic"),
          description: String((e as { message?: string })?.message ?? e),
        })
      }
    }

    async function toggle() {
      if (busy()) return
      setBusy(true)
      try {
        if (!recording()) {
          try {
            await ctx.client.rpc(Voice).start({})
            setRecording(true)
            startTicker()
          } catch (e) {
            ctx.toast.show({
              variant: "error",
              title: ctx.t("error.start"),
              description: String((e as { message?: string })?.message ?? e),
            })
          }
        } else {
          setRecording(false)
          stopTicker()
          try {
            const res = (await ctx.client.rpc(Voice).stop({})) as { text: string }
            const text = String(res?.text ?? "").trim()
            if (!text) {
              ctx.toast.show({ variant: "default", title: ctx.t("toast.empty") })
            } else {
              // Куда вставить текст диктовки:
              // 1) поле ответа открытого дока вопроса/подтверждения (data-component=dock-prompt).
              //    Вопрос — НЕ диалог: он док над композером, поле "свой ответ" = question-custom-input,
              //    авто-фокус по ref. Ищем живое видимое поле ВНУТРИ дока (композер — отдельный
              //    data-component=composer, в док не попадает).
              // 2) видимое поле, державшее фокус (на случай кастомных диалогов хоста);
              // 3) композер.
              const dockField = document.querySelector<HTMLElement>(
                '[data-component="dock-prompt"] input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), [data-component="dock-prompt"] textarea, [data-component="dock-prompt"] [contenteditable="true"]'
              )
              const field =
                (visible(dockField) && dockField) ||
                (visible(lastField) && lastField) ||
                null
              if (field) {
                appendToField(field, text)
              } else {
                const composer = ctx.screen.current()?.composer
                if (composer) {
                  composer.insert(text)
                  composer.focus()
                }
              }
            }
          } catch (e) {
            ctx.toast.show({
              variant: "error",
              title: ctx.t("error.stop"),
              description: String((e as { message?: string })?.message ?? e),
            })
          }
        }
      } finally {
        setBusy(false)
      }
    }

    // Pill над композером: только значок 🎙 (в записи — квадрат ⏹); текст — в подсказке
    ctx.add(ComposerPill, {
      id: "dictate",
      order: 10,
      show: () =>
        recording()
          ? {
              label: "",
              icon: "stop",
              tone: "danger",
              title: `${ctx.t("pill.recording")} ${elapsed()} c`,
              run: () => void toggle(),
            }
          : {
              label: "",
              icon: "outline-audio",
              title: `${ctx.t("pill.dictate")} (Ctrl+B)`,
              run: () => void toggle(),
            },
    })

    // Вторая pill: только значок; клик открывает меню микрофонов (выбор живёт в voice/mic.json)
    ctx.add(ComposerPill, {
      id: "voice-mic",
      order: 11,
      show: () => {
        const info = mic()
        const selected = info?.selected ?? ""
        return {
          label: "",
          icon: "outline-sliders",
          title: selected ? `${ctx.t("pill.mic")}: ${selected}` : ctx.t("pill.mic"),
          rows: [
            {
              id: "auto",
              label: ctx.t("mic.auto"),
              icon: selected !== "" && selected === (info?.auto ?? "") ? ("check" as const) : undefined,
              run: () => void pickMic(""),
            },
            ...(info?.mics ?? []).map((name) => ({
              id: `mic:${name}`,
              label: name,
              icon: selected === name ? ("check" as const) : undefined,
              detail: name === info?.auto ? ctx.t("mic.autotag") : undefined,
              run: () => void pickMic(name),
            })),
            { id: "refresh", label: ctx.t("mic.refresh"), icon: "refresh" as const, run: () => void loadMics() },
          ],
        }
      },
    })

    // Тот же переключатель с клавиатуры (Ctrl+B, как в Hermes) и из /-меню
    ctx.add(
      Command,
      (): Command => ({
        id: "dictate",
        title: ctx.t("command.dictate"),
        bind: "ctrl+b",
        editable: true,
        slash: { name: "rec" },
        run: () => void toggle(),
      }),
    )
    // Выбор микрофона доступен и из /-меню — тем же пилом-меню не управимся, просто обновляем список
    ctx.add(
      Command,
      (): Command => ({
        id: "voice-mic-refresh",
        title: ctx.t("mic.refresh"),
        run: () => void loadMics(),
      }),
    )
  },
})
