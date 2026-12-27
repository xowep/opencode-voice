// RPC-контракт между серверной частью (index.js) и GUI (src/gui.tsx).
import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", properties: {}, additionalProperties: false }
const message = {
  type: "object",
  properties: { message: { type: "string" } },
  required: ["message"],
  additionalProperties: false,
}

export const Voice = Rpc.define({
  id: "voice-local",
  methods: {
    mics: {
      input: empty,
      output: {
        type: "object",
        properties: {
          mics: { type: "array", items: { type: "string" } },
          selected: { type: "string" },
          auto: { type: "string" },
        },
        required: ["mics", "selected", "auto"],
        additionalProperties: false,
      },
      errors: {},
    },
    setMic: {
      input: {
        type: "object",
        properties: { mic: { type: "string" } },
        required: ["mic"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { mic: { type: "string" } },
        required: ["mic"],
        additionalProperties: false,
      },
      errors: {},
    },
    start: {
      input: empty,
      output: {
        type: "object",
        properties: { mic: { type: "string" } },
        required: ["mic"],
        additionalProperties: false,
      },
      errors: { busy: message, no_mic: message },
    },
    stop: {
      input: empty,
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      errors: { not_recording: message },
    },
    guiLog: {
      input: {
        type: "object",
        properties: { msg: { type: "string" } },
        required: ["msg"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: {},
    },
  },
  events: {},
})
