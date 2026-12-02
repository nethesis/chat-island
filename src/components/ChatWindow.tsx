import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isShared, noChat, useStore } from '../store'
import { emit } from '../events'
import { Avatar, GroupAvatar, PresenceDot } from './Avatar'
import { Button, Icon } from './Button'
import { MessageList } from './MessageList'
import { Composer } from './Composer'
import { GroupSettings } from './GroupSettings'
import { isGuest, type Message, type Reply } from '../types'
import type { GuestInfo, SearchHit } from '../api'
import { t } from '../i18n'

export interface WindowActions {
  send: (peer: string, text: string, reply?: Reply, files?: File[]) => Promise<void>
  createGroup: (name: string, members: string[], avatar?: string, share?: boolean) => Promise<GuestInfo | void>
  move: (host: 'cti' | 'nethlink', open?: string) => Promise<void>
  editGroup: (room: string, change: { add?: string[]; remove?: string; name?: string; avatar?: string }) => Promise<void>
  typing: (peer: string, composing: boolean) => void
  upload: (peer: string, file: File) => void
  loadOlder: (peer: string) => Promise<void>
  search: (q: string, peer?: string) => Promise<SearchHit[]>
  call: (username: string, number: string) => void
  remove: (peer: string) => Promise<void>
  react: (peer: string, target: string, emoji: string) => Promise<void>
  retract: (peer: string, m: Message) => Promise<void>
  seen: (peer: string) => void
  inviteGuest: (name: string) => Promise<GuestInfo>
  guest: (room: string, op?: 'get' | 'link' | 'revoke' | 'remove', guest?: string) => Promise<GuestInfo>
  share: (room: string) => Promise<GuestInfo>
}

/** Someone outside the PBX, or (chat) a room with them. */
export function ExternalBadge({ chat, locked }: { chat?: boolean; locked?: boolean }) {
  // Indigo, as the CTI's badges; a lock when its link no longer lets anyone in.
  return <span className="ci-shrink-0 ci-inline-flex ci-items-center ci-gap-1 ci-whitespace-nowrap ci-rounded-full ci-px-2.5 ci-py-0.5 ci-text-xs ci-leading-4 ci-font-medium ci-bg-indigo-100 ci-text-indigo-800 dark:ci-bg-indigo-700 dark:ci-text-indigo-100">{locked && Icon.lockXs}{t(chat ? 'Group.External chat' : 'Group.External')}</span>
}

const EXPANDED = { width: 'min(44rem, var(--ci-max-w, calc(100vw - 6rem)))', height: 'min(45rem, var(--ci-max-h, calc(100vh - 3rem)))' }

/** CTI main presence values under which a call can be placed to this person. */
/** @username, then the devices the person can be reached on, as in the CTI's device menu. */
function Who({ username, devices = [], mobile }: { username: string; devices?: string[]; mobile?: boolean }) {
  const icons = [
    devices.includes('nethlink') && [t('Chat.NethLink'), Icon.desktop],
    devices.includes('webrtc') && [t('Chat.Web phone'), Icon.headset],
    (mobile || devices.includes('mobile')) && [t('Chat.Mobile'), Icon.mobile],
  ].filter(Boolean) as [string, JSX.Element][]
  return (
    <span className="ci-flex ci-items-center ci-gap-1.5">
      <span className="ci-truncate">@{username}</span>
      {icons.map(([label, icon]) => (
        <span key={label} title={label} aria-label={label} className="ci-flex ci-shrink-0">{icon}</span>
      ))}
    </span>
  )
}

const callable = (presence?: string) => !!presence && !['offline', 'dnd', 'busy', 'ringing', 'onhold'].includes(presence)

