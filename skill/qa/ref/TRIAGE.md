# Triage (QA lead)

For each new finding: `lc qa finding <id> --set <status> --note "<why>" --agent <you>`.
- Evidence missing or does not show the problem -> `invalid` (count per card for your report).
- Same as an open finding -> `dup --dup <id>` (big batch: run the `finding-dedupe` card).
- Real -> `triaged`, severity corrected per FINDINGS.md.

## Resolving UNSURE and borderline items (cheapest first)
1. Re-measure: `lc ui-audit` with a narrower `--root`, or the exact state.
2. `lc crop <shot> x,y,w,h --scale 2 --marks <audit.json>` and look at the crop YOURSELF (you have vision).
3. A `sense-check` task with the observation.
4. {{CHECKER}} (below).
5. Architect.

## {{CHECKER}}
Use for cards marked `model: {{CHECKER}}`, or when the local answer is UNSURE/invalid twice on the same input.
`lc qa compose <card> --role <role> --input <file>` -> a {{CHECKER}} sub-agent, prompt = that output +
"Answer exactly in the card's format." Add its findings with `lc qa add "<FINDING line>" --agent <you>`. Count calls.
