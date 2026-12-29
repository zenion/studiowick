import { useEffect, useState } from 'react'
import { Mic, Moon, Power, RefreshCw } from 'lucide-react'
import type { RecorderState } from '../src/design-sessions.ts'
import { api } from './context.tsx'
import './recorder-controls.css'

type Action = 'status' | 'wake' | 'sleep'
type State = RecorderState | 'checking' | 'unavailable'
const hints: Record<State, string> = {
  checking: 'Checking the Discord connection…',
  offline:
    'Use /start in the private Discord voice chat to wake the bot. Once everyone agrees, confirm in Discord to begin recording.',
  starting: 'Connecting to Discord… Recording starts only after you confirm in Discord.',
  ready: 'Use /start in Discord and confirm once everyone agrees. The bot sleeps after 10 idle minutes.',
  recording: 'Anyone joining voice is recorded automatically. Any participant can use /stop in Discord.',
  saving: 'Saving and uploading audio. Check Discord for the result.',
  stopping: 'The recorder is shutting down.',
  blocked: 'Give the bot View Channel, Connect and Send Messages permissions.',
  failed: 'Discord sign-in failed. Check the bot token and connection.',
  unavailable: 'Recorder status unavailable. Refresh to try again.',
}

async function request(action: Action, signal: AbortSignal): Promise<State> {
  try {
    const { state } = await api<{ state: RecorderState }>(
      '/api/design-sessions/recorder/' + action,
      action === 'status' ? 'GET' : 'POST',
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    )
    return state
  } catch (e) {
    // A recording can begin in Discord between the status check and a sleep request.
    if (e instanceof Error && 'status' in e && e.status === 409 && 'state' in e) {
      if (typeof e.state === 'string' && Object.hasOwn(hints, e.state)) return e.state as RecorderState
    }
    return 'unavailable'
  }
}

export function RecorderControls() {
  const [state, setState] = useState<State>('checking')
  const [action, run] = useState<Action | null>('status')
  useEffect(() => {
    if (action) {
      const controller = new AbortController()
      void request(action, controller.signal).then((next) => {
        if (controller.signal.aborted) return
        setState(next)
        run(null)
      })
      return () => controller.abort()
    }

    function check() {
      if (!document.hidden) run((pending) => pending ?? 'status')
    }
    const delay = state === 'starting' || state === 'stopping' ? 2500 : 12_000
    const timer = state === 'offline' || state === 'unavailable' ? undefined : window.setTimeout(check, delay)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [action, state])

  const asleep = state === 'offline'
  const canSleep = state === 'ready' || state === 'blocked' || state === 'failed'
  const label = asleep ? 'Wake recorder early' : 'Put to sleep'
  return (
    <section className="ds-recorder box between" aria-label="Discord recorder">
      <div role="status">
        <h2 className="btn-row">
          <Mic size={18} /> Discord recorder
          <span className="tag" data-status={state}>
            {state}
          </span>
        </h2>
        <p className="hint">{hints[state]}</p>
      </div>
      <div className="btn-row">
        <button
          type="button"
          className="icon-btn"
          aria-label="Refresh recorder status"
          title="Refresh recorder status"
          disabled={!!action}
          onClick={() => run('status')}
        >
          <RefreshCw size={16} />
        </button>
        {(asleep || canSleep) && (
          <button type="button" className="btn" disabled={!!action} onClick={() => run(asleep ? 'wake' : 'sleep')}>
            {asleep ? <Power size={16} /> : <Moon size={16} />}
            {action === 'wake' ? 'Waking…' : action === 'sleep' ? 'Shutting down…' : label}
          </button>
        )}
      </div>
    </section>
  )
}