/** The floating conversation: phone-island surface, radius and buttons. */
export function ChatWindow({ peer, actions, onDragStart, docked }: { peer: string; actions: WindowActions; onDragStart?: (e: React.PointerEvent) => void; docked?: boolean }) {
  // Only what this window shows: a message elsewhere, or an operator's presence, must not re-render it.
  const { c, contacts, guests, shared, guestsOn, online, mobile, inactive, chatUsers, status, closeChat, openChat, markRead, order, me, expanded, place, pinnable, muted, setMuted, moveTo } = useStore(
    useShallow((s) => ({ c: s.conversations[peer], contacts: s.contacts, guests: s.guests, shared: s.shared, guestsOn: s.guestsOn, online: s.online, mobile: s.mobile, inactive: s.inactive, chatUsers: s.chatUsers, status: s.status, closeChat: s.closeChat, openChat: s.openChat, markRead: s.markRead, order: s.order, me: s.me, expanded: s.expanded, place: s.place, pinnable: s.pinnable, muted: !!s.muted[peer], setMuted: s.setMuted, moveTo: s.moveTo })),
  )
  // The head this window belongs to: index 0 is the bottom head (its centre 2.25rem above the window bottom), each one 3.75rem higher.
  const slot = Math.max(0, order.indexOf(peer))
  const contact = contacts[peer]
  const [showMembers, setShowMembers] = useState(false)
  const membersRef = useRef<HTMLDivElement>(null)
  const membersToggle = useRef<HTMLDivElement>(null)
  // The members list is a dropdown: a press anywhere else closes it (the island may live in a shadow root).
  useEffect(() => {
    if (!showMembers) return
    const close = (e: PointerEvent) => {
      const path = e.composedPath()
      if (!path.includes(membersRef.current!) && !path.includes(membersToggle.current!)) setShowMembers(false)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [showMembers])
  const [menu, setMenu] = useState(false)
  const [settings, setSettings] = useState(false)
  // A room with people outside whose link no longer lets anyone in: a lock on its badge.
  const locked = useStore((s) => !!s.locked[peer.split('@')[0]])
  // The message being answered, and a tick that puts the cursor in the composer.
  const [reply, setReply] = useState<Reply | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  // Search in this conversation: hits newest first, `at` the one shown.
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [at, setAt] = useState(0)
  const [nav, setNav] = useState(0) // bumped on every search, Enter or arrow: the view goes to the hit again
  // Older (+1) or newer (-1), round the ends: with one hit it is a jump back to it.
  const go = (step: number) => {
    if (!hits.length) return
    setAt((i) => (i + step + hits.length) % hits.length)
    setNav((n) => n + 1)
  }
  const [busy, setBusy] = useState(false)
  const target = useRef<string | undefined>(undefined) // the hit to start from, when the host opened us on one
  const nameOf = (u: string) => (u === me ? t('Common.You') : contacts[u]?.name ?? guests[u] ?? u)
  const members = [...(c?.members ?? [])].sort((a, b) => Number(isGuest(a)) - Number(isGuest(b)) || Number(a === me) - Number(b === me)) // colleagues, me last, then people outside

  const sharedHere = c?.kind === 'group' && isShared(shared, peer)
  useEffect(() => {
    if (sharedHere && status === 'online') actions.guest(peer).catch(() => {})
  }, [peer, sharedHere, status]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Again once online: a chat restored by a reload mounts before the connection.
    if (c && !c.loaded && status === 'online') actions.loadOlder(peer)
  }, [peer, c?.loaded, status]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    markRead(peer)
    actions.seen(peer)
  }, [peer, c?.messages.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setShowMembers(false)
    setMenu(false)
    setSettings(false)
    setReply(null)
    // The host's list opened this chat on a search: show it, at that message.
    const find = useStore.getState().find
    if (find?.peer === peer) {
      useStore.setState({ find: null })
      target.current = find.id
      setQuery(find.query)
      setSearching(true)
    } else {
      setSearching(false)
      setQuery('')
    }
  }, [peer]) // eslint-disable-line react-hooks/exhaustive-deps

  // Ask the server once typing pauses; nothing under two characters.
  useEffect(() => {
    const q = query.trim()
    if (!searching || q.length < 2) return setHits([])
    setBusy(true)
    let stale = false
    const timer = window.setTimeout(() => {
      actions
        .search(q, peer)
        .then((h) => {
          if (stale) return
          const i = target.current ? h.findIndex((x) => x.id === target.current) : -1
          target.current = undefined
          setHits(h)
          setAt(Math.max(0, i))
          setNav((n) => n + 1)
        })
        // No server search (an older gateway): what is loaded here, newest first.
        .catch(() => {
          if (stale) return
          const lq = q.toLowerCase()
          const local = (useStore.getState().conversations[peer]?.messages ?? []).filter((m) => !m.notice && m.body.toLowerCase().includes(lq))
          setHits(local.reverse().map((m) => ({ peer, id: m.id, oid: m.oid, ts: m.ts, body: m.body, nick: m.nick })))
          setAt(0)
          setNav((n) => n + 1)
        })
        .finally(() => !stale && setBusy(false))
    }, 300)
    return () => ((stale = true), window.clearTimeout(timer))
  }, [query, searching, peer]) // eslint-disable-line react-hooks/exhaustive-deps

  // The hit on show may be older than what is loaded: page back until it is there.
  const hit = hits[at]
  // A group message is keyed by its sender's origin-id, which the room's archive does not keep: same text, same moment.
  const found = (h: SearchHit) => {
    const ms = useStore.getState().conversations[peer]?.messages ?? []
    return ms.find((m) => m.id === h.id || (!!h.oid && m.oid === h.oid)) ?? ms.find((m) => m.body === h.body && Math.abs(m.ts - h.ts) < 2000)
  }
  const [current, setCurrent] = useState<string | undefined>(undefined)
  const [jump, setJump] = useState(0)
  useEffect(() => {
    if (!hit) return setCurrent(undefined)
    let stop = false
    ;(async () => {
      for (let i = 0; i < 200 && !stop && !found(hit) && !useStore.getState().conversations[peer]?.complete; i++) {
        await actions.loadOlder(peer)
        await new Promise((r) => setTimeout(r, 50))
      }
      if (!stop) (setCurrent(found(hit)?.id), setJump((j) => j + 1))
    })()
    return () => {
      stop = true
    }
  }, [hit, nav]) // eslint-disable-line react-hooks/exhaustive-deps

  const startReply = (m: Message) => {
    if (!m.oid) return
    const author = c?.kind === 'group' ? m.nick ?? '' : m.mine ? me : peer
    const text = m.oob ? t('Common.Attachment') : m.body.replace(/```/g, '').replace(/\s+/g, ' ').trim().slice(0, 100)
    const name = author === me ? useStore.getState().myName || me : contacts[author]?.name ?? author
    setReply({ id: m.oid, author, quote: `${name}: ${text}` })
    setFocusTick((t) => t + 1)
  }

  // Escape closes the members list first, then the window.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Escape') return
    e.stopPropagation()
    if (searching) setSearching(false)
    else if (menu) setMenu(false)
    else if (settings) setSettings(false)
    else if (reply) setReply(null)
    else if (showMembers) setShowMembers(false)
    else closeChat()
  }

  // In a panel the X takes the chat out of the rail and shows the head that took its place, if any.
  const closeDocked = () => {
    const s = useStore.getState()
    const i = Math.max(0, s.order.indexOf(peer))
    s.removeHead(peer)
    const rest = useStore.getState().order
    if (rest.length) s.openChat(rest[Math.min(i, rest.length - 1)])
  }

  if (!c) return null
  // An operator gone from the CTI: the chat stays to read, nothing more to send.
  const gone = c.kind !== 'group' && !!inactive[peer]
  // An operator whose profile has no chat: the chat stays to read, a message would never be read.
  const nochat = c.kind !== 'group' && noChat({ chatUsers, inactive }, peer)
  // Removed from a group: the newest notice about me says so; the chat stays to read.
  const kicked = c.kind === 'group' && c.messages.findLast((m) => m.notice && (m.notice.event === 'add' || m.notice.event === 'remove') && m.notice.users.includes(me))?.notice?.event === 'remove'
  return (
    <div role="dialog" aria-label={c.kind === 'group' ? c.name ?? peer : contact?.name ?? inactive[peer] ?? peer} onKeyDown={onKeyDown} style={expanded && !docked ? EXPANDED : undefined} className={`ci-relative ci-flex ci-flex-col ci-bg-gray-50 dark:ci-bg-gray-950 ci-text-gray-900 dark:ci-text-white ${docked ? 'ci-w-full ci-h-full' : 'ci-w-[25rem] ci-h-[30rem] ci-transition-[width,height] ci-duration-150 ci-ease-out ci-rounded-3xl ci-shadow-2xl ci-border ci-border-solid ci-border-gray-200 dark:ci-border-gray-800'}`}>
      {/* The tail slides to the head this window belongs to. */}
      {!docked && <span
        className={`ci-absolute ${place.x === 'left' ? 'ci--right-1.5 ci-border-t ci-border-r' : 'ci--left-1.5 ci-border-b ci-border-l'} ci-w-3 ci-h-3 ci-rotate-45 ci-bg-gray-50 dark:ci-bg-gray-950 ci-border-solid ci-border-gray-200 dark:ci-border-gray-800 ci-shadow-2xl ci-transition-all ci-duration-200`}
        style={{ [place.y === 'up' ? 'bottom' : 'top']: `calc(1.875rem + ${slot} * 3.75rem)` }}
        aria-hidden="true"
      />}
      <div className={`ci-flex ci-items-center ci-gap-3 ci-px-4 ci-py-3 ci-rounded-t-3xl ${onDragStart ? 'ci-cursor-grab active:ci-cursor-grabbing ci-touch-none' : ''}`} onPointerDown={onDragStart}>
        {/* A group's picture, name and members: press them for the full list with everyone's presence. */}
        <div
          ref={membersToggle}
          className={`ci-flex ci-flex-1 ci-min-w-0 ci-items-center ci-gap-3 ${c.kind === 'group' ? 'ci-relative ci-group ci-cursor-pointer' : ''}`}
          {...(c.kind === 'group' ? { role: 'button', tabIndex: 0, 'aria-expanded': showMembers, onKeyDown: (e: React.KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setShowMembers((v) => !v)) } : {})}
          onClick={() => c.kind === 'group' && (setShowMembers((v) => !v), setSearching(false))}
        >
        {c.kind === 'group' ? (
          <GroupAvatar peer={peer} name={c.name ?? peer} size={36} avatar={c.avatar} />
        ) : (
          <span className="ci-relative">
            <Avatar contact={contact} username={peer} size={36} />
            <PresenceDot online={online[peer]} presence={contact?.presence} mobile={mobile[peer]} />
          </span>
        )}
        {c.kind === 'group' && !showMembers && !settings && !menu && (
          <span role="tooltip" className="ci-pointer-events-none ci-absolute ci-left-0 ci-top-full ci-mt-2 ci-z-30 ci-hidden group-hover:ci-block ci-whitespace-nowrap ci-rounded ci-px-2.5 ci-py-1.5 ci-text-sm ci-font-normal ci-leading-5 ci-shadow-lg ci-bg-gray-800 ci-text-gray-50 dark:ci-bg-gray-100 dark:ci-text-gray-900">
            {t('Chat.Click to see the group details')}
            <span className="ci-absolute ci-left-4 ci--top-1 ci-rotate-45 ci-w-2 ci-h-2 ci-bg-gray-800 dark:ci-bg-gray-100" />
          </span>
        )}
        <div className="ci-flex ci-flex-1 ci-min-w-0 ci-flex-col ci-gap-0.5">
          <div className="ci-flex ci-items-center ci-gap-2 ci-min-w-0">
            <span className="ci-font-medium ci-truncate ci-text-sm ci-leading-5">{c.kind === 'group' ? c.name ?? peer : contact?.name ?? inactive[peer] ?? peer}</span>
            {isShared(shared, peer) && <ExternalBadge chat locked={locked} />}
          </div>
          <div className="ci-text-xs ci-leading-4 ci-text-gray-500 dark:ci-text-gray-400 ci-truncate">
            {gone
              ? t('Chat.No longer active')
              : nochat
              ? t('Chat.Chat not active')
              : status !== 'online'
              ? t(`Status.${status}`)
              : c.kind === 'group'
                ? members.map(nameOf).join(', ')
                : c.typing
                  ? t('Chat.typing…')
                  : <Who username={peer} devices={contact?.devices} mobile={mobile[peer] || contact?.presence === 'cellphone'} />}
          </div>
        </div>
        </div>
        {/* Call when the CTI says the person is reachable on a phone (webrtc, desk phone, NethLink, mobile): being in the chat alone is not enough. */}
        {!gone && c.kind !== 'group' && contact?.number && callable(contact.presence) && (
          <Button variant="call" title={t('Chat.Call {{number}}', { number: contact.number })} aria-label={t('Chat.Call')} onClick={() => actions.call(peer, contact.number!)}>
            {Icon.phone}
          </Button>
        )}
        <Button variant="small" onClick={() => setSearching((v) => !v)} aria-label={t('Chat.Search in this chat')} title={t('Chat.Search in this chat')} aria-expanded={searching}>
          {Icon.search}
        </Button>
        {/* Window menu, before minimize so the last button is the one that closes. */}
        <Button variant="small" onClick={() => setMenu((v) => !v)} aria-label={t('Chat.Settings')} title={t('Chat.Settings')} aria-expanded={menu} data-menu-toggle>
          {Icon.gear}
        </Button>
        {/* Minimize: the head stays in the dock. In a panel the heads have no X, so this one takes the chat out of the rail. */}
        <Button variant="small" onClick={() => (docked ? closeDocked() : closeChat())} aria-label={docked ? t('Common.Close') : t('Chat.Minimize')} title={docked ? t('Common.Close') : t('Chat.Minimize')}>
          {docked ? Icon.close : Icon.minus}
        </Button>
      </div>
      <div className="ci-mx-4 ci-border-t ci-border-gray-300 dark:ci-border-gray-700" />
      {menu && (
        <WindowMenu
          themes={!docked}
          onClose={() => setMenu(false)}
          onSettings={c.kind === 'group' && c.owner && !kicked ? () => setSettings(true) : undefined}
          actions={[
            // Pin to the host's side panel, or back to the floating island.
            ...(pinnable ? [{ label: docked ? t('Chat.Unpin') : t('Chat.Pin to side panel'), icon: docked ? Icon.unpin : Icon.pin, run: () => emit('chat-island-pin', { pinned: !docked }) }] : []),
            // Messages still arrive, without sound or notification.
            muted ? { label: t('Chat.Unmute notifications'), icon: Icon.bellOn, run: () => setMuted(peer, false) } : { label: t('Chat.Mute notifications'), icon: Icon.bellSlash, run: () => setMuted(peer, true) },
            // Expand: twice as wide, half again as tall, never past the viewport (a host may lift the cap).
            ...(docked ? [] : [{ label: expanded ? t('Chat.Reduce') : t('Chat.Expand'), icon: expanded ? Icon.shrink : Icon.expand, run: () => useStore.getState().setExpanded(!expanded) }]),
            // NethLink and the CTI: the chat windows move to the other one, this conversation open there.
            ...(moveTo ? [{ label: t('Chat.Move to {{app}}', { app: moveTo.label }), icon: Icon.arrowRight, run: () => actions.move(moveTo.host, peer) }] : []),
          ]}
        />
      )}
      {settings && c.kind === 'group' && <GroupSettings conv={c} wide={docked || expanded} onEdit={(change) => actions.editGroup(peer, change)} onGuest={isShared(shared, peer) ? (op, guest) => actions.guest(peer, op, guest) : undefined} onShare={guestsOn && c.owner && !isShared(shared, peer) && peer.startsWith('g-') ? () => actions.share(peer) : undefined} onClose={() => setSettings(false)} />}
      {showMembers && c.kind === 'group' && (
        <div ref={membersRef} className="ci-anim-drop ci-absolute ci-left-3 ci-right-3 ci-top-16 ci-z-10 ci-max-h-64 ci-overflow-y-auto ci-rounded-2xl ci-bg-gray-50 dark:ci-bg-gray-950 ci-shadow-2xl ci-border ci-border-solid ci-border-gray-300 dark:ci-border-gray-600 ci-p-2">
          {members.map((m) => (
            <div key={m} className="ci-flex ci-items-center ci-gap-3 ci-px-2 ci-py-1.5 ci-text-sm">
              {isGuest(m) ? (
                // Someone outside the PBX: in this room only, no presence, no call, no chat of their own.
                <>
                  <Avatar contact={{ username: m, name: guests[m] ?? m }} username={m} size={28} />
                  <span className="ci-flex-1 ci-min-w-0 ci-truncate">{guests[m] ?? m}</span>
                  <ExternalBadge />
                </>
              ) : (
                <>
              <span className="ci-relative">
                <Avatar contact={contacts[m]} username={m} size={28} />
                {m !== me && <PresenceDot online={online[m]} presence={contacts[m]?.presence} mobile={mobile[m]} />}
              </span>
              <span className="ci-flex-1 ci-min-w-0 ci-truncate">{nameOf(m)} <span className="ci-text-gray-500 dark:ci-text-gray-400">@{m}</span></span>
                </>
              )}
              {/* Reach one member directly: a call when the CTI says they can be called, then a one-to-one chat, always last so the chat icons line up. */}
              {m !== me && !isGuest(m) && (
                <>
                  {contacts[m]?.number && callable(contacts[m]?.presence) && (
                    <Button variant="call" title={t('Chat.Call {{number}}', { number: contacts[m]?.number ?? '' })} aria-label={t('Chat.Call')} onClick={() => actions.call(m, contacts[m]!.number!)}>
                      {Icon.phone}
                    </Button>
                  )}
                  <Button variant="small" title={t('Chat.Chat')} aria-label={t('Chat.Chat')} onClick={() => openChat(m)}>
                    {Icon.chat}
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      <div className={`ci-relative ci-flex-1 ci-min-h-0 ci-flex ci-flex-col ci-overflow-hidden ${docked ? '' : 'ci-rounded-b-3xl'}`}>
      {/* Floating over the list: messages scroll under it instead of being cut at its edge. */}
      {searching && (
        <div className="ci-absolute ci-inset-x-4 ci-top-2 ci-z-10 ci-flex ci-items-center ci-gap-1 ci-pl-3 ci-pr-1 ci-h-10 ci-rounded-full ci-bg-elevationL2 dark:ci-bg-elevationL2Dark ci-border ci-border-solid ci-border-gray-200 dark:ci-border-gray-700 focus-within:ci-ring-2 focus-within:ci-ring-gray-400 dark:focus-within:ci-ring-gray-500 ci-text-gray-500 dark:ci-text-gray-400">
          {Icon.search}
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter goes back in time, Shift+Enter forward, as the arrows do.
              if (e.key === 'Enter') (e.preventDefault(), go(e.shiftKey ? -1 : 1))
            }}
            placeholder={t('Chat.Search in this chat')}
            aria-label={t('Chat.Search in this chat')}
            className="ci-flex-1 ci-min-w-0 ci-ml-1 ci-bg-transparent ci-border-0 ci-outline-none ci-text-sm ci-text-gray-900 dark:ci-text-white"
          />
          <span className="ci-shrink-0 ci-text-xs ci-tabular-nums" aria-live="polite">
            {query.trim().length < 2 ? '' : busy ? '…' : hits.length ? t('Chat.{{n}} of {{total}}', { n: at + 1, total: hits.length }) : t('Chat.No results')}
          </span>
          <Button variant="small" disabled={!hits.length} onClick={() => go(1)} aria-label={t('Chat.Older')} title={t('Chat.Older')}>
            {Icon.up}
          </Button>
          <Button variant="small" disabled={!hits.length} onClick={() => go(-1)} aria-label={t('Chat.Newer')} title={t('Chat.Newer')}>
            {Icon.down}
          </Button>
          <Button variant="small" onClick={() => setSearching(false)} aria-label={t('Common.Close')} title={t('Common.Close')}>
            {Icon.close}
          </Button>
        </div>
      )}
      <MessageList
        key={`list:${peer}`}
        messages={c.messages}
        typing={c.typing}
        group={c.kind === 'group'}
        members={c.kind === 'group' ? c.members : undefined}
        hasOlder={c.loaded && !c.complete}
        onLoadOlder={() => actions.loadOlder(peer)}
        reactions={c.reactions}
        delivered={c.delivered}
        read={c.read}
        me={me}
        onReact={(target, emoji) => actions.react(peer, target, emoji)}
        onReply={startReply}
        onDelete={(m) => actions.retract(peer, m)}
        highlight={searching ? query.trim() : undefined}
        current={searching ? current : undefined}
        jump={jump}
        padTop={searching}
      />
      {reply && (
        <div className="ci-mx-3 ci-mt-1 ci-flex ci-items-center ci-gap-2 ci-pl-3 ci-pr-1 ci-py-1.5 ci-rounded-2xl ci-bg-elevationL2 dark:ci-bg-elevationL2Dark ci-border-0 ci-border-l-4 ci-border-solid ci-border-iconSecondary dark:ci-border-iconSecondaryDark">
          <div className="ci-flex-1 ci-min-w-0 ci-text-xs">
            <div className="ci-font-medium ci-text-gray-900 dark:ci-text-white">{reply.author === me ? t('Common.You') : contacts[reply.author]?.name ?? reply.author}</div>
            <div className="ci-truncate ci-text-gray-500 dark:ci-text-gray-400">{reply.quote?.replace(/^[^:]*: /, '')}</div>
          </div>
          <Button variant="small" onClick={() => setReply(null)} aria-label={t('Chat.Cancel reply')} title={t('Chat.Cancel reply')}>
            {Icon.close}
          </Button>
        </div>
      )}
      <Composer
        key={peer}
        members={c?.kind === 'group' ? c.members : undefined}
        focusKey={focusTick}
        disabled={status !== 'online' || gone || nochat || kicked}
        disabledText={gone ? t('Chat.No longer active') : nochat ? t('Chat.Chat not active') : kicked ? t('Chat.No longer in this group') : undefined}
        onSend={(text, files) => actions.send(peer, text, reply ?? undefined, files).then(() => setReply(null))}
        onTyping={(v) => actions.typing(peer, v)}
        onFile={(f) => actions.upload(peer, f)}
      />
      </div>
    </div>
  )
}

/** The header menu, above the panels it opens; a click elsewhere closes it. */
function WindowMenu({ themes, onClose, onSettings, actions }: { themes: boolean; onClose: () => void; onSettings?: () => void; actions: { label: string; icon: React.ReactNode; run: () => void }[] }) {
  const items = [...actions, ...(onSettings ? [{ label: t('Common.Group settings'), icon: Icon.gear, run: onSettings }] : [])]
  const box = useRef<HTMLDivElement>(null)
  // The theme in effect, whatever was chosen (system included).
  const [dark, setDark] = useState(false)
  useLayoutEffect(() => setDark(!!box.current?.closest('.ci-dark')), [])
  useEffect(() => {
    const away = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && !(e.target as HTMLElement).closest('[data-menu-toggle]') && onClose()
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [onClose])
  return (
    <div ref={box} role="menu" className="ci-anim-drop ci-absolute ci-right-3 ci-top-14 ci-z-40 ci-min-w-44 ci-w-max ci-whitespace-nowrap ci-py-2 ci-rounded-2xl ci-bg-gray-50 dark:ci-bg-gray-950 ci-shadow-2xl ci-border ci-border-solid ci-border-gray-300 dark:ci-border-gray-600 ci-text-sm">
      {items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          onClick={() => {
            it.run()
            onClose()
          }}
          className="ci-w-full ci-flex ci-items-center ci-gap-2 ci-px-3 ci-py-2 ci-border-0 ci-bg-transparent ci-text-left ci-text-gray-700 dark:ci-text-gray-50 hover:ci-bg-gray-200 dark:hover:ci-bg-gray-700"
        >
          <span className="ci-text-gray-600 dark:ci-text-gray-100">{it.icon}</span>
          {it.label}
        </button>
      ))}
      {/* One switch to the other theme; pinned, the host's theme applies. */}
      {themes && items.length > 0 && <div className="ci-my-1 ci-border-t ci-border-gray-300 dark:ci-border-gray-600" />}
      {themes && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            emit('chat-island-theme-change', { theme: dark ? 'light' : 'dark' })
            onClose()
          }}
          className="ci-w-full ci-flex ci-items-center ci-gap-2 ci-px-3 ci-py-2 ci-border-0 ci-bg-transparent ci-text-left ci-text-gray-700 dark:ci-text-gray-50 hover:ci-bg-gray-200 dark:hover:ci-bg-gray-700"
        >
          <span className="ci-text-gray-600 dark:ci-text-gray-100">{dark ? Icon.sun : Icon.moon}</span>
          {dark ? t('Chat.Switch to light theme') : t('Chat.Switch to dark theme')}
        </button>
      )}
    </div>
  )
}
