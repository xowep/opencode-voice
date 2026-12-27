# opencode-voice — диктовка для OpenCode

Голосовой плагин для [OpenCode](https://opencode.ai): диктовка текста прямо в композер
(кнопка-пилюля 🎤 в нижней панели, `Ctrl+B` или `/rec`), плюс инструменты `voice_speak` /
`voice_transcribe` и команды `/say`, `/listen`.

Всё локально, без интернета: распознавание — **whisper.cpp**, озвучка — **Piper TTS**.

Пилюля GUI рассчитана на OpenCode (Rune) с поддержкой плагин-окон (contract 1.20):
без неё работают только серверные инструменты и команды.

## Что понадобится на машине друга

1. **FFmpeg** в PATH — запись с микрофона и декодирование аудио:
   `winget install Gyan.FFmpeg`
2. **whisper.cpp** — сборка `whisper-cli.exe` (с CUDA — быстрее, но работает и на CPU):
   https://github.com/ggml-org/whisper.cpp
3. Модель whisper.cpp, например `ggml-large-v3.bin` (качественно, ~3 ГБ, нужен GPU)
   или `ggml-base.bin` / `ggml-small.bin` (легче, годится на CPU):
   https://huggingface.co/ggerganov/whisper.cpp
4. Для TTS (`/say`, `voice_speak`): **Piper** — `pip install piper-tts` и голос,
   например `ru_RU-dmitri-medium.onnx` из https://huggingface.co/rhasspy/piper-voices .
   (Без Piper плагин работает: диктовка и распознавание не зависят от него.)
5. Опционально модель VAD `ggml-silero-v5.1.2.bin` — отсекает тишину, без неё large-v3
   на паузах может выдавать галлюцинации.

## Установка

1. Скопируйте папку плагина в `~/.config/opencode/plugins/voice`
   (Windows: `C:\Users\<you>\.config\opencode\plugins\voice`).
2. Добавьте в `~/.config/opencode/opencode.json` в массив `plugins` запись с путями:

```jsonc
{
  "package": "./plugins/voice",
  "options": {
    // whisper.cpp: сам исполняемый файл и модель
    "whisper": "C:/tools/whisper.cpp/build/bin/Release/whisper-cli.exe",
    "whisperModel": "C:/models/ggml-large-v3.bin",
    "vadModel": "C:/models/ggml-silero-v5.1.2.bin",   // опционально
    // Piper TTS: либо python с установленным piper-tts, либо отдельный piper.exe
    "python": "python",
    "piperModel": "C:/voices/ru_RU-dmitri-medium.onnx",
    // "piper": "C:/tools/piper/piper.exe",            // альтернатива python
    // ffmpeg/ffplay: по умолчанию из PATH; можно указать полные пути
    // "ffmpeg": "C:/ffmpeg/bin/ffmpeg.exe",
    "language": "ru"                                    // язык распознавания по умолчанию
  }
}
```

3. Перезапустите OpenCode. В композере появятся пилюли 🎤 (диктовка) и ⚙ (выбор микрофона).

## Если UI (пилюля 🎤) не отображается

Пилюля в композере — это GUI-половина плагина (Psychoscript). Её загружает только
**десктопное приложение OpenCode (Rune)**; терминальный TUI и `opencode run` подхватывают
лишь серверную часть (инструменты и команды). Чек-лист, если пилюли нет:

1. **Десктоп, не TUI.** UI работает в OpenCode Desktop с поддержкой плагин-окон
   (Psychoscript contract ≥ 1.20). В старом приложении GUI не появится — обнови его.
2. **Структура папки полная.** В каталоге плагина обязательно должны быть:
   `index.js`, `package.json`, `gui/plugin.toml`, `gui/init.js`.
   Сам GUI-манифест десктоп находит по экспорту в `package.json`:
   `"./gui-experimental": "./gui/plugin.toml"` — не удаляй его.
   Половина «просто index.js рядом с конфига́ми» даёт только серверные инструменты, без UI.
3. **Плагином нужно разрешить (trust).** Плагин просит возможность `server-write`,
   поэтому при первом запуске Desktop показывает карточку доверия («enable overrides /
   plugins you trust») — нужно нажать **Enable/Разрешить**. Если карточку закрыл —
   включи плагин в настройках приложения (секция Plugins / инспектор плагинов),
   затем полный рестарт приложения.
4. **Плагин подключён в `opencode.json`** (массив `plugins`, см. Установка выше) —
   лежать в папке `plugins/` недостаточно на некоторых сборках; явная запись надёжнее.
   Локальный плагин подключается объектом `{ "package": "./plugins/voice", ... }`,
   путь — к каталогу плагина, а не к `index.js`.
5. **Полный перезапуск приложения** (закрыть и открыть OpenCode Desktop), а не
   перезагрузка сессии: GUI-половина подхватывается только при старте.
6. **Где смотреть:** пилюли — в нижней панели композера (🎤 и ⚙), это не боковая панель.
   Плюс команда `/rec` и `Ctrl+B` появляются, даже когда пилюля не видна, — если они есть,
   серверная часть работает и проблема именно в шагах 1–3.

Проверить, что десктоп увидел манифест, можно по логам: `opencode-voice-diag.log` и
`opencode-voice-gui.log` в temp-каталоге пользователя (см. Диагностика).

## Как пользоваться

- Клик по 🎤 (или `Ctrl+B`, `/rec`) — начало записи, второй клик — стоп, текст вставится
  в поле ввода. Если открыт вопрос агента — текст уходит как ответ на вопрос.
- Пилюля ⚙ — выбор микрофона (выбор запоминается в `mic.json` рядом с плагином).
- `/listen 10` — записать 10 секунд и подставить распознанный текст как запрос.
- `/say привет` — озвучить текст через Piper.

## Опции (все — через `options` в opencode.json)

| Ключ | По умолчанию | Что это |
|---|---|---|
| `whisper` | `whisper-cli` (из PATH) | путь к `whisper-cli.exe` |
| `whisperModel` | — (обязательно) | ggml-модель распознавания |
| `vadModel` | — | Silero VAD, отсекает тишину |
| `python` | `python` | python с `piper-tts` |
| `piper` | — | `piper.exe` вместо python |
| `piperModel` | — | .onnx-голос Piper |
| `ffmpeg` / `ffplay` | из PATH | бинарники FFmpeg |
| `language` | `ru` | язык по умолчанию |
| `speed` | `1` | length-scale Piper (>1 медленнее) |
| `processGuard` | — | путь к `process-guard.mjs` (Job Object: дочерние процессы умирают с сервером); опционально |

## Диагностика

Если пилюля не реагирует: в temp-каталоге пользователя лежат `opencode-voice-diag.log`
(серверная половина, каждый шаг) и `opencode-voice-gui.log` (GUI). Там видно, дошёл ли
клик до сервера и на чём встало.

## Лицензия

MIT
