---
name: skill-creator
description: Create, update, or retire Hudson skills and custom exec script tools with agents/hudson.yaml.
---
# Skill creator
- **Format**: Narrowest scope (`thread`, `role`, `project`, `owner`), one repeatable job. Directory-matching `name` (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, `<=64`). Plain-English `description` (`<1024`, no unquoted `: `, `<`, `>`, backticks) stating purpose + triggers. Keep `SKILL.md` `<500` lines / `<5000` tokens; move tables/scaffolds/code to `references/`, `templates/`, `scripts/` (`load_skill(name, file)`). Real Hudson tools only; no secrets.
- **Authoring**: Find `skills_draft`/`skills_submit` via `tool_search` when mounted. Create via `ops: [{ op: "create", description, body }]` + `write_file`; update with `baseRev` (`patch`/`write_file`/`remove_file`); retire with `{ op: "retire" }`.
- **Script tools (`scripts__<name>`)**: `agents/hudson.yaml` (`version: 1`, `tools:` with `name` `^[a-z][a-z0-9_]*$` `<=55`, `description`, relative `script`, JSON Schema `parameters`, optional `output_schema`, `engine: quickjs | bun`). Read frozen `args`; return compact value.
- **Verify**: Check paths exist and test scripts/schemas before `skills_submit` (`skill`, `draftRev`, `summary`); verify revision and smoke-test `scripts__<name>` after.
