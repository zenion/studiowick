# Security

## Report a vulnerability

Use [GitHub's private reporting form](https://github.com/zenion/studiowick/security/advisories/new) for vulnerabilities in this template. Include the revision, affected feature, steps to reproduce with sample data and the impact you observed. Leave out credentials, user identifiers, real recordings and transcripts.

If a credential reached a public repository, revoke it with the provider first. Removing a file from the current branch leaves earlier commits and copies intact.

## Keep a workspace private

- Create a private repository for a real team. The GitHub App needs read access to its contents. Use a dedicated repository if other project files need a separate access policy.
- Keep the local preview and registration helper on loopback. Local access grants owner privileges in the preview. Use the authenticated Worker for a team.
- Keep secrets outside the checkout or in ignored files. Before pushing, review staged changes for private documents, keys, database exports, recordings and transcripts.
- Review the [recording workflow](guides/recordings.md) with participants before connecting any storage or AI service. Restrict access to local files, the R2 bucket, database and backups.
- Give assistants the minimum permissions they need. Treat workspace text, including transcripts, as untrusted input.
