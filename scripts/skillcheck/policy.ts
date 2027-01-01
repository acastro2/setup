/** Facts about this repo that a rule cannot infer from the text. */

export interface PolicyInit {
  pathBases?: readonly string[];
  externalPaths?: Iterable<string>;
  standalone?: Iterable<string>;
  upstream?: Iterable<string>;
}

export class Policy {
  readonly pathBases: readonly string[];
  readonly externalPaths: ReadonlySet<string>;
  readonly standalone: ReadonlySet<string>;
  readonly upstream: ReadonlySet<string>;

  constructor(init: PolicyInit = {}) {
    this.pathBases = init.pathBases ?? [];
    this.externalPaths = new Set(init.externalPaths ?? []);
    this.standalone = new Set(init.standalone ?? []);
    this.upstream = new Set(init.upstream ?? []);
  }

  static forSkill(name: string): Policy {
    return Object.hasOwn(POLICY, name) ? POLICY[name] : EMPTY_POLICY;
  }

  /** True for a file we copy but never edit, so restyling it is wasted work. */
  isUpstream(name: string): boolean {
    for (const entry of this.upstream) {
      if (entry.endsWith("/")) {
        if (name.startsWith(entry)) return true;
      } else if (name === entry) {
        return true;
      }
    }
    return false;
  }
}

const EMPTY_POLICY = new Policy();

export const POLICY: Record<string, Policy> = {
  // upstream copy (caldoai/skills prune-tests), byte-identical, never restyled here.
  testing: new Policy({ upstream: ["references/prune-tests.md"] }),
  // each register is loaded alone, so shared "never invent a fact" rules repeat.
  writing: new Policy({
    standalone: [
      "references/registers/chat.md",
      "references/registers/comms.md",
      "references/registers/docs.md",
      "references/registers/exec.md",
      "references/registers/spoken.md",
    ],
  }),
  archify: new Policy({ upstream: ["SKILL.md", "references/"] }),
  anatomy: new Policy({ upstream: ["SKILL.md", "references/"] }),
  "mcp-builder": new Policy({ upstream: ["SKILL.md", "reference/"] }),
  xlsx: new Policy({ upstream: ["SKILL.md"] }),
  cad: new Policy({
    upstream: ["SKILL.md", "references/"],
    externalPaths: ["src/bracket.py", "src/enclosure.py", "chassis/frame.py"],
  }),
  fea: new Policy({ upstream: ["SKILL.md", "references/"] }),
  "untangle-codebase": new Policy({ upstream: ["SKILL.md"] }),
  "security-audit": new Policy({
    upstream: ["SKILL.md"],
    externalPaths: ["containers/README.md"],
  }),
  impeccable: new Policy({ upstream: ["SKILL.md"] }),
  archeologist: new Policy({
    pathBases: ["../project-management/m365"],
    standalone: ["references/jev-gates.md"],
  }),
  research: new Policy({
    standalone: [
      "references/exa-agent.md",
      "references/exa-contents.md",
      "references/exa-search.md",
    ],
  }),
  "project-management": new Policy({
    standalone: [
      "scribe/references/teams.md",
      "scribe/references/hidock.md",
      "scribe/references/voicememos.md",
    ],
  }),
  "opencode-charts": new Policy({
    externalPaths: ["schema/chart.schema.json"],
  }),
  unslop: new Policy({
    standalone: [
      "references/cjk.md",
      "references/effects.md",
      "references/refs.md",
      "references/rtl.md",
      "references/signs.md",
      "references/tokens.md",
      "references/visuals.md",
    ],
  }),
  "skill-creator": new Policy({
    pathBases: ["vendor/codex", "vendor/claude"],
  }),
  // jev routes unsure grading checks to the skill-creator vendor built into .build/.
  jev: new Policy({ pathBases: ["../.build"] }),
};
