import { main } from "../apps/skills/run_triggers";

export { main };

if (import.meta.main) {
  await main();
}
