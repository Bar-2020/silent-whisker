# CLAUDE.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

Longer guidelines live in `.claude/instructions/`. Open a file when its note applies, before you
start the work it covers. The hard rules and working style are imported below, so they always load.

| File | What it holds, and when to read it |
|---|---|
| [think-before-coding.md](.claude/instructions/think-before-coding.md) | State assumptions, ask when unclear. Before any non-trivial task |
| [simplicity-first.md](.claude/instructions/simplicity-first.md) | Minimum code, nothing speculative. Before writing code |
| [surgical-changes.md](.claude/instructions/surgical-changes.md) | Touch only what the request needs. Before editing existing code |
| [goal-driven-execution.md](.claude/instructions/goal-driven-execution.md) | Verifiable goals, loop until verified. Before multi-step work |
| [design-docs.md](.claude/instructions/design-docs.md) | The specs in `docs/` and which to read first. Before a task that touches behavior or specs |
| [extensibility.md](.claude/instructions/extensibility.md) | How to build so future change stays cheap. Before adding a feature, folder or shared module |
| [pre-pr-review.md](.claude/instructions/pre-pr-review.md) | Numbered `[R1]...` review in plain words, with `/ponytail-review` and `/code-review`. Before opening a PR |
| [aws-rules.md](.claude/instructions/aws-rules.md) | AWS Region, service and wording limits of the project, from AWS. Before any AWS work: `infra/`, `backend/`, the AWS CLI, deploys. Where the specs disagree with it, it wins (D-49) |

## Project: Silent Whisker

A free, open-source (MIT) web app where volunteers map stray-cat feeding spots, log feedings and
water, flag cats in danger, and chat. Hebrew first, English second. Israel first.
Runs on AWS inside the free tier where possible. Ads and donation links cover the rest.

@.claude/instructions/hard-rules.md

### Naming
`R-nn` rules, `D-nn` decisions, `snake_case` for stored fields. Never renumber, never reuse. Cite
the `R-nn` in the test that proves it. When talking to the user, never write a rule or decision
number on its own (`R-10`, `D-17`): always say what it is, for example "R-10 (one counted feeding
and one counted water log per spot per member per 3 hours)". A human does not remember the numbers.

### Folder structure
Three areas, one folder each: `frontend/` the web app, `backend/` the Lambda handlers, `infra/`
Terraform (`bootstrap/` by hand, `app/` by CI). **The areas never import from each other.** They
meet only in `shared/`, which holds what more than one of them reads: `shared/constants/` (limits,
caps, intervals; a `.json` file when Terraform reads it too), `shared/schemas/` (the zod
schemas of the API's shapes, D-101) and the rules both sides run (`shared/geo/`, `shared/spots/`). `frontend/` and `backend/` each have
their own `package.json` for their dependencies; the root one holds tooling only.

The frontend is feature-based. `frontend/src/features/<feature>/` owns its screens, components,
hooks and data access. **Every component has its own folder** (kebab-case, `landing-hero/`) holding the component
(`LandingHero.tsx`), its stylesheet (`LandingHero.module.css`) and anything else only it uses; a component never shares a stylesheet with another. A component's name says what it is on its own (`LandingHero`, not `Hero`; `BrandLink`, not `Brandmark`). A feature's non-component files (`index.ts`, constants, schemas) stay at its root. Two exceptions: the icons share `shared/components/icon/`, one file each and no stylesheet of their own, and a small helper used by one component stays in that component's file. `frontend/src/shared/` only when a second feature needs it, split by kind
(`components/`, `api/`, `utils/`) when a kind gets its first file. Types sit beside the file that owns them
(`<name>.types.ts`); constants stay in the repo's `shared/constants/`. **Features never import from
each other.** In the frontend a folder is imported through its alias (`@app`, `@features`, `@shared`,
`@styles`, `@locales`, `@constants`, `@schemas`, and `@fixtures` for the tests' made-up data in `shared/__tests__/`; the `paths` of `tsconfig.json`); one `../` is fine,
two or more is a lint error. Every form uses `react-hook-form` with a zod schema (D-108); a form never keeps its own field state. Text takes a `--type-*` variant whole and a `z-index` is a `--z-*` layer
(`frontend/src/styles/global.css`); Stylelint refuses anything else.

@.claude/instructions/working-style.md

### Current state
Phases 1 and 2 are done. Phase 1: AWS infra and deploy pipeline (Terraform in `infra/`, one-time setup in
[infra/README.md](infra/README.md)), cost limits, and the text and photo checks. Phase 2: the design of
every screen (`design/`, [DESIGN.md](docs/DESIGN.md)), Google sign-in (`infra/app/auth.tf` and the app's
route guard, callback page and API client), the sign-up form, the profile page (edit, delete account, the
install guide, the location step and help, the language row and the support links), the public landing,
privacy and terms pages (the legal texts are drafts that still need a lawyer's read) and the four-language
shell. Stats, the admin group and the two-column layout wait for the data of Phases 3 and 4. Next is
Phase 3 (the map and spots).
