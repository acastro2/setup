import { runApply } from "./apply";
import { runDoctor } from "./doctor";
import { runLangCheck } from "./lang-check";
import { runLeakCheck } from "./leak-check";
import { runSync } from "./sync";

function usage(): void {
  process.stderr.write("Usage: setup.ts <sync|apply|doctor|leak-check|lang-check> [args]\n");
}

function main(argv: string[]): number {
  const [sub, ...rest] = argv;
  if (!sub) {
    usage();
    return 2;
  }
  switch (sub) {
    case "sync":
      return runSync(rest);
    case "apply":
      return runApply(rest);
    case "doctor":
      return runDoctor(rest);
    case "leak-check":
      return runLeakCheck(rest);
    case "lang-check":
      return runLangCheck(rest);
    case "-h":
    case "--help":
      usage();
      return 0;
    default:
      process.stderr.write(`Unknown subcommand: ${sub}\n`);
      usage();
      return 2;
  }
}

process.exit(main(process.argv.slice(2)));
