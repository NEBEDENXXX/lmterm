import type { Library, Session, Skill } from "./library.js";

export function enabledSkills(library: Library, session: Session): Skill[] {
  if (session.skillIds.length === 0) return [];
  const out: Skill[] = [];
  for (const id of session.skillIds) {
    const skill = library.getSkill(id);
    if (skill) out.push(skill);
  }
  return out;
}

export function skillSystemPrompt(library: Library, session: Session): string {
  const skills = enabledSkills(library, session);
  if (skills.length === 0) return "";
  const blocks = skills.map((skill) => `### ${skill.name}\n${skill.body.trim()}`);
  return `The following skills are enabled for this conversation.\n\n${blocks.join("\n\n")}`;
}

export function combineSystemPrompt(base: string, skillText: string): string {
  const clean = base.trim();
  if (!skillText.trim()) return clean;
  return clean ? `${clean}\n\n${skillText}` : skillText;
}
