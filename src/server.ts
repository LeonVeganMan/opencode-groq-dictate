import { Plugin } from "@opencode/plugin"

// The Desktop GUI half captures audio through the host and uploads it over
// HTTP; this part exists so the package registers as a server plugin
// (Desktop then loads its GUI part, the TUI its TUI part).
export default Plugin.define({
  id: "opencode-groq-dictate",
  setup() {},
})
