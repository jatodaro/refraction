import type { TakeProposal, Phrase } from "./take-review-types";

// Qwen chooses deliveries. Constrain their aligned word ranges to the script when
// the entire passage is present, working backwards to prefer the accepted pickup.
export function reconcileScript(
  plan: TakeProposal,
  script: string,
): TakeProposal {
  const normalize = (s: string) =>
    s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const tokens = script.split(/\s+/).map(normalize).filter(Boolean);
  if (!tokens.length) return plan;
  let cursor = tokens.length - 1;
  const kept: Phrase[] = [];
  for (const p of [...plan.phrases].reverse()) {
    let group: Phrase | undefined;
    for (let i = p.last; i >= p.first && cursor >= 0; i--) {
      if (normalize(plan.words[i]!.text) !== tokens[cursor]) continue;
      if (group && group.first === i + 1) group.first = i;
      else {
        group = { first: i, last: i, reason: p.reason };
        kept.unshift(group);
      }
      cursor--;
    }
  }
  if (cursor >= 0)
    return {
      ...plan,
      notes:
        plan.notes +
        " Some words differ from the intended passage. Audition before applying.",
    };
  return { ...plan, phrases: kept };
}
