import { SKILLS_BUILD_CHILD_COMMAND } from "../../cli/common";

if (process.argv[2] === SKILLS_BUILD_CHILD_COMMAND) {
  await import("../../scripts/skills_build");
} else {
  await import("../../cli/setup");
}
