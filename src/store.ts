import { create } from 'zustand'
import { isExternal, type Contact, type Conversation, type Message, type Reaction, type Retraction, type Status } from './types'
import type { Marker } from './xmpp'
import type { Lang } from './i18n'

interface State {
  me: string
  myName: string
  mucHost: string
  status: Status
  error?: string
  contacts: Record<string, Contact>
  online: Record<string, boolean>   // operators connected to the chat, from XMPP presence
  mobile: Record<string, boolean>   // operators reachable through the mobile app
  inactive: Record<string, string>  // operators gone from the CTI: username -> last name
  chatUsers: Record<string, boolean> | null // operators whose profile has the chat; null: not known, everyone
  guests: Record<string, string>    // people outside the PBX in a room: guest id -> their name in the room (unique there)
  shared: Record<string, boolean>   // groups opened to people outside, by room name
  locked: Record<string, boolean>   // of those, the ones whose link no longer lets anyone in
  guestsOn: boolean                 // the server takes people outside
  conversations: Record<string, Conversation>
  gone: Record<string, string> // retracted messages, peer|ref -> author: a copy loaded later stays out
  order: string[]          // peers with a head in the dock, bottom first; a head keeps its place
  open: string | null      // the conversation whose window is open
  picker: boolean          // the "new chat" panel
  synced: boolean          // groups and recent messages loaded once since start
  push: 'unavailable' | 'ask' | 'enabled' | 'denied'
  enablePush: () => void
  maxHeads: number
  newChatButton: boolean
  expanded: boolean // the bigger chat window, remembered
  place: { x: 'left' | 'right'; y: 'up' | 'down' } // where panels open beside the dock
  pinnable: boolean // the host has a side panel for the chat
  nativeTooltips: boolean // the browser's tooltips on the heads, not drawn ones
  moveTo?: { host: 'cti' | 'nethlink'; label: string } // the other app the chat windows can move to
  rail: HTMLElement | null // the host's side rail: while set the heads live there, nothing floats
  panel: HTMLElement | null // the host's side panel for the open conversation
  muted: Record<string, boolean> // peers whose messages come without sound or notification
  dnd: boolean // my CTI presence is DND: no sound or notification for any chat
  find: { peer: string; query: string; id?: string } | null // a search the host asked to show in a window
  lang: Lang

  setStatus(s: Status, err?: string): void
  reset(): void // a new account in the same page: forget everything of the previous one
  setContacts(list: Contact[]): void
  setOnline(peer: string, online: boolean): void
  setMobile(users: string[]): void
  setInactive(users: Record<string, string>): void
  setChatUsers(users: string[]): void
  setGuest(id: string, name: string): void
  setShared(rooms: string[]): void
  setLocked(room: string, locked: boolean): void
  ensure(peer: string): Conversation
  setGroup(peer: string, name: string, members: string[], avatar?: string, owner?: boolean): void
  removeConversation(peer: string): void
  seed(msgs: Message[], me: string): void
  addMessage(peer: string, m: Message, opts?: { live?: boolean }): void
  prependHistory(peer: string, msgs: Message[], complete: boolean, oldest?: string): void
  setTyping(peer: string, typing: boolean): void
  applyReactions(list: Reaction[]): void
  applyMarkers(list: Marker[]): void
  applyRetractions(list: Retraction[]): void
  openChat(peer: string): void
  closeChat(peer?: string): void
  removeHead(peer: string): void
  markRead(peer: string): void
  setPicker(v: boolean): void
  setExpanded(v: boolean): void
  setMuted(peer: string, muted: boolean): void
  totalUnread(): number
}

export const peerOf = (m: Message) => m.room ?? (m.mine ? m.to : m.from)

const empty = (peer: string, mucHost: string): Conversation => ({
  peer,
  kind: mucHost && peer.endsWith('@' + mucHost) ? 'group' : 'chat',
  messages: [],
  unread: 0,
  typing: false,
  loaded: false,
  complete: false,
})

