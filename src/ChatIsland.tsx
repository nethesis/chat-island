import { createPortal } from 'react-dom'
import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useDrag } from './drag'
import { Chat, DOMAIN } from './xmpp'
import { noticeText } from './notice'
import { chime } from './sound'
import { isShared, noChat, peerOf, useStore } from './store'
import type { GuestInfo } from './api'
import { chatHost, deleteHistory, fetchContacts, fetchConversations, fetchPresence, fetchInactive, fetchChatUsers, fetchMobile, getGuest, inviteGuest, listShared, newGuestLink, shareGroup, removeGuest, revokeGuest, searchMessages } from './api'
import { dropWebPush, registerWebPush } from './push'
import { emit, listen, type ContactsEvent } from './events'
import { Dock } from './components/Dock'
import { ChatWindow, type WindowActions } from './components/ChatWindow'
import { NewChat } from './components/NewChat'
import { appAttachment } from './components/MessageList'
import { emojify } from './shortcodes'
import { isGuest, isGuestNick, nickName, type Config, type ConversationSummary, type Message } from './types'
import { useDark, type Theme } from './theme'
import './index.css'
import { t, toLang } from './i18n'

export interface ChatIslandProps {
  /** Base64 of "<cti_host>:<cti_username>:<cti_token>", the same shape phone-island uses. */
  dataConfig: string
  /** Where the island sits; default bottom-right. With a host drag, panels open away from this corner. */
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left'
  /** 'light', 'dark' or 'system'; default follows the host's `dark` class on <html>. */
  theme?: Theme
  /** URL of chat-island-sw.js served by the host app; enables notifications when the tab is closed. */
  serviceWorker?: string
  /** How many chat heads the dock keeps; older ones drop off. Default 5. */
  maxHeads?: number
  /** Show the "new chat" button with the operator picker. Off when the host has its own list. Default true. */
  newChatButton?: boolean
  /** Notification permission: 'auto' asks once online, 'click' waits for the bell. Default 'click'. */
  notifications?: 'auto' | 'click'
  /** Connected but invisible: only the events, for a host whose chat lives elsewhere (CTI with NethLink running). No sound, notifications, push or read receipts. */
  headless?: boolean
  /** Play a short chime when a message arrives and its window is not in view (default true). */
  sound?: boolean
  /** The host has a side panel to pin the chat to (events chat-island-pin, chat-island-pin-target). */
  pinnable?: boolean
  /** The browser's own tooltips for the heads' names: for a host window sized to the dock (NethLink), where a drawn one is cut off. */
  nativeTooltips?: boolean
  /** 'it' or 'en'; default the browser's language, as in phone-island. */
  language?: string
  /** The host's density: 'compact' tightens the spacing (font sizes stay). Default 'standard'. */
  density?: 'standard' | 'compact'
  /** The host's accent color: 'emerald' (default, the CTI), 'blue' (NethLink) or 'orange' (WebTop, NethService). */
  accent?: 'emerald' | 'blue' | 'orange'
  /** The other app the chat windows can move to (NethLink and the CTI): a "Move to" item in each chat's menu.
   *  Where they live is the person's choice, kept on the server; told to the host as chat-island-host. */
  moveTo?: { host: 'cti' | 'nethlink'; label: string }
  /** Drag the island around the page (default true); off when the host moves its own window. */
  drag?: boolean
  /** Host drag from the dock and the window header, instead of the island's own (e.g. to move an app window). */
  onDragStart?: (e: React.PointerEvent) => void
}

/** A link that no longer lets anyone in: made private, or expired. */
const linkClosed = (g: GuestInfo) => g.revoked || g.expires * 1000 <= Date.now()

function summarize(): ConversationSummary[] {
  const st = useStore.getState()
  return Object.values(st.conversations)
    .map((c) => {
      const m = c.messages[c.messages.length - 1]
      const contact = st.contacts[c.peer]
      return {
        peer: c.peer,
        kind: c.kind,
        name: c.kind === 'group' ? c.name ?? c.peer.split('@')[0] : contact?.name ?? st.inactive[c.peer] ?? c.peer,
        inactive: c.kind === 'group' ? undefined : !!st.inactive[c.peer],
        nochat: c.kind === 'group' ? undefined : noChat(st, c.peer),
        avatar: c.kind === 'group' ? c.avatar : contact?.avatar,
        online: c.kind === 'group' ? false : !!st.online[c.peer],
        mobile: c.kind === 'group' ? false : !!st.mobile[c.peer],
        presence: c.kind === 'group' ? undefined : contact?.presence,
        owner: c.kind === 'group' ? !!c.owner : undefined,
        unread: c.unread,
        members: c.members,
        locked: c.kind === 'group' && isShared(st.shared, c.peer) ? !!st.locked[c.peer.split('@')[0]] : undefined,
        guests: c.kind === 'group' && isShared(st.shared, c.peer) ? Object.fromEntries((c.members ?? []).filter(isGuest).map((u) => [u, st.guests[u] ?? ''])) : undefined,
        muted: !!st.muted[c.peer],
        last: m ? { body: m.notice ? noticeText(m.notice, (u) => st.contacts[u]?.name ?? u, st.me, m.mine ? st.me : m.nick ?? m.from) : plain(m.body), ts: m.ts, mine: m.mine, oob: m.oob, nick: m.nick && nickName(m.nick) } : undefined,
      }
    })
    .filter((c) => c.last || c.kind === 'group')
    .sort((a, b) => (b.last?.ts ?? 0) - (a.last?.ts ?? 0))
}

