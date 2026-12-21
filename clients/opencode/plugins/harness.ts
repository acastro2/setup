// Maintained in acastro2/setup clients/opencode/plugins/harness.ts.
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
const CURRENT = join(homedir(), ".local", "state", "harness", "current")
export default {
  id: "harness",
  async setup(ctx: any) {
    const m = await import(`${realpathSync(CURRENT)}/harness/src/adapters/opencode-plugin.ts`)
    return m.default.setup(ctx)
  },
}
