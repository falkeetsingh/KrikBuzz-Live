import { io } from 'socket.io-client'

const SOCKET_PATH = '/ws'
const EVENT_NAME = 'feed:event'
const SYNC_EVENT = 'feed:sync'
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function createMemoryStorage() {
  const values = new Map()
  return {
    getItem(key) {
      return values.get(key) ?? null
    },
    setItem(key, value) {
      values.set(key, value)
    },
  }
}

function getStorage(storage) {
  if (storage) {
    return storage
  }
  if (typeof window !== 'undefined') {
    try {
      if (window.localStorage) {
        return window.localStorage
      }
    } catch {
      return createMemoryStorage()
    }
  }
  return createMemoryStorage()
}

function readCursor(storage, key) {
  let value
  try {
    value = storage.getItem(key)
  } catch {
    return 0
  }
  if (value === null) {
    return 0
  }
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    return 0
  }
  const cursor = Number(value)
  return Number.isSafeInteger(cursor) ? cursor : 0
}

function getChannelKey(matchId) {
  if (matchId === 'demo') {
    return 'demo'
  }
  if (typeof matchId !== 'string' || !UUID_PATTERN.test(matchId)) {
    throw new TypeError('matchId must be demo or a valid match UUID')
  }
  return matchId.toLowerCase()
}

