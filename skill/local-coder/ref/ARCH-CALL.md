# Calling the architect

The manager starts with an intake and planning call. If owner input is needed, planning resumes in a fresh call after the answers arrive. After planning call only for the seven triggers below. Each call is a **fresh subagent**. In Claude Code select the Agent tool with `model: "opus"`. In Codex use a fresh `lc-architect` child ({{ARCHITECT}}). Keep parent history out of the call. The manager dispatches all leads and owns operational follow-up.

## Establish scope before design

First read the request, acceptance evidence and decisions the owner already made. If scope is clear, write the plan in the same call. If two plausible interpretations would materially change the deliverable, return **NEEDS OWNER INPUT** before designing. Write one compact set of questions in the planning note and list it as a named output for this call. The manager presents them together. Usually one to three will do. Ask in terms of visible outcomes, priorities, hard exclusions or delegated authority. Give concrete choices and their consequence where useful. Resolve technical facts from the named evidence.

For example, if a request says “keep jobs running overnight”, clarify whether a failed optional section may be parked while independent work continues. Skip that question when the owner already supplied the policy. The manager records answers, any delegated choices, and the fallback for unresolved issues. The architect carries these into PLAN.md with acceptance criteria. Routine implementation decisions then proceed autonomously. If new evidence would require exceeding a hard boundary, use the agreed fallback or park that work for the owner.

## Choose the trigger

| Trigger | When to call |
|---|---|
| Contract change | An approved signature, data shape, event, invariant or producer/consumer obligation must change. |
| Stall | A retry reproduces its previous failure, the same acceptance case is red after two waves, or the same item is partial twice. Stop before a third attempt. |
| Cross-section design question | Two sections need a shared design or ownership decision that the plan leaves open. A routine dependency wait stays with the manager. |
| Balance judgement | Passing tests leaves a consequential trade-off between intended behaviours or thresholds. Supply the competing outcomes and measurements. |
| Scope change | A proposed addition, deletion or substitution changes the approved deliverable. Ask for options and impact. The owner authorizes a scope change before dispatch. |
| Unexplained red gate | The manager reproduces failure on the integrated tree, compares BASE and tries a focused check, and the cause or safe disposition is still unclear. |
| Final review | All sections and final polish have landed. The manager has independently rerun acceptance and integration gates. Review the integrated result against the owner's intent. |

## Bound the packet

Use one numbered note per question in `.lc/<job>/escalations/<id>.md`. For initial planning the note contains the goal, constraints, BASE, baseline and required outcomes. For later calls write the trigger, decision needed, affected sections/contracts, observed vs expected, attempted remedies, relevant refs and one verification command with its decisive output. For final review include an acceptance summary and named integration seams or unresolved risks. Quote user constraints that affect the answer.

Always pass PLAN.md, DECISIONS.md, the note and an explicit list of named files with the relevant sections or line ranges. For the first call the manager claims PLAN.md and DECISIONS.md, seeds empty headings and releases those two paths before assigning their claims to the architect. Put active design and reasons in PLAN.md, keep DECISIONS.md entries short and select relevant IDs on long jobs. Give only the needed excerpts of long files or logs. No directory globs, chat history, whole-tree diff or recursive exploration. If evidence is insufficient, the architect returns the exact file/range or observation needed. The manager obtains it and makes a fresh bounded call.

Example dispatch prompt (substitute real paths and ranges):

> Follow ARCHITECT.md. Decide the question in escalations/004.md. Read PLAN.md §C2, DECISIONS.md D2 and D4, that note, and the named producer and consumer signatures. Write only the job outputs below. Return the decision ID, disposition and next action.

## Persist the answer

For intake the manager also transfers the planning note's claim if questions may be written there. The manager arranges exclusive claims for the named outputs under the architect's agent name before spawning and releases them after the call. Serialize calls writing the same plan. On NEEDS OWNER INPUT return only the questions in the note, with no design yet. On a completed decision the architect writes:

- **PLAN.md** on planning and every decision. Record the choice and **why**, the constraints/evidence that drove it, impacted sections, contracts and acceptance consequences. On revision identify the superseded choice. The manager can brief the next lead from this entry.
- **DECISIONS.md** with one short entry per call (ID, trigger or initial planning, disposition, PLAN anchor, affected owners and next action). Use pending for missing evidence or owner approval.
- **FINAL-REVIEW.md** on final review. Give the reviewed ref, verdict (accept or changes required), evidence tied to acceptance, and each finding's file, owner and recheck. Put the reason for the disposition in PLAN.md as well.

Return only the ID, disposition and output paths. The manager reads the decision, routes actions and records progress. After corrections, send a fresh final review covering the changed evidence and previous finding IDs.