/** Keeps a render error from unmounting the host page; closes the window, gives up after 3 failures. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  private failures: number[] = []
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(e: Error) {
    emit('chat-island-error', { scope: 'render', message: e.message })
    const now = Date.now()
    this.failures = [...this.failures.filter((t) => now - t < 10000), now]
    if (this.failures.length >= 3) return
    useStore.getState().closeChat()
    window.setTimeout(() => this.setState({ failed: false }), 0)
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

function parseConfig(dataConfig: string): Config | null {
  try {
    const [host, username, token] = atob(dataConfig).split(':')
    return host && username && token ? { host, username, token } : null
  } catch {
    return null
  }
}

/** A one-line preview of a message: Markdown marks dropped, a code block shown as its text. */
const plain = (s: string) => (appAttachment(s) ? t('Common.Attachment') : emojify(s)).replace(/```[^\n]*\n?/g, '').replace(/(\*\*|__|~~|`)/g, '').replace(/(^|\s)[*_](\S[^*_]*)[*_]/g, '$1$2').replace(/\s+/g, ' ').trim()

/** Keeps a panel mounted until it has shrunk back into the dock; skip drops it at once. */
function useExit<T>(value: T, skip = false): [T, boolean, (e: React.AnimationEvent) => void] {
  const [kept, setKept] = useState(value)
  useEffect(() => {
    if (value || skip) return setKept(value)
    // Fallback for when no animation runs: reduced motion, a hidden tab.
    const t = window.setTimeout(() => setKept(value), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 400)
    return () => window.clearTimeout(t)
  }, [value]) // eslint-disable-line react-hooks/exhaustive-deps
  const onEnd = (e: React.AnimationEvent) => !value && e.target === e.currentTarget && setKept(value)
  return [value || (skip ? value : kept), !value && !skip && !!kept, onEnd]
}

useStore.setState({ lang: toLang() })