/** Group ticks as in WhatsApp: delivered or read only once every other member got there. */
const groupTicks = (c: Conversation, me: string): Pick<Conversation, 'delivered' | 'read'> => {
  const others = (c.members ?? []).filter((u) => u !== me)
  if (!others.length) return { delivered: 0, read: 0 }
  const of = (u: string) => c.marks?.[u] ?? { delivered: 0, read: 0 }
  return { delivered: Math.min(...others.map((u) => of(u).delivered)), read: Math.min(...others.map((u) => of(u).read)) }
}

/** Heads keep their place: a new one goes at the bottom, past the limit the topmost not-open one leaves. */
// Beyond max a head waits behind the +N bubble; one coming back takes the bottom, never pushing the open chat out.
const withHead = (order: string[], peer: string, max: number, open: string | null): string[] => {
  const i = order.indexOf(peer)
  if (i >= 0 && i < max) return order
  const next = [peer, ...order.filter((p) => p !== peer)].slice(0, 100)
  if (!open || next.indexOf(open) < max) return next
  const rest = next.filter((p) => p !== open)
  return [...rest.slice(0, max - 1), open, ...rest.slice(max - 1)]
}

/** Taken back by its author: a group message by its room id, a one-to-one by its oid. */
const isGone = (gone: Record<string, string>, peer: string, m: Message, me: string) => {
  const ref = m.room ? m.sid : m.oid
  return !!ref && gone[`${peer}|${ref}`] === (m.room ? m.nick : m.mine ? me : m.from)
}

/** One message, whether it carries the archive id or the sender's own (oid). */
const same = (a: Message, b: Message) => a.id === b.id || (!!a.oid && a.oid === b.oid)

