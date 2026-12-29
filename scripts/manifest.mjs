import { randomBytes } from 'node:crypto'

// Keep repository access private. GitHub requires a webhook URL whenever
// hook_attributes is present, even when delivery is disabled.
export function registrationManifest(origin, base, login) {
  return {
    name: (login ? 'Studiowick Sign-In ' : 'Studiowick ') + randomBytes(3).toString('hex'),
    url: origin,
    redirect_url: base + '/registered',
    ...(login ? { callback_urls: [origin + '/auth/callback'] } : {}),
    public: login,
    default_permissions: login ? {} : { contents: 'read' },
    default_events: [],
    request_oauth_on_install: false,
    description: login
      ? 'Sign in to the invite-only Studiowick workspace.'
      : 'Read published Markdown documents for Studiowick.',
  }
}
