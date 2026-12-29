# Adapt Studiowick to your studio

Start with one workflow you want to change. The app and its companion bot can run independently. Only the optional upload path and the recording format connect them.

## Replace the print sale

Run `bun run setup` to rename the workspace. Edit `docs/index.md` and replace the sample project with your own pages. Use one H1 per file and descriptive headings for sections you want to link to a task. Keep filenames and linked headings stable. Threads use the page path, and task links store the heading text.

- Keep `<!-- studiowick:v1 -->` in the index for hosted publishing. This opts the entire folder into the document library.
- Set a page's status near the top with `<!-- status: proposed -->`. The other choices are `agreed`, `playtesting` and `historical`.
- Put old pages in `docs/archive/`. Archived pages remain searchable. Keep private material outside the published folder.
- Use relative links, such as `[Meeting notes](meeting-notes.md)`. Give a subfolder its own `index.md` to set its title in the sidebar.

Refresh the browser after a Markdown edit. Stop and restart `bun start` after changing TypeScript or styles. Set `STUDIO_NAME` or `STUDIO_PORT` to override local settings for a single run.

## Add a dashboard view

To flag urgent work that needs an owner, add this component to [Overview.tsx](../ui/Overview.tsx). It uses the same task list as the board.

```tsx
function NeedsOwner() {
  const { tasks } = useStudio()
  const open = tasks.filter(
    (task) => !task.archived && task.status !== 'done' && task.priority === 'high' && !task.assignee,
  )
  if (!open.length) return null
  return (
    <section className="home-list">
      <h2>Needs an owner</h2>
      {open.map((task) => (
        <a key={task.id} className="line-link" href={'#/tasks/' + task.id}>
          {task.title}
        </a>
      ))}
    </section>
  )
}
```

Replace `<WorkList />` in the overview with `<><NeedsOwner /><WorkList /></>`. Create an unassigned task with high priority, refresh, then assign it and check that it leaves the list.

## Follow a request

| Part | Main files | Responsibility |
| --- | --- | --- |
| Browser | [main.tsx](../ui/main.tsx), [context.tsx](../ui/context.tsx) | Navigation, signed-in user, shared data and refresh |
| Web API | [router.ts](../src/router.ts), [auth.ts](../src/auth.ts) | Session checks, same-origin writes and membership |
| Tasks | [tasks.ts](../src/tasks.ts), [search.ts](../src/search.ts) | Validation, retries, conflicts, history and priorities |
| Documents | [documents.ts](../src/documents.ts), [github.ts](../src/github.ts) | Markdown, media, history and GitHub reads |
| Search | [workspace-search.ts](../src/workspace-search.ts), [search-index.ts](../src/search-index.ts) | Permissions, text indexing and links to matching passages |
| Assistant | [oauth.ts](../src/oauth.ts), [mcp.ts](../src/mcp.ts) | Client grants and tools that call the same operations as the app |
| Recordings | [bot.mjs](../recorder/bot.mjs), [design-sessions.ts](../src/design-sessions.ts), [session-queue.ts](../src/session-queue.ts) | Consent, audio capture, playback and optional processing |
| Local server | [preview.ts](../scripts/preview.ts), [database.ts](../scripts/database.ts) | Loopback HTTP server, filesystem reads and SQLite |
| Hosted server | [cloudflare.config.ts](../cloudflare.config.ts), [oauth.ts](../src/oauth.ts) | Cloudflare bindings and Worker entry point |

## Change hosts or sign-in providers

The [setup scripts](hosting.md) target Cloudflare and GitHub. Moving to another provider takes code changes. If you're working with a coding agent, tell it which services you want to keep and ask it to start with one change.

- **Move the server.** Use [the Worker configuration](../cloudflare.config.ts) to list the services your workspace uses. Start with HTTP requests, the D1 database and the KV store for OAuth grants. Keep the [app routes](../src/router.ts) and [MCP tools](../src/mcp.ts) as you adapt the [Worker entry point](../src/oauth.ts). If you use recordings, account for file storage and background processing too.
- **Change sign-in.** Start with [sign-in and invitations](../src/auth.ts) and [GitHub account lookups](../src/github.ts). Map each existing member to a stable ID from the new provider. You can keep the separate GitHub App that reads Markdown. Check the [MCP consent flow](../src/oauth.ts) against the new identities.

Test with a separate workspace. Check that a viewer can read a brief, that the same viewer can't edit tasks and that removing a member revokes web and MCP access. The [sign-in tests](../src/auth.test.ts) and [MCP tests](../src/oauth.test.ts) cover these cases. Keep the local preview on loopback because it signs every visitor in as the owner.

## Change stored data

Add a migration under [sql/](../sql/) that sorts after the existing files. The local adapter runs this folder on startup. Hosted D1 tracks applied filenames. Use repeatable statements for local startup and test the migration against an existing database as well as a fresh one.

For a new task field, follow `priority` through the schema, validation, API responses, board and assistant tools. Update history, duplicate checks and the search index if the field affects them. Include tests for a stale edit and a viewer trying to write. Run [the checks](../CONTRIBUTING.md) before sharing the change.
