/** The one shape every rule returns. */
import type { SkillText } from "./text";

export class Finding {
  readonly rule: string;
  readonly skill: string;
  readonly file: string;
  readonly line: number | null;
  readonly message: string;

  constructor(
    rule: string,
    skill: string,
    file: string,
    line: number | null,
    message: string,
  ) {
    this.rule = rule;
    this.skill = skill;
    this.file = file;
    this.line = line;
    this.message = message;
  }

  text(): string {
    let where = `${this.skill}/${this.file}`;
    if (this.line !== null) where = `${where}:${this.line}`;
    return `${where} - ${this.rule} - ${this.message}`;
  }
}

export interface Rule {
  readonly id: string;
  readonly check: (ctx: SkillText) => Finding[];
  readonly why: string;
}
