# Host a team workspace

This guide follows the template's default setup. If your studio has its own infrastructure or sign-in system, see [Change hosts or sign-in providers](customize.md#change-hosts-or-sign-in-providers).

A Cloudflare Worker serves the app and its MCP endpoint. D1 holds team data and search indexes. Workers KV stores OAuth grants. A read-only GitHub App fetches the Markdown from a private repository. A second GitHub App handles sign-in.

You'll need a private copy of the template, a domain on Cloudflare and permission to register GitHub Apps for the repository owner. You can use a separate private repository for documents. Publish its `docs/` folder first, including the `<!-- studiowick:v1 -->` marker in `docs/index.md`. Members can read all published pages, supported media and commit subjects for those files.

## Prepare Cloudflare

Install Bun 1.5.0 and Node 24.22+ (24.x) or 26.12+ (26.x). Run `bun run setup` once from the project root. Use the [Cloudflare CLI](https://developers.cloudflare.com/cf/agents/) included with the project.

```bash
bun run cf auth login
bun run cf auth whoami
```

Choose the account that manages your domain. Replace the sample account ID below with your own. Keep this variable in the shell for all Cloudflare commands. Use a different database and namespace for each workspace.

```bash
export CLOUDFLARE_ACCOUNT_ID=your-account-id
bun run cf d1 create --name studiowick
bun run cf kv namespaces create --title studiowick-oauth
```

Copy the database UUID and KV namespace ID. If you have dedicated resources for this workspace, reuse their IDs and skip creation. Run the hosted setup.

```bash
bun run setup --hosted
```

Pick an unused Worker name and a dedicated hostname, such as `team.example.com`. Enter the GitHub repository as `owner/repository` and choose its publication branch. The wizard saves these settings and the two IDs in `.local/hosting.json`. Check that file before applying the database migrations.

```bash
bun run cf:migrate
```

This applies the files under `sql/` and tracks completed migrations. Keep the recording tables even if you skip the bot. Search uses them to check permissions.

## Register the two GitHub Apps

Use a browser signed into GitHub with permission to create apps for the account or organization that owns the documents. The helper uses the [GitHub App manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). It listens on this computer for up to 30 minutes per step.

1. Run `node scripts/register.mjs YOUR_GITHUB_LOGIN` with the individual username of the person who will manage the workspace. Check the owner ID in the terminal. This person will have full access, including to recordings.
2. Open the printed loopback link. Review the private app's read-only Contents permission. After creation, choose **Only select repositories**, select the documents repository and install. Wait for the terminal to confirm the installation.
3. Run `node scripts/register.mjs --login` and open the new link. Create the public sign-in app. It requests no repository permissions. You can skip installation for this app.
4. Find the deployment file at the path printed by the helper. It contains the GitHub private key and client secret. Keep it outside the repository and restrict access to your account.

## Deploy and check access

```bash
bun run cf:deploy --dry-run
```

Check the Worker name, repository and D1 and KV bindings against your settings. The dry run checks the package locally.

For the first deployment, replace the path below with the one from the helper. On Windows with Git Bash, use a quoted path such as `"/c/Users/me/AppData/Local/Studiowick/team.example.com-deployment.json"`.

```bash
bun run cf:deploy --secrets-file "/path/to/team.example.com-deployment.json"
```

Store the credentials in a secret manager, then remove the temporary deployment file. Sign in at your new hostname with the owner account. Check that Documents shows the expected pages. Add one viewer on **Team** and confirm they can read the brief but can't change a task. The app checks the numeric GitHub ID on sign-in. A public sign-in app still requires an invitation to enter the workspace.

| Role | Access |
| --- | --- |
| Viewer | Read documents, discussions, tasks, team and activity |
| Contributor or lead | Also comment and edit tasks. Recording access requires a separate grant. |
| Owner | Also manage members, review all recordings and delete recordings. The primary owner can grant or remove co-owner access. |

## Update the workspace

Push Markdown changes to the configured branch. On access, the Worker checks GitHub for updates after two minutes. For faster refreshes, set `STUDIO_WEBHOOK=1` at build time, add the Worker secret `DOCS_WEBHOOK_SECRET` and configure a GitHub push webhook at `https://team.example.com/hooks/github` with the same secret and JSON delivery.

For code updates, run `bun run verify`, apply new migrations with `bun run cf:migrate`, then run `bun run cf:deploy`. The command rebuilds before deploying. Keep optional environment variables set on every build. Use [the recording guide](recordings.md) to add storage, reviewers and transcription.

Automated builds can supply `STUDIO_WORKER`, `STUDIO_REPO`, `STUDIO_BRANCH`, `STUDIO_DOMAIN`, `STUDIO_D1_ID`, `STUDIO_KV_ID` and `STUDIO_NAME` in the environment. These override local settings. Keep credentials in Worker secrets. The included GitHub workflow runs tests and builds only.

## Connect an assistant

Use an agent that supports remote MCP over Streamable HTTP and OAuth.

1. In the hosted app, open **Use in chat** in the sidebar and select **Copy MCP URL**.
2. Add a remote MCP server in your agent's settings. Paste the URL, such as `https://team.example.com/mcp`, and choose OAuth. If the agent asks for an OAuth resource, use the same URL.
3. Sign in with an invited GitHub account. Check the client name and destination, choose the permissions below and select **Connect**.
4. Ask your agent to find a project brief and list the open tasks linked to it.

| Permission | What the client can do |
| --- | --- |
| Read workspace (default) | Read published docs and discussions, tasks and notes, team logins and roles, and recent activity. |
| Read recordings (optional) | Read transcripts, summaries and your private review notes, including speaker names and timestamps. You need [access to the recording archive](recordings.md#share-recordings-with-a-team) to see this option. |
| Edit tasks (optional) | Create, change and archive tasks as you. This option appears for members who can edit tasks. |

Search covers documents and tasks by default. Once you've [shared a transcribed call](recordings.md#share-recordings-with-a-team) and granted recording access, ask explicitly for the transcript.

> Find the part of the review transcript where we discussed shadows. Link to the timestamp and show me what the current lighting brief says.

The server checks membership on every call. Remove a member on Team to cut off their web and MCP access. Manage any direct GitHub access separately.

### Check client compatibility

If sign-in fails, check that the agent sends the exact `/mcp` URL as its OAuth resource and uses PKCE with S256. The server supports dynamic client registration and client ID metadata documents.

Desktop clients can use a loopback callback such as `http://127.0.0.1:4919/callback`. The port can vary. Clients with a fixed callback on another domain need an [explicitly supported redirect](../src/oauth.ts). The template accepts the default ChatGPT connector callback. If your ChatGPT client provides a dedicated callback, set `STUDIO_CHATGPT_REDIRECT_URI` to that exact ChatGPT URL at build time.
