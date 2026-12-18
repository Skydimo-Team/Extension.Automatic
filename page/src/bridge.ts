import type {
  ActivityEntry,
  AutomaticConfig,
  BridgeEvent,
  BridgeStatus,
  ErrorPayload,
  SaveResultPayload,
  SchedulerStatePayload,
  SnapshotPayload,
  SystemStatePayload,
} from './types'
import { setLocale } from './i18n'
import { isConfigSnapshot, normalizeSkippedActions } from './scheduler'
import { authenticateExtensionSocket } from './extensionPageSession.js'

interface ExtPageEnv {
  extId: string
  wsUrl: string
  locale?: string
}

declare global {
  interface Window {
    __SKYDIMO_EXT_PAGE__?: Partial<ExtPageEnv>
  }
}

type BridgeListener = (event: BridgeEvent) => void
type StatusListener = (status: BridgeStatus) => void

const PAGE: ExtPageEnv = {
  extId: window.__SKYDIMO_EXT_PAGE__?.extId ?? 'automatic',
  wsUrl: window.__SKYDIMO_EXT_PAGE__?.wsUrl ?? 'ws://127.0.0.1:38960',
  locale: window.__SKYDIMO_EXT_PAGE__?.locale,
}

function asRecord(value: unknown) {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {}
}

function asArray<T>(value: unknown) {
  return Array.isArray(value) ? (value as T[]) : []
}

function normalizeSnapshot(value: unknown): SnapshotPayload {
  const payload = asRecord(value)
  return {
    // Preserve an invalid/missing config for App's readiness check; never turn
    // an incomplete response into an editable empty configuration.
    config: payload.config as AutomaticConfig,
    devices: asArray(payload.devices),
    effects: asArray(payload.effects),
  }
}

function normalizeProcessApps(
  value: unknown,
): SystemStatePayload['process']['apps'] {
  return asArray<Record<string, unknown>>(value)
    .map((entry) => {
      const name = typeof entry.name === 'string' ? entry.name : undefined
      if (!name) {
        return null
      }

      return {
        name,
        instance_count:
          typeof entry.instance_count === 'number' && Number.isFinite(entry.instance_count)
            ? Math.max(0, Math.floor(entry.instance_count))
            : 0,
      }
    })
    .filter((entry): entry is SystemStatePayload['process']['apps'][number] => entry !== null)
}

function normalizeFocusTarget(
  value: unknown,
): SystemStatePayload['focus']['current'] {
  const payload = asRecord(value)
  const app_name = typeof payload.app_name === 'string' ? payload.app_name : undefined
  const window_title =
    typeof payload.window_title === 'string' ? payload.window_title : undefined

  if (!app_name && !window_title) {
    return undefined
  }

  return {
    app_name,
    window_title,
  }
}

function normalizeSystemState(value: unknown): SystemStatePayload {
  const payload = asRecord(value)
  const process = asRecord(payload.process)
  const focus = asRecord(payload.focus)

  return {
    process: {
      supported: process.supported === true,
      apps: normalizeProcessApps(process.apps),
    },
    focus: {
      supported: focus.supported === true,
      current: normalizeFocusTarget(focus.current),
    },
  }
}

function normalizeSchedulerState(value: unknown): SchedulerStatePayload {
  const payload = asRecord(value)
  return {
    enabled: payload.enabled !== false,
    matchedRuleIds: asArray<string>(payload.matchedRuleIds),
    activeRuleId:
      typeof payload.activeRuleId === 'string' ? payload.activeRuleId : undefined,
    activeSource:
      payload.activeSource === 'rule' || payload.activeSource === 'baseline'
        ? payload.activeSource
        : 'none',
    activeName:
      typeof payload.activeName === 'string' ? payload.activeName : undefined,
    activeActions: asArray(payload.activeActions),
    rules: asArray(payload.rules),
    lastRecomputeAt:
      typeof payload.lastRecomputeAt === 'string'
        ? payload.lastRecomputeAt
        : undefined,
    lastAppliedAt:
      typeof payload.lastAppliedAt === 'string' ? payload.lastAppliedAt : undefined,
    lastErrors: asArray(payload.lastErrors),
    lastSkipped: normalizeSkippedActions(payload.lastSkipped),
  }
}

function normalizeActivity(value: unknown) {
  return asArray<ActivityEntry>(value)
}

function normalizeSaveResult(value: unknown): SaveResultPayload {
  const payload = asRecord(value)
  return {
    action: typeof payload.action === 'string' ? payload.action : 'unknown',
    ok: payload.ok === true,
    requestId: typeof payload.requestId === 'string' ? payload.requestId : undefined,
    config: isConfigSnapshot(payload.config) ? payload.config as AutomaticConfig : undefined,
  }
}

