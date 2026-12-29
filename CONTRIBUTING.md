# Contributing

Use a new branch and a test workspace. Keep project-specific documents and account settings in your own copy. The [code guide](guides/customize.md) lists the files behind each feature.

## Check the app

Use Bun 1.5.0 and Node 24.22+ or 26.12+ within their respective major versions.

```bash
bun run setup --defaults
bun run verify
bun run cf:deploy --dry-run
```

Run `bun fmt` to apply formatting. If you change a browser interaction, try it with a keyboard and at phone width. For a change to member access, search or recording visibility, include tests for a user who should be denied.

## Check the recorder

Install FFmpeg and run the offline suite from the project root.

```bash
(cd recorder && bun ci --ignore-scripts)
bun run check:recorder
```

The app and recorder have separate lockfiles. Use `bun add` or `bun remove` in the directory that owns the dependency.

## Send a change

Describe the problem, the behavior after the change and the checks you ran. Use fictional data in examples and screenshots. Report security issues [privately](SECURITY.md).
