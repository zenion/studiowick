# Studiowick

Studiowick gives a small studio a shared task board, a Markdown library and an optional Discord recorder. Link a task to a paragraph in a project brief, then search the transcript to hear why the team made that choice.

[Create a repository from this template](https://github.com/zenion/studiowick/generate) · [Team hosting](guides/hosting.md) · [Discord recorder](recorder/README.md) · [Customize the app](guides/customize.md)

![The task board for a sample studio print sale, with ideas, assignments and linked documents](guides/board.png)

## Start on your computer

Install [Bun 1.5.0](https://bun.com/docs/installation). That's all you need to run the app locally. [Why Bun?](#why-we-use-bun)

For your team, choose **Use this template** on GitHub and clone your new private repository. Files in a public repository stay public even if your app requires sign-in.

To try the print sale example in a local checkout, run

```bash
git clone https://github.com/zenion/studiowick.git
cd studiowick
bun run setup
bun start
```

In your own clone, start at `bun run setup`. Setup asks for a workspace name and port, then installs the dependencies in `bun.lock`. Press Enter for the defaults. Open the URL in the terminal, usually [127.0.0.1:4919](http://127.0.0.1:4919/).

Create your first task in the setup guide. Open **Documents → Getting started** to link a task to the sample brief, then press Ctrl+K or Command+K to find both. You can reopen the guide from the sidebar.

Local mode signs you in as the owner. Keep it on a trusted computer and leave the server on loopback. Anyone who can reach it can read the workspace, including local recordings.

## Choose what to set up next

| What you want to do | Where to start |
| --- | --- |
| Replace the example project | Edit [the Markdown files](docs/index.md) in `docs/` and refresh the browser. |
| Share a board with your team | [Host the app](guides/hosting.md) on Cloudflare and invite people by GitHub username. |
| Record a call | [Set up the Discord bot](recorder/README.md) in a private channel. Everyone must agree before the bot starts recording. |
| Find a quote from a meeting | [Add a transcript](guides/recordings.md) and follow a timestamp back to the audio. |
| Connect an assistant | [Enable an MCP client](guides/hosting.md#connect-an-assistant) with read access. Grant task edits and recording access separately. |
| Add a view or change the data model | Follow the [code guide](guides/customize.md). |

Local tasks, comments and test members live in `.local/preview.sqlite`. A hosted team starts with its own database. By default the recorder saves audio to disk. Configure uploads, transcription and summaries separately.

## Common commands

| Command | Use |
| --- | --- |
| `bun run setup` | Update the local name or port. Restart the app afterward. |
| `bun start --ephemeral` | Try the board with an in-memory database. |
| `bun start --no-sessions` | Hide the local recording archive. |
| `bun run verify` | Check types, lint, formatting, tests, the browser build and local startup. |
| `bun run cf:deploy --dry-run` | Package the Worker and inspect its bindings offline. |

## Why we use Bun

We chose Bun for fast installs and short rebuilds. Its [package manager](https://bun.com/docs/pm/cli/install) caches dependencies between installs. Build speed matters because `bun start` rebuilds the browser app each time you launch the preview. Bun includes a [bundler](https://bun.com/docs/bundler) and runs the TypeScript server directly. A Node.js setup would need a separate bundler.

The preview and the hosted app share [the same request handlers](src/router.ts). Cloudflare runs the app and its recording queue on [workerd](https://github.com/cloudflare/workerd). For on-demand recording, a [separate Worker](recorder/host/worker.ts) starts a [container](recorder/Dockerfile) that runs the Discord bot on the same Bun version you use locally.

To run the main app's tests or deploy to Cloudflare, install [Node.js](https://nodejs.org/) 24.22 or later in the 24.x series, or 26.12 or later in the 26.x series. Recorder tests need FFmpeg and a separate install in `recorder/`. See [Contributing](CONTRIBUTING.md).

## License

[MIT](LICENSE). The browser build includes [Public Sans](https://github.com/uswds/public-sans) with its Open Font License in `OFL.txt`.