function normalizeError(value: unknown): ErrorPayload {
  const payload = asRecord(value)
  return {
    action: typeof payload.action === 'string' ? payload.action : 'unknown',
    message: typeof payload.message === 'string' ? payload.message : 'Unknown error',
    requestId: typeof payload.requestId === 'string' ? payload.requestId : undefined,
  }
}

class ExtensionBridge {
  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private listeners = new Set<BridgeListener>()
  private statusListeners = new Set<StatusListener>()
  private rpcId = 1
  private status: BridgeStatus = 'disconnected'
  private shouldReconnect = false

  subscribe(listener: BridgeListener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeStatus(listener: StatusListener) {
    this.statusListeners.add(listener)
    listener(this.status)
    return () => this.statusListeners.delete(listener)
  }

  connect() {
    this.shouldReconnect = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }

    this.setStatus('connecting')
    const socket = new WebSocket(PAGE.wsUrl)
    this.ws = socket

    socket.onopen = () => {
      if (this.ws !== socket) return
      this.setStatus('connected')
      this.send('bootstrap')
    }

    socket.onmessage = (event) => {
      if (this.ws !== socket) return
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        return
      }

      if (payload.method !== 'event') {
        return
      }

      const params = asRecord(payload.params)
      if (params.event === 'locale-changed') {
        const locale = typeof asRecord(params.data).locale === 'string'
          ? (asRecord(params.data).locale as string)
          : null
        if (locale) {
          setLocale(locale)
        }
        return
      }

      if (params.event !== `ext-page-message:${PAGE.extId}`) {
        return
      }

      const data = asRecord(params.data)
      if (typeof data.type !== 'string') {
        return
      }

      let normalizedEvent: BridgeEvent | null = null
      if (data.type === 'snapshot') {
        normalizedEvent = { type: 'snapshot', data: normalizeSnapshot(data.data) }
      } else if (data.type === 'audio_devices') {
        normalizedEvent = { type: 'audio_devices', data: asArray(data.data) }
      } else if (data.type === 'system_state') {
        normalizedEvent = {
          type: 'system_state',
          data: normalizeSystemState(data.data),
        }
      } else if (data.type === 'scheduler_state') {
        normalizedEvent = {
          type: 'scheduler_state',
          data: normalizeSchedulerState(data.data),
        }
      } else if (data.type === 'activity') {
        normalizedEvent = { type: 'activity', data: normalizeActivity(data.data) }
      } else if (data.type === 'save_result') {
        normalizedEvent = {
          type: 'save_result',
          data: normalizeSaveResult(data.data),
        }
      } else if (data.type === 'error') {
        normalizedEvent = { type: 'error', data: normalizeError(data.data) }
      }

      if (!normalizedEvent) {
        return
      }

      for (const listener of this.listeners) {
        listener(normalizedEvent)
      }
    }

    socket.onclose = () => {
      if (this.ws !== socket) return
      this.ws = null
      this.setStatus('disconnected')
      if (this.shouldReconnect && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          this.connect()
        }, 3000)
      }
    }
    this.authenticateSocket(socket)
  }

  private authenticateSocket(socket: WebSocket) {
    authenticateExtensionSocket(socket, {
      onError: (error, request) => {
        if (this.ws !== socket) return
        if (error.fatal) this.shouldReconnect = false
        const requestId = (request?.params?.data as { requestId?: unknown } | undefined)?.requestId
        for (const listener of this.listeners) {
          listener({ type: 'error', data: {
            action: request?.params?.data?.type ?? 'connection',
            message: error.message,
            requestId: typeof requestId === 'string' ? requestId : undefined,
            outcomeUnknown: error.code === 'rpc_timeout',
          } })
        }
      },
    })
  }

  disconnect() {
    this.shouldReconnect = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.ws?.close()
    this.ws = null
    this.setStatus('disconnected')
  }

  send(type: string, payload: Record<string, unknown> = {}) {
    if (this.status !== 'connected' || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false
    }

    this.ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: this.rpcId++,
      method: 'ext_page_send',
      params: {
        extId: PAGE.extId,
        data: {
          type,
          ...payload,
        },
      },
    }))
    return true
  }

  private setStatus(status: BridgeStatus) {
    this.status = status
    for (const listener of this.statusListeners) {
      listener(status)
    }
  }
}

export const bridge = new ExtensionBridge()