export function ChatIsland({ dataConfig, position = 'bottom-right', theme, serviceWorker, maxHeads = 5, newChatButton = true, notifications = 'click', sound = true, drag: draggable = true, onDragStart, headless = false, pinnable = false, nativeTooltips = false, accent, language, density, moveTo }: ChatIslandProps) {
  // Every string follows the language: a change remounts the island in the new one.
  useLayoutEffect(() => useStore.setState({ lang: toLang(language) }), [language])
  const lang = useStore((st) => st.lang)
  const cfg = useMemo(() => parseConfig(dataConfig), [dataConfig])
  // Read at the moment they are needed: changing them must not tear the connection down.
  const cfgRef = useRef(cfg)
  const soundRef = useRef(sound)
  const notificationsRef = useRef(notifications)
  const headlessRef = useRef(headless)
  headlessRef.current = headless
  useEffect(() => {
    cfgRef.current = cfg
    soundRef.current = sound
    notificationsRef.current = notifications
  }, [cfg, sound, notifications])
  useEffect(() => useStore.setState({ maxHeads, newChatButton, pinnable, nativeTooltips }), [maxHeads, newChatButton, pinnable, nativeTooltips])
  useEffect(() => useStore.setState({ moveTo }), [moveTo?.host, moveTo?.label]) // eslint-disable-line react-hooks/exhaustive-deps
  // A pinnable host tells where its rail and panel are; while the rail is there the heads live in it and nothing floats.
  useEffect(() => listen<{ el: HTMLElement | null }>('chat-island-rail-target', ({ el }) => useStore.setState({ rail: el ?? null })), [])
  useEffect(() => listen<{ el: HTMLElement | null }>('chat-island-pin-target', ({ el }) => useStore.setState({ panel: el ?? null })), [])
  const { rail, panel } = useStore(useShallow((st) => ({ rail: st.rail, panel: st.panel })))
  // Pinned, the chat is part of the host's page: its theme, not the island's own choice.
  const [dark] = useDark(theme, !!rail)
  // Back from the browser's page cache the old connection is gone: start a new one.
  const [epoch, setEpoch] = useState(0)
  // Chats with people outside the PBX need a gateway that has them: older ones answer 404.
  const [canInvite, setCanInvite] = useState(false)
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && setEpoch((n) => n + 1)
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [])
  const chat = useRef<Chat | null>(null)
  const loading = useRef(new Set<string>())
  const pushDone = useRef(false)
  const pushNode = useRef<{ service: string; node: string } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const drag = useDrag(rootRef, `chat-island-pos:${cfg?.host ?? ''}:${cfg?.username ?? ''}`)
  const { open, picker, status } = useStore(useShallow((st) => ({ open: st.open, picker: st.picker, status: st.status })))
  // What a pinned host should show in its panel: a conversation, the picker, or nothing.
  useEffect(() => emit('chat-island-window', { open, picker }), [open, picker, rail])

  const actions: WindowActions = useMemo(
    () => ({
      // Read receipt: the newest message from the peer, once, only while the window is really in view.
      seen: (peer) => {
        const c = useStore.getState().conversations[peer]
        if (headlessRef.current || document.visibilityState !== 'visible' || !c) return
        const last = c.messages.findLast((m) => !m.mine && m.oid)
        if (!last || last.ts <= (c.myRead ?? 0)) return
        useStore.setState((s) => ({ conversations: { ...s.conversations, [peer]: { ...s.conversations[peer], myRead: last.ts } } }))
        chat.current?.marker(peer, 'displayed', last.oid!).catch(() => {})
      },
      // A failure is thrown back to the composer, which gives the text back to the person.
      // Attachments go up first, then travel in one message with the text as their caption.
      send: async (peer, text, reply, files = []) => {
        const c = chat.current
        if (!c) throw new Error('not connected')
        try {
          const links: string[] = []
          for (const f of files) links.push(await c.upload(f))
          const body = text || files.map((f) => f.name).join(', ')
          useStore.getState().addMessage(peer, await c.send(peer, emojify(body), links.length ? links : undefined, reply))
        } catch (e) {
          emit('chat-island-error', { scope: 'send', message: (e as Error).message })
          throw e
        }
      },
      // Typing hints only to someone in the chat: to an offline account they would turn into empty pushes.
      typing: (peer, composing) => useStore.getState().online[peer] && chat.current?.typing(peer, composing).catch(() => {}),
      upload: async (peer, file) => {
        const c = chat.current
        if (!c) return
        try {
          const url = await c.upload(file)
          useStore.getState().addMessage(peer, await c.send(peer, file.name, url))
        } catch (e) {
          emit('chat-island-error', { scope: 'upload', message: (e as Error).message })
        }
      },
      // Owner only: every change is told to the group as well, so each member's client refreshes it.
      editGroup: async (room, change) => {
        const c = chat.current
        const st = useStore.getState()
        if (!c) return
        try {
          if (change.add?.length) {
            await c.addMembers(room, change.add, st.conversations[room]?.name ?? '')
            await c.groupNotice(room, { event: 'add', users: change.add })
          }
          if (change.remove) {
            // Told first, while the member still gets the group's messages.
            await c.groupNotice(room, { event: 'remove', users: [change.remove] })
            await c.removeMember(room, change.remove)
          }
          if (change.name) {
            await c.renameGroup(room, change.name)
            await c.groupNotice(room, { event: 'rename', users: [], name: change.name })
          }
          if (change.avatar) {
            await c.setGroupAvatar(room, change.avatar)
            await c.groupNotice(room, { event: 'avatar', users: [] })
          }
          const g = await c.groupInfo(room)
          useStore.getState().setGroup(g.peer, g.name, g.members, g.avatar, g.owner)
        } catch (e) {
          emit('chat-island-error', { scope: 'group', message: (e as Error).message })
          throw e
        }
      },
      createGroup: async (name, members, avatar, share) => {
        const c = chat.current
        const cfg = cfgRef.current
        if (!c || !cfg) return
        try {
          const room = await c.createGroup(name, members, avatar)
          // told to the group: each member is notified of the new group
          await c.groupNotice(room, { event: 'add', users: members }).catch(() => {})
          const st = useStore.getState()
          st.setGroup(room, name, [...members, cfg.username], avatar, true)
          // Opened to people outside at once: the link is shown before the chat.
          if (share) {
            const local = room.split('@')[0]
            const g = await shareGroup(cfg.host, cfg.token, name, local)
            st.setShared([...Object.keys(useStore.getState().shared), local])
            return g
          }
          st.openChat(room)
        } catch (e) {
          emit('chat-island-error', { scope: 'group', message: (e as Error).message })
        }
      },
      // A person outside the PBX: the gateway makes the room and the link; I own the room.
      inviteGuest: async (name) => {
        const c = chat.current
        const cfg = cfgRef.current
        if (!c || !cfg) throw new Error('not connected')
        const g = await inviteGuest(cfg.host, cfg.token, name)
        const st = useStore.getState()
        st.setGroup(g.room, g.title, [cfg.username], undefined, true)
        return g
      },
      // One of my groups opened to people outside: the members stay, the link lets others in.
      share: async (peer) => {
        const cfg = cfgRef.current
        if (!cfg) throw new Error('not connected')
        const st = useStore.getState()
        const room = peer.split('@')[0]
        const g = await shareGroup(cfg.host, cfg.token, st.conversations[peer]?.name ?? room, room)
        st.setShared([...Object.keys(useStore.getState().shared), room])
        return g
      },
      guest: async (room, op = 'get', guest = '') => {
        const cfg = cfgRef.current
        if (!cfg) throw new Error('not connected')
        const g = op === 'remove' ? await removeGuest(cfg.host, cfg.token, room, guest) : await { get: getGuest, link: newGuestLink, revoke: revokeGuest }[op](cfg.host, cfg.token, room)
        g.guests.forEach((x) => useStore.getState().setGuest(x.id, nickName(x.nick)))
        useStore.getState().setLocked(room.split('@')[0], linkClosed(g))
        // Private again: without anyone from outside left, the group loses its mark.
        if (op === 'revoke') listShared(cfg.host, cfg.token).then(useStore.getState().setShared).catch(() => {})
        return g
      },
      // Delete a conversation: my archive is purged on the server; a group is left, or destroyed when I own it.
      remove: async (peer) => {
        const c = chat.current
        const cfg = cfgRef.current
        if (!c || !cfg) return
        const conv = useStore.getState().conversations[peer]
        try {
          // The room may already be gone (destroyed by its owner): the archive is purged anyway.
          if (conv?.kind === 'group') await c.leaveGroup(peer, !!conv.owner).catch(() => {})
          await deleteHistory(cfg.host, cfg.token, peer)
          useStore.getState().removeConversation(peer)
        } catch (e) {
          emit('chat-island-error', { scope: 'delete', message: (e as Error).message })
        }
      },
      // WhatsApp style: one reaction per person; the same one again takes it back.
      react: async (peer, target, emoji) => {
        const c = chat.current
        const me = cfgRef.current?.username
        if (!c || !me) return
        const mine = useStore.getState().conversations[peer]?.reactions?.[target]?.[me] ?? []
        const next = mine.includes(emoji) ? [] : [emoji]
        try {
          await c.react(peer, target, next)
          useStore.getState().applyReactions([{ peer, target, user: me, emojis: next }])
        } catch (e) {
          emit('chat-island-error', { scope: 'reaction', message: (e as Error).message })
        }
      },
      // The chat windows go to the other app: remembered on the server, told to my other clients.
      move: async (host, open) => {
        const c = chat.current
        const cfg = cfgRef.current
        if (!c || !cfg) return
        try {
          await chatHost(cfg.host, cfg.token, host)
          await c.tellHost(host, open)
          useStore.getState().closeChat()
          emit('chat-island-host', { host })
        } catch (e) {
          emit('chat-island-error', { scope: 'move', message: (e as Error).message })
        }
      },
      // For everyone, mine only: gone at once here, from the server's archive, and from the other side.
      retract: async (peer, m) => {
        const c = chat.current
        const me = cfgRef.current?.username
        if (!c || !me) return
        try {
          await c.retract(peer, m)
          useStore.getState().applyRetractions([{ peer, ref: (m.room ? m.sid : m.oid)!, user: me }])
        } catch (e) {
          emit('chat-island-error', { scope: 'retract', message: (e as Error).message })
        }
      },
      // One page at a time per conversation: scrolling fires this on every pixel near the top.
      // Hand the call to the host, and keep it in the conversation with that person.
      call: (username, number) => {
        emit('chat-island-call', { username, number })
        const c = chat.current
        if (!c) return
        c.callNotice(username)
          .then((id) => useStore.getState().addMessage(username, { id, oid: id, from: useStore.getState().me, to: username, body: '', ts: Date.now(), mine: true, notice: { event: 'call', users: [username] } }))
          .catch(() => {})
      },
      search: async (q, peer) => {
        const cfg = cfgRef.current
        return cfg ? searchMessages(cfg.host, cfg.token, q, peer) : []
      },
      loadOlder: async (peer) => {
        const c = chat.current
        const conv = useStore.getState().ensure(peer)
        if (!c || conv.complete || loading.current.has(peer)) return
        loading.current.add(peer)
        try {
          const page = await c.history(peer, conv.oldest)
          useStore.getState().applyRetractions(page.retractions)
          useStore.getState().prependHistory(peer, page.messages, page.complete, page.first)
          useStore.getState().applyReactions(page.reactions)
          useStore.getState().applyMarkers(page.markers)
        } catch (e) {
          emit('chat-island-error', { scope: 'history', message: (e as Error).message })
        } finally {
          loading.current.delete(peer)
        }
      },
    }),
    [],
  )

  useEffect(() => {
    if (!cfg) return
    const s = useStore.getState()
    s.reset() // another account may have been here before (logout, then login as someone else)
    useStore.setState({ me: cfg.username, mucHost: `conference.${DOMAIN}`, maxHeads, newChatButton }) // eslint-disable-line react-hooks/exhaustive-deps
    // The heads and the open chat come back after a reload, per user; a hidden island neither reads nor writes them.
    const dockKey = `chat-island-dock:${cfg.host}:${cfg.username}`
    // Muted chats, per user in this browser.
    const muteKey = `chat-island-muted:${cfg.host}:${cfg.username}`
    try {
      useStore.setState({ muted: JSON.parse(localStorage.getItem(muteKey) ?? '{}') ?? {} })
    } catch {
      /* none remembered */
    }
    const unsaveMuted = useStore.subscribe((st, prev) => {
      if (st.muted === prev.muted) return
      try {
        localStorage.setItem(muteKey, JSON.stringify(st.muted))
      } catch {
        /* not remembered */
      }
    })
    let unsave = () => {}
    const restored = new Set<string>()
    if (!headlessRef.current) {
      try {
        const saved = JSON.parse(localStorage.getItem(dockKey) ?? 'null') as { order?: string[]; open?: string | null } | null
        if (saved?.order?.length) {
          saved.order.forEach((p) => {
            s.ensure(p)
            restored.add(p)
          })
          useStore.setState({ order: saved.order, open: saved.open && saved.order.includes(saved.open) ? saved.open : null })
        }
      } catch {
        /* nothing remembered */
      }
      unsave = useStore.subscribe((st, prev) => {
        if (st.order === prev.order && st.open === prev.open) return
        try {
          localStorage.setItem(dockKey, JSON.stringify({ order: st.order, open: st.open }))
        } catch {
          /* not remembered */
        }
      })
    }
    const c = new Chat(cfg, {
      status: (st, err) => {
        s.setStatus(st, err)
        emit('chat-island-status', { status: st, error: err })
        if (st === 'online' && serviceWorker && !headlessRef.current && !pushDone.current && typeof Notification !== 'undefined') {
          const p = Notification.permission
          if (p === 'granted' || (notificationsRef.current === 'auto' && p === 'default')) enable()
        }
        if (st === 'online') {
          chatHost(cfg.host, cfg.token)
            .then((host) => emit('chat-island-host', { host }))
            .catch(() => {})
          c.listGroups()
            .then((groups) => groups.forEach((g) => s.setGroup(g.peer, g.name, g.members, g.avatar, g.owner)))
            .catch(() => {})
            .then(() => c.recent())
            .then((page) => {
              if (!page) return
              useStore.getState().applyRetractions(page.retractions)
              useStore.getState().seed(page.messages, cfg.username)
              useStore.getState().applyReactions(page.reactions)
              useStore.getState().applyMarkers(page.markers)
              // A remembered head the server knows nothing about (chat deleted elsewhere, wiped server) goes.
              const st = useStore.getState()
              restored.forEach((p) => {
                const cv = st.conversations[p]
                if (!cv || cv.messages.length || (cv.kind === 'group' && cv.name)) return
                c.history(p, undefined, 1).then((h) => h.messages.length === 0 && useStore.getState().removeConversation(p)).catch(() => {})
              })
              restored.clear()
            })
            .catch(() => {})
            .then(async () => {
              // The newest page can be all one busy chat: the others come one by one, from the server's list.
              const st = useStore.getState()
              const isRoom = (p: string) => !!st.mucHost && p.endsWith('@' + st.mucHost)
              // Operators are known here by username, groups by address.
              const peers = (await fetchConversations(cfg.host, cfg.token).catch(() => [] as string[])).map((p) => (isRoom(p) ? p : p.split('@')[0]))
              const groups = Object.values(st.conversations).filter((cv) => cv.kind === 'group').map((cv) => cv.peer)
              const todo = [...new Set([...peers, ...groups])].filter((p) => {
                const cv = st.conversations[p]
                // A group I am no longer in keeps its archive: it is not listed again.
                return cv ? !cv.messages.length : !isRoom(p)
              })
              for (let i = 0; i < todo.length; i += 8) {
                await Promise.all(
                  todo.slice(i, i + 8).map((p) =>
                    c
                      .history(p, undefined, 20)
                      .then((page) => {
                        const st = useStore.getState()
                        st.applyRetractions(page.retractions)
                        st.seed(page.messages, cfg.username)
                        st.applyReactions(page.reactions)
                        st.applyMarkers(page.markers)
                      })
                      .catch(() => {}),
                  ),
                )
              }
            })
            .then(() => useStore.setState({ synced: true }))
        }
      },
      typing: (peer, composing) => s.setTyping(peer, composing),
      reaction: (r) => s.applyReactions([r]),
      retract: (r) => s.applyRetractions([r]),
      marker: (mk) => s.applyMarkers([mk]),
      presence: (peer, online) => s.setOnline(peer, online),
      // The owner destroyed the group: it leaves the list here and in the host.
      groupDestroyed: (room) => s.removeConversation(room),
      // Another client of mine moved the chat; the one it went to opens the conversation it was on.
      host: (host, open) => {
        emit('chat-island-host', { host })
        if (open && useStore.getState().moveTo && useStore.getState().moveTo?.host !== host) s.openChat(open)
      },
      // Anybody can send an invitation: the group shows only once the server says I am in it.
      groupInvite: (room) => {
        c.subscribed(room)
          .then(async (ok) => {
            if (!ok) return
            const g = await c.groupInfo(room)
            s.setGroup(g.peer, g.name, g.members, g.avatar, g.owner)
          })
          .catch(() => {})
      },
      message: (m) => {
        const peer = peerOf(m)
        if (m.room && (m.notice || !useStore.getState().conversations[m.room]?.name)) c.groupInfo(m.room).then((g) => s.setGroup(g.peer, g.name, g.members, g.avatar, g.owner)).catch(() => {})
        // A notice is quiet, unless it tells me I was added to a group.
        const loud = !m.notice || (!m.mine && m.notice.event === 'add' && m.notice.users.includes(useStore.getState().me))
        s.addMessage(peer, m, { live: loud })
        emit('chat-island-message', { ...m, peer })
        emit('chat-island-unread', { total: useStore.getState().totalUnread() })
        // In a group the read receipt of an open window covers it: one marker less per member.
        const shown = m.room && !headlessRef.current && document.visibilityState === 'visible' && useStore.getState().open === peer
        if (!m.mine && m.oid && !shown) c.marker(peer, 'received', m.oid).catch(() => {})
        if (!m.mine && loud && !headlessRef.current) notify(peer, m)
      },
    })
    // A message the person is not looking at: chime, tell the host (a toast), and when the
    // page is hidden show a browser notification ourselves (push only wakes closed tabs).
    const notify = (peer: string, m: Message) => {
      const st = useStore.getState()
      const visible = document.visibilityState === 'visible'
      if ((visible && st.open === peer) || st.muted[peer] || st.dnd || m.notice?.event === 'join') return
      const conv = st.conversations[peer]
      const name = conv?.kind === 'group' ? conv.name ?? peer : st.contacts[peer]?.name ?? st.inactive[peer] ?? peer
      const text = m.notice ? noticeText(m.notice, (u) => st.contacts[u]?.name ?? u, st.me, m.nick ?? m.from) : m.oob ? t('Common.Attachment') : emojify(m.body)
      const group = conv?.kind === 'group'
      // The nick is the sender's choice: a colleague's name only when that colleague is in the group.
      const member = !conv?.members || conv.members.includes(m.nick ?? '')
      const author = group && m.nick ? (isGuestNick(m.nick) ? `${nickName(m.nick)} (${t('Group.External')})` : (member ? st.contacts[m.nick]?.name : undefined) ?? nickName(m.nick)) : name
      const body = group && m.nick && !m.notice ? `${author}: ${text}` : text
      if (soundRef.current) chime()
      const avatar = group ? conv?.avatar : st.contacts[peer]?.avatar
      emit('chat-island-notify', { peer, name, body, kind: group ? 'group' : 'chat', author, text, attachment: !!m.oob, avatar, ts: m.ts })
      if (!visible && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          const n = new Notification(name, { body, tag: `chat-${peer}` })
          n.onclick = () => {
            window.focus()
            useStore.getState().openChat(peer)
            n.close()
          }
        } catch {
          /* some browsers only allow notifications from a worker */
        }
      }
    }
    chat.current = c
    // Web Push: registering needs the notification permission, and browsers only
    // grant it on a click, so the dock shows a bell until it is done.
    const enable = () => {
      if (!serviceWorker || pushDone.current) return
      pushDone.current = true
      registerWebPush(cfg, serviceWorker)
        .then((p) => {
          if (!p) {
            pushDone.current = false
            useStore.setState({ push: Notification.permission === 'denied' ? 'denied' : 'ask' })
            return
          }
          return c.enablePush(p.service, p.node).then(() => {
            pushNode.current = p
            useStore.setState({ push: 'enabled' })
            emit('chat-island-push', { enabled: true })
          })
        })
        .catch((e) => {
          pushDone.current = false
          emit('chat-island-error', { scope: 'push', message: (e as Error).message })
        })
    }
    const canPush = !!serviceWorker && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined'
    useStore.setState({ push: !canPush ? 'unavailable' : Notification.permission === 'denied' ? 'denied' : 'ask', enablePush: enable })
    // Closing the page: end the stream so the server sees us gone now, not after the resume window.
    const bye = () => c.stop()
    window.addEventListener('pagehide', bye)
    // Logout: this browser must not be woken for this account any more, here or at the push service.
    const dropPush = () => {
      const p = pushNode.current
      pushNode.current = null
      return Promise.allSettled([p && c.disablePush(p.service, p.node), serviceWorker && dropWebPush(cfg, serviceWorker, p?.node)])
    }
    c.start()
    // Who has the mobile app: refreshed now and then, it is not a live presence.
    const mobile = () => {
      fetchMobile(cfg.host, cfg.token).then(s.setMobile).catch(() => {})
      listShared(cfg.host, cfg.token).then(s.setShared).catch(() => {})
      fetchInactive(cfg.host, cfg.token).then(s.setInactive).catch(() => {})
      // Who has the chat in their profile: the host hides the chat button on the others.
      fetchChatUsers(cfg.host, cfg.token)
        .then((users) => (s.setChatUsers(users), emit('chat-island-chat-users', { users })))
        .catch(() => {})
    }
    mobile()
    fetch(`https://${cfg.host}/chat-gw/guest/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then((r) => (setCanInvite(r.status !== 404), useStore.setState({ guestsOn: r.status !== 404 })))
      .catch(() => {})
    const mobileTimer = window.setInterval(mobile, 2 * 60 * 1000)
    // A host without a live presence (WebTop): the CTI's presence again every 30s, so the dot and the Call button follow the phone.
    // The CTI sends its own with chat-island-contacts: from then on it is left to the host.
    let hostContacts = false
    const presenceTimer = window.setInterval(() => {
      if (!hostContacts) fetchPresence(cfg.host, cfg.token, cfg.username).then((list) => !hostContacts && s.setContacts(list)).catch(() => {})
    }, 30 * 1000)
    fetchContacts(cfg.host, cfg.token, cfg.username, (myName) => useStore.setState({ myName }))
      .then(s.setContacts)
      .catch((e) => emit('chat-island-error', { scope: 'contacts', message: (e as Error).message }))
    // Guests have no CTI name: the gateway knows theirs. Asked again when someone new is in the room.
    const asked = new Set<string>()
    const offGuests = useStore.subscribe((st) => {
      for (const c of Object.values(st.conversations)) {
        const unknown = c.kind === 'group' && isShared(st.shared, c.peer) ? (c.members ?? []).filter((u) => isGuest(u) && !st.guests[u]) : []
        // Once per group open to people outside, and again when a guest is unknown: their names, and whether the link is closed.
        const key = c.peer + '|' + unknown.join(',')
        if (!(c.kind === 'group' && isShared(st.shared, c.peer)) || asked.has(key)) continue
        asked.add(key)
        getGuest(cfg.host, cfg.token, c.peer).then((g) => (g.guests.forEach((x) => s.setGuest(x.id, nickName(x.nick))), s.setLocked(c.peer.split('@')[0], linkClosed(g)))).catch(() => {})
      }
    })
    // With a search: the window opens on it, at that message.
    const offOpen = listen<{ username: string; search?: { query: string; id?: string } }>('chat-island-open', ({ username, search }) => {
      if (!username) return
      // Chats moved to the other app open there while it is connected; with it closed, they come back here.
      const to = useStore.getState().moveTo
      if (headlessRef.current && to) return void (c.hasOtherClient() ? c.tellHost(to.host, username).catch(() => {}) : actions.move(to.host === 'cti' ? 'nethlink' : 'cti', username))
      if (search?.query) useStore.setState({ find: { peer: username, ...search } })
      s.openChat(username)
    })
    const offSearch = listen<{ query: string }>('chat-island-search', ({ query }) =>
      actions
        .search(query)
        .then((results) => emit('chat-island-search-results', { query, results }))
        .catch((e) => emit('chat-island-search-results', { query, results: [], error: (e as Error).message })),
    )
    const offClose = listen('chat-island-close', () => s.closeChat())
    // The host moves the chat itself (NethLink starting a new chat takes it back).
    const offMove = listen<{ host: 'cti' | 'nethlink'; open?: string }>('chat-island-move', ({ host, open }) => (host === 'cti' || host === 'nethlink') && actions.move(host, open))
    const offNew = listen('chat-island-new', () => s.setPicker(true))
    // The host reloads right after logging out, before any unmount: it waits for the answer.
    const offLogout = listen('chat-island-logout', () => dropPush().then(() => (c.stop(), emit('chat-island-logged-out', {}))))
    const offDelete = listen<{ username: string }>('chat-island-delete', ({ username }) => username && actions.remove(username))
    const offSend = listen<{ username: string; text: string }>('chat-island-send', ({ username, text }) => username && text && actions.send(username, text).catch(() => {}))
    const offMute = listen<{ peer: string; muted: boolean }>('chat-island-mute', ({ peer, muted }) => peer && useStore.getState().setMuted(peer, !!muted))
    const offGroup = listen<{ name: string; members: string[] }>('chat-island-group-create', ({ name, members }) => name && members?.length && actions.createGroup(name, members))
    // The host invites people outside (an email thread): a room with these members, opened to guests; the link goes back to the host.
    const offGuest = listen<{ id?: string; name: string; members?: string[] }>('chat-island-guest-invite', ({ id, name, members }) => {
      if (!name) return
      const run = members?.length ? actions.createGroup(name, members, undefined, true) : actions.inviteGuest(name)
      Promise.resolve(run)
        .then((g) => {
          if (!g) throw new Error('no link')
          emit('chat-island-guest-link', { id, room: g.room, link: g.link, expires: g.expires })
          useStore.getState().openChat(g.room)
        })
        .catch((e) => emit('chat-island-guest-link', { id, error: (e as Error).message }))
    })
    const offContacts = listen<ContactsEvent>('chat-island-contacts', ({ contacts }) => contacts && ((hostContacts = true), s.setContacts(contacts)))
    const offList = listen('chat-island-conversations-request', () => emit('chat-island-conversations', { conversations: summarize(), ready: useStore.getState().synced }))
    return () => {
      window.removeEventListener('pagehide', bye)
      window.clearInterval(mobileTimer)
      window.clearInterval(presenceTimer)
      unsave()
      offList()
      offSearch()
      offNew()
      offDelete()
      offSend()
      offGroup()
      offGuest()
      offMute()
      unsaveMuted()
      offOpen()
      offGuests()
      offClose()
      offMove()
      offContacts()
      offLogout()
      // Unmounting is a logout or an account change, never a page close (that is pagehide): stop waking this browser for this account.
      if (pushNode.current) c.disablePush(pushNode.current.service, pushNode.current.node).catch(() => {})
      pushNode.current = null
      c.stop()
      chat.current = null
      pushDone.current = false // the next connection registers again
    }
  }, [cfg, serviceWorker, epoch])

  // Once online and with the operator list in hand, greet everyone: that is how presence works here.
  const contactKeys = useStore((st) => Object.keys(st.contacts).join(','))
  useEffect(() => {
    if (status === 'online' && contactKeys) chat.current?.announce(contactKeys.split(','))
  }, [status, contactKeys])

  // The conversation list for the host: pushed whenever it changes.
  const listKey = useStore((st) =>
    Object.values(st.conversations)
      .map((c) => `${c.peer}:${c.kind}:${c.owner ? 1 : 0}:${c.name ?? ''}:${(c.members ?? []).length}:${(c.members ?? []).filter(isGuest).map((u) => st.guests[u] ?? '').join(',')}:${c.unread}:${c.messages[c.messages.length - 1]?.id ?? ''}`)
      .join('|') + '#' + Object.keys(st.contacts).length + '#' + Object.values(st.online).filter(Boolean).length + '#' + Object.values(st.conversations).map((c) => st.contacts[c.peer]?.presence ?? '').join(',') + '#' + Object.keys(st.inactive).length + '#' + Object.keys(st.chatUsers ?? {}).length + '#' + Object.keys(st.muted).join(',') + '#' + Object.keys(st.shared).join(',') + '#' + Object.keys(st.locked).filter((r) => st.locked[r]).join(',') + (st.synced ? '#synced' : ''),
  )
  useEffect(() => emit('chat-island-conversations', { conversations: summarize(), ready: useStore.getState().synced }), [listKey])

  // Unread badge for the host, whenever it changes.
  const unread = useStore((st) => Object.values(st.conversations).reduce((n, c) => n + c.unread, 0))
  useEffect(() => emit('chat-island-unread', { total: unread }), [unread])

  // Back on the tab with a chat open: that counts as reading it.
  useEffect(() => {
    const on = () => {
      const open = useStore.getState().open
      if (document.visibilityState === 'visible' && open) actions.seen(open)
    }
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [actions])


  // New chat -> chat is a view change, like phone-island: one panel resizing from the picker's height, not two side by side.
  const pickerRef = useRef<HTMLDivElement>(null)
  const prevOpen = useRef(open)
  const morph = useRef<number | null>(null)
  const swap = !picker && !!open && open !== prevOpen.current && !!pickerRef.current
  if (swap) morph.current = pickerRef.current!.offsetHeight
  useEffect(() => {
    prevOpen.current = open
    if (!open) morph.current = null
  }, [open])
  // The "+" swaps the chat for the picker: the chat goes at once, or the picker would sit beside it while it closes.
  const [shownPeer, closing, closed] = useExit(open, picker)
  const [shownPicker, pickerClosing, pickerClosed] = useExit(picker, swap)

  // The island places itself (no host drag): panels open beside the dock on the side with room, up or down.
  const free = draggable && !onDragStart
  const { expanded, place } = useStore(useShallow((st) => ({ expanded: st.expanded, place: st.place })))
  // A host that moves the island (an app window) says which corner it is in: panels open away from it.
  useLayoutEffect(() => {
    if (free) return
    const x = position.endsWith('left') ? 'right' : 'left'
    const y = position.startsWith('top') ? 'down' : 'up'
    const p = useStore.getState().place
    if (p.x !== x || p.y !== y) useStore.setState({ place: { x, y } })
  }, [free, position])
  useLayoutEffect(() => {
    if (!free) return
    const fit = () => {
      const r = rootRef.current?.getBoundingClientRect()
      if (!r) return
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      const big = expanded && !!shownPeer
      const w = ((big ? 44 : 25) + (shownPeer && shownPicker ? 25.75 : 0) + 0.75) * rem
      const h = (big ? 45 : 30) * rem
      const x = r.left >= w || r.left >= window.innerWidth - r.right ? 'left' : 'right'
      const y = r.bottom >= h || r.bottom >= window.innerHeight - r.top ? 'up' : 'down'
      const p = useStore.getState().place
      if (p.x !== x || p.y !== y) useStore.setState({ place: { x, y } })
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [free, shownPeer, shownPicker, expanded, drag.anchor])
  // A panel beside the dock, offset past the ones nearer to it; it grows out of, and shrinks into, the corner by the dock.
  const closedFrom = `inset(${place.y === 'up' ? '100%' : '0'} ${place.x === 'left' ? '0' : '100%'} ${place.y === 'up' ? '0' : '100%'} ${place.x === 'left' ? '100%' : '0'} round 1.5rem)`
  const beside = (offset: number): React.CSSProperties | undefined =>
    free
      ? ({
          position: 'absolute',
          [place.y === 'up' ? 'bottom' : 'top']: 0,
          [place.x === 'left' ? 'right' : 'left']: `calc(100% + ${offset}rem)`,
          '--ci-closed': closedFrom,
        } as React.CSSProperties)
      : ({ '--ci-closed': closedFrom } as React.CSSProperties)
  const morphFrom = (h: number) =>
    place.y === 'up' ? `inset(calc(100% - ${h}px) -3rem -4.5rem -3rem round 1.5rem)` : `inset(-1rem -3rem calc(100% - ${h}px) -3rem round 1.5rem)`
  if (!cfg || headless) return null
  const anchored = draggable && !onDragStart && drag.anchor ? { right: drag.anchor.right, bottom: drag.anchor.bottom } : undefined
  const side = anchored ? '' : `${position.endsWith('left') ? 'ci-left-4' : 'ci-right-4'} ${position.startsWith('top') ? 'ci-top-8' : 'ci-bottom-8'}`
  // In a row beside the dock (host drag): mirrored when the dock is on the left, top-aligned when it is at the top.
  const flow = free ? 'ci-items-end' : `${place.y === 'down' ? 'ci-items-start' : 'ci-items-end'} ${place.x === 'right' ? 'ci-flex-row-reverse' : ''}`
  // Pinned: the heads sit in the host's rail, the open conversation (or the picker) fills its panel.
  if (rail) {
    const root = (cls: string, children: ReactNode) => <div className={`chat-island-root ${dark ? 'ci-dark' : ''} ci-font-sans ${cls}`} data-status={status} data-accent={accent} data-density={density}><Boundary key={lang}>{children}</Boundary></div>
    return (
      <>
        {createPortal(root('', <Dock rail />), rail)}
        {panel && (picker || open) && createPortal(root('ci-h-full', picker ? <NewChat docked onOpen={(peer) => useStore.getState().openChat(peer)} onCreateGroup={actions.createGroup} onInvite={canInvite ? actions.inviteGuest : undefined} /> : <ChatWindow docked peer={open!} actions={actions} />), panel)}
      </>
    )
  }
  return (
    <div
      ref={rootRef}
      style={anchored}
      onClickCapture={drag.onClickCapture}
      className={`chat-island-root ${dark ? 'ci-dark' : ''} ci-fixed ${side} ci-z-[9999] ci-flex ${flow} ci-gap-3 ci-font-sans ci-select-none`}
      data-status={status}
      data-accent={accent}
      data-density={density}
    >
      <Boundary key={lang}>
        {shownPeer && (
          <div className={closing ? 'ci-anim-close' : morph.current ? 'ci-anim-morph' : 'ci-anim-open'} style={{ ...beside(shownPicker ? 26.5 : 0.75), ...(morph.current ? ({ '--ci-morph': morphFrom(morph.current) } as React.CSSProperties) : {}) }} onAnimationEnd={closed}>
            <ChatWindow peer={shownPeer} actions={actions} onDragStart={onDragStart ?? (draggable ? drag.start : undefined)} />
          </div>
        )}
        {shownPicker && (
          <div ref={pickerRef} className={pickerClosing ? 'ci-anim-close' : 'ci-anim-open'} style={beside(0.75)} onAnimationEnd={pickerClosed}>
            <NewChat onOpen={(peer) => useStore.getState().openChat(peer)} onCreateGroup={actions.createGroup} onInvite={canInvite ? actions.inviteGuest : undefined} onDragStart={onDragStart ?? (draggable ? drag.start : undefined)} />
          </div>
        )}
        <Dock onDragStart={onDragStart ?? (draggable ? drag.start : undefined)} pushButton={notifications !== 'auto'} />
      </Boundary>
    </div>
  )
}
