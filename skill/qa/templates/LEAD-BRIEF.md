Read and follow {{SKILL_ROOT}}/local-coder/LEAD.md, then {{SKILL_ROOT}}/qa/QA-LEAD.md; your agent name is lead-qa-<section>

# Section: <name>
Repo: <path>   Job folder: .lc/<job>/   BASE ref: <ref>
Charters: <ids from .lc/qa/CHARTERS.md, in order>
Environment: VM <name> (leased to you with lc vm open), live server <on/off>, target URL <...>, viewports <...>
Fixes allowed: <yes, files/areas you own | no, report only>
Focused gate for fixes: <e.g. npm run typecheck; <one focused test command>>
Project rules that matter here: <e.g. mobile-readiness rule; explain-everything rule>
Audit tuning: <root selectors, known FINE patterns>
Hand back on section DONE, BLOCKED or ESCALATION. Include evidence for any blocker or never-rule finding.
Cleanup: retain file claims through manager audit, release your VM lease, close browsers, delete scratch screenshots (keep evidence of open findings), report it.
