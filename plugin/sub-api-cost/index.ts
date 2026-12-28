import { Plugin } from "@opencode/plugin"

// Nothing runs on the server. This entry lets OpenCode discover ./tui.tsx.
export default Plugin.define({
  id: "local.sub-api-cost",
  setup() {},
})
