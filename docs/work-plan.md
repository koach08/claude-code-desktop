# Local work plan handoff

Open Tools → 作業計画を読み込む（プレビュー） to select a local JSON file and inspect/copy the recommended handoff. Copy is explicit; nothing is executed.

A generic, local-only adapter for preview JSON from a user's planning system.
It does not connect to any planning server, run Claude Code/Codex, expose private
plans in this repository, use paid APIs or change working trees. It preserves
the specified engine, instead of silently switching or escalating.

```sh
node src/work-plan.js /path/to/local-plan-preview.json
```

A plan preview must declare `starts_worker: false`,
`additional_cost_authorized: false`, `auto_merge: false`. A non-null `next` includes
`id`, `title`, a project alias `project`, engine `codex` or `claude`, `task`,
`gate`, and `write: false`. A blocked plan uses `next: null` and a reason.
Use the generated handoff in a locally authorized session, keeping project
allowlists, sandbox permissions, budget and release gates intact. Do not send
private plans to unrelated repositories or providers. A design recommendation
does not represent launch or permission.

```sh
node --test test/work-plan.test.js
```