export const useStore = create<State>((set, get) => ({
  me: '',
  myName: '',
  mucHost: '',
  status: 'connecting',
  contacts: {},
  online: {},
  mobile: {},
  inactive: {},
  chatUsers: null,
  guests: {},
  shared: {},
  locked: {},
  guestsOn: false,
  conversations: {},
  gone: {},
  order: [],
  open: null,
  picker: false,
  synced: false,
  push: 'unavailable',
  enablePush: () => {},
  maxHeads: 5,
  newChatButton: true,
  pinnable: false,
  muted: {},
  dnd: false,
  find: null,
  lang: 'en',
  nativeTooltips: false,
  rail: null,
  panel: null,
  place: { x: 'left', y: 'up' },
  expanded: (() => {
    try {
      return localStorage.getItem('chat-island-expanded') === '1'
    } catch {
      return false
    }
  })(),

  setStatus: (status, error) => set({ status, error }),
  reset: () => set({ status: 'connecting', error: undefined, contacts: {}, online: {}, mobile: {}, inactive: {}, chatUsers: null, guests: {}, shared: {}, locked: {}, conversations: {}, gone: {}, order: [], open: null, picker: false, synced: false, muted: {}, dnd: false, find: null }),
  // The host may send partial entries: a name is always there, the username at worst.
  // An entry without the avatar key keeps the one already known: hosts may leave avatars out of presence updates.
  // My own entry, when the host sends it, only carries my presence.
  setContacts: (list) =>
    set((s) => ({
      dnd: list.some((c) => c?.username === s.me) ? list.some((c) => c?.username === s.me && c.presence === 'dnd') : s.dnd,
      contacts: Object.fromEntries(
        list.filter((c) => c?.username && c.username !== s.me).map((c) => [c.username, { ...c, name: c.name || c.username, ...('avatar' in c ? {} : { avatar: s.contacts[c.username]?.avatar }), ...(c.devices ? {} : { devices: s.contacts[c.username]?.devices }) }]),
      ),
    })),
  setMobile: (users) => set({ mobile: Object.fromEntries(users.map((u) => [u, true])) }),
  setInactive: (inactive) => set({ inactive }),
  setChatUsers: (users) => set({ chatUsers: Object.fromEntries(users.map((u) => [u, true])) }),
  setGuest: (id, name) => set((s) => ({ guests: { ...s.guests, [id]: name } })),
  setShared: (rooms) => set({ shared: Object.fromEntries(rooms.map((r) => [r, true])) }),
  setLocked: (room, locked) => set((s) => (!!s.locked[room] === locked ? s : { locked: { ...s.locked, [room]: locked } })),
  setOnline: (peer, online) => set((s) => (s.online[peer] === online ? {} : { online: { ...s.online, [peer]: online } })),

  ensure: (peer) => {
    const c = get().conversations[peer]
    if (c) return c
    const fresh = empty(peer, get().mucHost)
    set((s) => ({ conversations: { ...s.conversations, [peer]: fresh } }))
    return fresh
  },

  setGroup: (peer, name, members, avatar, owner) =>
    set((s) => {
      const c = s.conversations[peer] ?? empty(peer, s.mucHost)
      const g = { ...c, kind: 'group' as const, name, members, avatar: avatar ?? c.avatar, owner: owner ?? c.owner }
      return { conversations: { ...s.conversations, [peer]: { ...g, ...groupTicks(g, s.me) } } }
    }),

  // Last message per conversation from the archive; after a reconnect it also merges
  // what arrived into conversations already loaded.
  seed: (msgs, me) =>
    set((s) => {
      const conversations = { ...s.conversations }
      for (const m of msgs) {
        const peer = peerOf(m)
        if (!peer || peer === me) continue
        const c = conversations[peer] ?? empty(peer, s.mucHost)
        if (c.messages.some((x) => same(x, m)) || isGone(s.gone, peer, m, me)) continue
        if (c.loaded) {
          conversations[peer] = { ...c, messages: [...c.messages, m].sort((a, b) => a.ts - b.ts) }
          continue
        }
        const last = c.messages[c.messages.length - 1]
        conversations[peer] = { ...c, messages: !last || last.ts <= m.ts ? [m] : c.messages }
      }
      return { conversations }
    }),

  addMessage: (peer, m, opts) =>
    set((s) => {
      if (isGone(s.gone, peer, m, s.me)) return {}
      const c = s.conversations[peer] ?? empty(peer, s.mucHost)
      // Replace the pending copy of my own message with the archived one, dedupe by id.
      const messages = c.messages.filter((x) => !same(x, m) && !(x.pending && m.mine && x.body === m.body && x.oob === m.oob))
      // Nearly always the newest: insert in place instead of sorting the whole history.
      let at = messages.length
      while (at > 0 && messages[at - 1].ts > m.ts) at--
      messages.splice(at, 0, m)
      const isOpen = s.open === peer
      const unread = opts?.live && !m.mine && !isOpen ? c.unread + 1 : c.unread
      const order = withHead(s.order, peer, s.maxHeads, s.open)
      return { conversations: { ...s.conversations, [peer]: { ...c, messages, unread, typing: m.mine ? c.typing : false } }, order }
    }),

  prependHistory: (peer, msgs, complete, oldest) =>
    set((s) => {
      const c = s.conversations[peer] ?? empty(peer, s.mucHost)
      // The archive copy of a message sent while the history loads has another id, the same oid.
      const messages = [...msgs.filter((m) => !c.messages.some((x) => same(x, m)) && !isGone(s.gone, peer, m, s.me)), ...c.messages].sort((a, b) => a.ts - b.ts)
      return { conversations: { ...s.conversations, [peer]: { ...c, messages, loaded: true, complete, oldest: oldest ?? c.oldest } } }
    }),

  // A marker covers its message and every earlier one; mine come from my other clients and clear the unread.
  applyMarkers: (list) =>
    set((s) => {
      if (!list.length) return {}
      const conversations = { ...s.conversations }
      for (const mk of list) {
        const c = conversations[mk.peer]
        if (!c) continue
        const ts = c.messages.find((m) => m.mine !== mk.mine && (m.oid === mk.id || m.id === mk.id))?.ts ?? mk.ts
        if (mk.mine) {
          if (mk.kind === 'displayed') conversations[mk.peer] = { ...c, myRead: Math.max(c.myRead ?? 0, ts), unread: 0 }
          continue
        }
        if (c.kind === 'group') {
          if (!mk.user) continue
          const was = c.marks?.[mk.user] ?? { delivered: 0, read: 0 }
          const read = mk.kind === 'displayed' ? Math.max(was.read, ts) : was.read
          const g = { ...c, marks: { ...c.marks, [mk.user]: { delivered: Math.max(was.delivered, ts, read), read } } }
          conversations[mk.peer] = { ...g, ...groupTicks(g, s.me) }
          continue
        }
        const delivered = Math.max(c.delivered ?? 0, ts)
        conversations[mk.peer] = mk.kind === 'displayed' ? { ...c, delivered, read: Math.max(c.read ?? 0, ts) } : { ...c, delivered }
      }
      return { conversations }
    }),

  // Out of the conversation for good; an unread one no longer counts.
  applyRetractions: (list) =>
    set((s) => {
      if (!list.length) return {}
      const gone = { ...s.gone }
      for (const r of list) gone[`${r.peer}|${r.ref}`] = r.user
      const conversations = { ...s.conversations }
      for (const peer of new Set(list.map((r) => r.peer))) {
        const c = conversations[peer]
        if (!c) continue
        const messages = c.messages.filter((m) => !isGone(gone, peer, m, s.me))
        if (messages.length === c.messages.length) continue
        const removed = c.messages.filter((m) => !m.mine && !messages.includes(m)).length
        conversations[peer] = { ...c, messages, unread: Math.max(0, c.unread - removed) }
      }
      return { gone, conversations }
    }),

  // In order: each one replaces that person's earlier set for the same message.
  applyReactions: (list) =>
    set((s) => {
      if (!list.length) return {}
      const conversations = { ...s.conversations }
      for (const r of list) {
        const c = conversations[r.peer] ?? empty(r.peer, s.mucHost)
        const all = { ...(c.reactions ?? {}) }
        const forMsg = { ...(all[r.target] ?? {}) }
        if (r.emojis.length) forMsg[r.user] = r.emojis
        else delete forMsg[r.user]
        all[r.target] = forMsg
        conversations[r.peer] = { ...c, reactions: all }
      }
      return { conversations }
    }),

  setTyping: (peer, typing) =>
    set((s) => (s.conversations[peer] ? { conversations: { ...s.conversations, [peer]: { ...s.conversations[peer], typing } } } : {})),

  openChat: (peer) =>
    set((s) => {
      const conversations = s.conversations[peer] ? s.conversations : { ...s.conversations, [peer]: empty(peer, s.mucHost) }
      const order = withHead(s.order, peer, s.maxHeads, s.open)
      return { conversations, order, open: peer, picker: false }
    }),

  closeChat: () => set({ open: null }),
  removeConversation: (peer) =>
    set((s) => {
      const conversations = { ...s.conversations }
      delete conversations[peer]
      return { conversations, order: s.order.filter((p) => p !== peer), open: s.open === peer ? null : s.open }
    }),
  removeHead: (peer) => set((s) => ({ order: s.order.filter((p) => p !== peer), open: s.open === peer ? null : s.open })),
  markRead: (peer) =>
    set((s) => (s.conversations[peer] && s.conversations[peer].unread ? { conversations: { ...s.conversations, [peer]: { ...s.conversations[peer], unread: 0 } } } : {})),
  setPicker: (picker) => set({ picker }),
  setMuted: (peer, muted) =>
    set((s) => {
      const next = { ...s.muted }
      if (muted) next[peer] = true
      else delete next[peer]
      return { muted: next }
    }),
  setExpanded: (expanded) => {
    try {
      localStorage.setItem('chat-island-expanded', expanded ? '1' : '0')
    } catch {
      /* not remembered */
    }
    set({ expanded })
  },
  totalUnread: () => Object.values(get().conversations).reduce((n, c) => n + c.unread, 0),
}))

/** A room with people outside: made for them, or a group its owner opened to them. */
export const isShared = (shared: Record<string, boolean>, peer: string) => isExternal(peer) || !!shared[peer.split('@')[0]]

/** An operator in the CTI whose profile has no chat: not offered, and their chat is read-only. */
export const noChat = (st: Pick<State, 'chatUsers' | 'inactive'>, username: string) => !!st.chatUsers && !st.chatUsers[username] && !st.inactive[username]