export function createLiveFeed({
  url,
  token,
  matchId,
  storage: providedStorage,
  onStatus = () => {},
  transports,
}) {
  if (typeof url !== 'string' || url.length === 0) {
    throw new TypeError('url is required')
  }
  const channelId = getChannelKey(matchId)
  const storage = getStorage(providedStorage)
  const cursorKey = `krikbuzz-live:${channelId}`
  const cursors = {
    ball: readCursor(storage, `${cursorKey}:ball`),
    commentary: readCursor(storage, `${cursorKey}:commentary`),
  }
  const listeners = new Set()
  const chatListeners = new Set()
  const pendingCommentary = new Map()
  const queues = {
    ball: Promise.resolve(),
    commentary: Promise.resolve(),
  }
  let closed = false
  let manuallyStopped = false

  const getToken = () =>
    typeof token === 'function' ? token() : token

  const socket = io(url, {
    autoConnect: false,
    forceNew: true,
    path: SOCKET_PATH,
    auth: { token: getToken() },
    query: {
      matchId: channelId,
      since: String(cursors.ball),
      commentarySince: String(cursors.commentary),
    },
    reconnection: true,
    ...(transports ? { transports } : {}),
  })

  function refreshHandshake() {
    socket.auth = { token: getToken() }
    socket.io.opts.query = {
      matchId: channelId,
      since: String(cursors.ball),
      commentarySince: String(cursors.commentary),
    }
  }

  function notifyStatus(status, details) {
    try {
      onStatus(status, details)
    } catch (error) {
      console.error('Live-feed status listener failed:', error)
    }
  }

  async function applyToListeners(event) {
    if (listeners.size === 0) {
      throw new Error('Subscribe to the live feed before connecting')
    }
    await Promise.all([...listeners].map((listener) => listener(event)))
  }

  function persistCursor(type, seq) {
    cursors[type] = seq
    try {
      storage.setItem(`${cursorKey}:${type}`, String(seq))
    } catch {
      // Keep the in-memory cursor authoritative for this page lifetime if
      // localStorage is unavailable or full (e.g. private browsing / quota).
    }
  }

  function acknowledgeOnce(entry, payload) {
    if (!entry || entry.acked) {
      return
    }
    entry.acked = true
    entry.acknowledge?.(payload)
  }

  async function applyEvent(event, acknowledge, existingEntry = null) {
    const entry = existingEntry ?? { event, acknowledge, acked: false }
    const type = event?.type
    if (
      !['ball', 'commentary'].includes(type) ||
      event.matchId !== channelId ||
      !Number.isSafeInteger(event.seq) ||
      event.seq < 1
    ) {
      acknowledgeOnce(entry, { error: 'invalid_event' })
      return
    }

    if (event.seq <= cursors[type]) {
      pendingCommentary.delete(event.seq)
      acknowledgeOnce(entry, { type, seq: event.seq })
      return
    }
    if (event.seq !== cursors[type] + 1) {
      acknowledgeOnce(entry, { error: 'sequence_gap' })
      socket.emit(SYNC_EVENT, () => {})
      notifyStatus('recovering', { type, expected: cursors[type] + 1 })
      return
    }

    if (
      type === 'commentary' &&
      Number.isSafeInteger(event.ballSeq) &&
      event.ballSeq > cursors.ball
    ) {
      // Hold the acknowledgement until the associated ball is applied instead
      // of sending an error ack that would cause the server to close the socket.
      if (!pendingCommentary.has(event.seq)) {
        pendingCommentary.set(event.seq, entry)
      }
      socket.emit(SYNC_EVENT, () => {})
      notifyStatus('recovering', { type, expectedBall: event.ballSeq })
      return
    }

    try {
      await applyToListeners(event)
      if (type === 'commentary') {
        pendingCommentary.delete(event.seq)
      }
      persistCursor(type, event.seq)
      acknowledgeOnce(entry, { type, seq: event.seq })

      if (type === 'ball') {
        const ready = [...pendingCommentary.entries()]
          .filter(([, pending]) => pending.event.ballSeq <= cursors.ball)
          .sort((a, b) => a[0] - b[0])
        for (const [seq, pending] of ready) {
          pendingCommentary.delete(seq)
          queues.commentary = queues.commentary.then(() =>
            applyEvent(pending.event, pending.acknowledge, pending),
          )
        }
      }
    } catch (error) {
      acknowledgeOnce(entry, { error: 'event_application_failed' })
      notifyStatus('application-error', { event, error })
    }
  }

  socket.on(EVENT_NAME, (event, acknowledge) => {
    const type = event?.type
    if (!Object.hasOwn(queues, type)) {
      acknowledge?.({ error: 'invalid_event' })
      return
    }
    queues[type] = queues[type].then(() => applyEvent(event, acknowledge))
  })

  socket.on('chat:message', (event) => {
    for (const listener of chatListeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('Chat message listener failed:', error)
      }
    }
  })

  socket.on('connect', () => {
    notifyStatus('connected')
    socket.emit(SYNC_EVENT, () => {})
  })

  socket.on('disconnect', (reason) => {
    notifyStatus('disconnected', reason)
  })

  socket.on('connect_error', (error) => {
    notifyStatus('connection-error', error)
    if (
      [
        'AUTHENTICATION_REQUIRED',
        'FORBIDDEN',
        'INVALID_MATCH',
        'INVALID_CURSOR',
        'FUTURE_CURSOR',
      ]
        .includes(error.data?.code)
    ) {
      manuallyStopped = true
      socket.disconnect()
    }
  })

  socket.on('feed:error', (error) => {
    notifyStatus('feed-error', error)
  })

  socket.io.on('reconnect_attempt', refreshHandshake)

  return {
    subscribe(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('Live-feed listener must be a function')
      }
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribeChat(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('Chat listener must be a function')
      }
      chatListeners.add(listener)
      return () => chatListeners.delete(listener)
    },
    connect() {
      if (closed) {
        throw new Error('Live feed has been closed')
      }
      if (listeners.size === 0) {
        throw new Error('Subscribe to the live feed before connecting')
      }
      manuallyStopped = false
      refreshHandshake()
      socket.connect()
    },
    sync() {
      if (socket.connected) {
        socket.emit(SYNC_EVENT, () => {})
      }
    },
    disconnect() {
      manuallyStopped = true
      socket.disconnect()
    },
    close() {
      if (closed) {
        return
      }
      closed = true
      manuallyStopped = true
      socket.io.off('reconnect_attempt', refreshHandshake)
      socket.io.disconnect()
      listeners.clear()
      chatListeners.clear()
      pendingCommentary.clear()
    },
    getCursors() {
      return { ...cursors }
    },
    get connected() {
      return socket.connected
    },
    get manuallyStopped() {
      return manuallyStopped
    },
  }
}
