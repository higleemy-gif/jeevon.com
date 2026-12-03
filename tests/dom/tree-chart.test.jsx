/**
 * The genealogy chart's circular nodes, on both screens that draw it.
 *
 * What is locked in here is what a member or an administrator actually sees
 * and can do: a circle per member carrying their initials (or a silhouette when
 * there is no name), coloured by status with the root ringed in gold; the
 * Member ID and a shortened name underneath; an empty dashed circle with a plus
 * for every open slot; connectors that leave from under the labels and land on
 * the top of each circle; a hover/tap card; and a legend. Plus the behaviour
 * that must not regress: tapping a member or a slot still selects it, a drag
 * does not, and tapping an open slot on a member's own tree still puts the
 * referral link in the side panel.
 *
 * jsdom has no layout, so the chart container is given a size by stubbing
 * `getBoundingClientRect` on HTML elements; without one the chart never draws.
 * SVG elements keep jsdom's zero box, which the hover card handles.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'

import { buildNetworkTree } from '../../src/lib/tree'
import { formatDate } from '../../src/lib/dates'
import { AVATAR, NODE_SIZE, stemStart } from '../../src/lib/treeView'

vi.mock('../../src/lib/api', () => ({
  fetchDownline: vi.fn(),
  fetchLegCounts: vi.fn(),
  fetchNetwork: vi.fn(),
}))

// Built once, outside the hook: `useQuery` lists `signOut` as a dependency, so
// a fresh object per render would refetch forever.
vi.mock('../../src/hooks/useAuth', () => {
  const auth = { signOut: vi.fn(), user: { id: 'u1', user_metadata: {} } }
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop }
})

const memberState = {
  member: { id: 'a', member_code: 'JEE100003', full_name: 'Somanath Kousalya' },
  status: 'active',
  reloadMember: vi.fn(),
  loading: false,
}
vi.mock('../../src/components/member/DashboardLayout', () => ({
  useMember: () => memberState,
}))

const api = await import('../../src/lib/api')
const { default: TreeChart } = await import('../../src/components/member/TreeChart')
const { default: TreeView } = await import('../../src/components/member/TreeView')
const { default: NetworkTree } = await import('../../src/components/admin/NetworkTree')

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const LONG_NAME = 'Bhagyalaxmi Venkataramana Pattnaik'

/** The admin read: every member, with `created_at`. */
const NETWORK_ROWS = [
  { id: 'r', member_code: 'JEE100001', full_name: 'Jeevon Root', status: 'active', leg: null, placement_parent_id: null, sponsor_id: null, created_at: '2026-11-01T06:30:00Z' },
  { id: 'a', member_code: 'JEE100003', full_name: 'Somanath Kousalya', status: 'active', leg: 'left', placement_parent_id: 'r', sponsor_id: 'r', created_at: '2026-11-02T06:30:00Z' },
  { id: 'b', member_code: 'JEE100004', full_name: '', status: 'active', leg: 'right', placement_parent_id: 'r', sponsor_id: 'r', created_at: '2026-11-03T06:30:00Z' },
  { id: 'c', member_code: 'JEE100005', full_name: LONG_NAME, status: 'blocked', leg: 'left', placement_parent_id: 'a', sponsor_id: 'a', created_at: '2026-11-04T06:30:00Z' },
  { id: 'd', member_code: 'JEE100006', full_name: 'Asha Rao', status: 'inactive', leg: 'right', placement_parent_id: 'a', sponsor_id: 'a', created_at: '2026-11-05T06:30:00Z' },
]

/** The member read (`get_downline`): no `created_at`, active members only. */
const DOWNLINE_ROWS = [
  { member_id: 'a', member_code: 'JEE100003', full_name: 'Somanath Kousalya', placement_parent_id: 'r', leg: 'left', status: 'active', depth: 0 },
  { member_id: 'e', member_code: 'JEE100007', full_name: 'Naik Takri', placement_parent_id: 'a', leg: 'left', status: 'active', depth: 1 },
]

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

let rectSpy

// d3-zoom sizes its gesture area from `svg.width.baseVal.value`. jsdom has no
// SVGAnimatedLength on <svg>, so the library's zoom binding throws on mount and
// the chart's error boundary takes over. Browsers all have it; only this file
// draws the chart, so the stub lives here.
beforeAll(() => {
  for (const [name, value] of [['width', 900], ['height', 640]]) {
    Object.defineProperty(SVGSVGElement.prototype, name, {
      configurable: true,
      get: () => ({ baseVal: { value } }),
    })
  }
})

afterAll(() => {
  delete SVGSVGElement.prototype.width
  delete SVGSVGElement.prototype.height
})

beforeEach(() => {
  rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 900,
    bottom: 640,
    width: 900,
    height: 640,
    toJSON: () => ({}),
  })
})

afterEach(() => {
  rectSpy.mockRestore()
  vi.clearAllMocks()
})

function renderChart(rows = NETWORK_ROWS, { maxDepth = 2 } = {}) {
  const onSelect = vi.fn()
  const data = buildNetworkTree(rows, { maxDepth })
  const view = render(
    <MemoryRouter>
      <TreeChart data={data} onSelect={onSelect} />
    </MemoryRouter>,
  )
  return { ...view, onSelect, data }
}

/** A node by its accessible name. Waits for the chart to draw. */
function findNode(name) {
  return screen.findByRole('button', { name })
}

function tap(element, { pointerType = 'touch', x = 10, y = 10 } = {}) {
  fireEvent.pointerDown(element, { pointerId: 7, pointerType, clientX: x, clientY: y })
  fireEvent.pointerUp(element, { pointerId: 7, pointerType, clientX: x, clientY: y })
}

const avatarOf = (node) => node.querySelector('circle.jeevon-avatar')
const codeOf = (node) => node.querySelector('.jeevon-tree-label--code')?.textContent
const nameOf = (node) => node.querySelector('.jeevon-tree-label--name')?.textContent ?? null

/* -------------------------------------------------------------------------- */
/* Member circles                                                             */
/* -------------------------------------------------------------------------- */

describe('member circles', () => {
  it('shows the initials in the circle, with the Member ID and name below', async () => {
    renderChart()
    const node = await findNode('Somanath Kousalya, JEE100003, Active')

    expect(node.querySelector('.jeevon-avatar-initials')).toHaveTextContent('SK')
    expect(codeOf(node)).toBe('JEE100003')
    expect(nameOf(node)).toBe('Somanath Kousalya')

    // The labels sit below the circle, not on it.
    const radius = AVATAR.member
    expect(Number(node.querySelector('.jeevon-tree-label--code').getAttribute('y'))).toBeGreaterThan(radius)
  })

  it('shows a person silhouette, and no name line, when there is no name', async () => {
    renderChart()
    const node = await findNode('JEE100004, Active')

    expect(node.querySelector('[data-avatar-icon]')).not.toBeNull()
    expect(node.querySelector('.jeevon-avatar-initials')).toBeNull()
    expect(codeOf(node)).toBe('JEE100004')
    expect(nameOf(node)).toBeNull()
  })

  it('colours the circle by status: green active, orange pending, grey blocked', async () => {
    renderChart()

    const active = await findNode('Somanath Kousalya, JEE100003, Active')
    const pending = await findNode('Asha Rao, JEE100006, Pending activation')
    const blocked = await findNode(`${LONG_NAME}, JEE100005, Blocked`)

    expect(avatarOf(active)).toHaveClass('jeevon-avatar--active')
    expect(avatarOf(pending)).toHaveClass('jeevon-avatar--pending')
    expect(avatarOf(blocked)).toHaveClass('jeevon-avatar--blocked')

    // The Member ID under each circle carries the same tone.
    expect(active.querySelector('.jeevon-tree-label--code')).toHaveAttribute('data-tone', 'active')
    expect(pending.querySelector('.jeevon-tree-label--code')).toHaveAttribute('data-tone', 'pending')
    expect(blocked.querySelector('.jeevon-tree-label--code')).toHaveAttribute('data-tone', 'blocked')
  })

  it('draws the root larger, with a gold ring, and only the root', async () => {
    const { container } = renderChart()
    const root = await findNode('Jeevon Root, JEE100001, Active')
    const child = await findNode('Somanath Kousalya, JEE100003, Active')

    expect(avatarOf(root)).toHaveClass('jeevon-avatar--root')
    expect(avatarOf(child)).not.toHaveClass('jeevon-avatar--root')
    expect(container.querySelectorAll('.jeevon-avatar--root')).toHaveLength(
      // The legend's "Top of tree" swatch is the only other one.
      2,
    )

    // Radii are inset by half the 3 px ring, so the outer edge is 80 / 64 px.
    expect(Number(avatarOf(root).getAttribute('r'))).toBe(AVATAR.root - AVATAR.ring / 2)
    expect(Number(avatarOf(child).getAttribute('r'))).toBe(AVATAR.member - AVATAR.ring / 2)
  })

  it('cuts a long name after 16 characters but keeps the whole name in the label', async () => {
    renderChart()
    const node = await findNode(`${LONG_NAME}, JEE100005, Blocked`)

    expect(nameOf(node)).toBe('Bhagyalaxmi Venk…')
    expect(node).toHaveAccessibleName(`${LONG_NAME}, JEE100005, Blocked`)
  })
})

/* -------------------------------------------------------------------------- */
/* Open slots                                                                 */
/* -------------------------------------------------------------------------- */

describe('open slots', () => {
  it('draws an empty dashed circle with a plus, labelled "Open slot" and its side', async () => {
    const { container } = renderChart()
    const left = await findNode('Open slot on the left of JEE100004')
    const right = await findNode('Open slot on the right of JEE100004')

    for (const slot of [left, right]) {
      expect(slot.querySelector('circle.jeevon-slot')).not.toBeNull()
      expect(slot.querySelector('path.jeevon-slot-plus')).not.toBeNull()
      expect(slot.querySelector('.jeevon-avatar')).toBeNull()
      expect(slot.querySelector('.jeevon-tree-label--slot')).toHaveTextContent('Open slot')
      expect(Number(slot.querySelector('circle.jeevon-slot').getAttribute('r'))).toBe(AVATAR.member - 1)
    }
    expect(left.querySelector('.jeevon-tree-label--leg')).toHaveTextContent('Left')
    expect(right.querySelector('.jeevon-tree-label--leg')).toHaveTextContent('Right')

    // B has two open slots and nobody else in a two-level tree has any.
    expect(container.querySelectorAll('[data-tree-node="vacant"]')).toHaveLength(2)
  })

  it('selects the slot on tap, and opens no hover card for it', async () => {
    const { onSelect } = renderChart()
    const slot = await findNode('Open slot on the left of JEE100004')

    fireEvent.pointerEnter(slot, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    tap(slot)
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'vacant', leg: 'left', parentCode: 'JEE100004' }),
    )
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

/* -------------------------------------------------------------------------- */
/* Connectors                                                                 */
/* -------------------------------------------------------------------------- */

describe('connectors', () => {
  it('leave from under the parent labels and land on the top of each child circle', async () => {
    const { container } = renderChart()
    await findNode('Jeevon Root, JEE100001, Active')

    const paths = Array.from(container.querySelectorAll('path.rd3t-link')).map((p) => p.getAttribute('d'))
    // Four members with children: R (2 links), A (2), B (2 slots).
    expect(paths).toHaveLength(6)

    const shape = /^M(-?[\d.]+),(-?[\d.]+) V(-?[\d.]+) H(-?[\d.]+) V(-?[\d.]+)$/
    const fromRoot = paths.filter((d) => d.startsWith('M0,'))
    expect(fromRoot).toHaveLength(2)

    for (const d of fromRoot) {
      const [, , start, bar, , end] = d.match(shape).map(Number)
      expect(start).toBe(stemStart({ kind: 'member', depth: 0 }))
      expect(end).toBe(NODE_SIZE.y - AVATAR.member)
      expect(bar).toBeGreaterThan(start)
      expect(bar).toBeLessThan(end)
    }
  })
})

/* -------------------------------------------------------------------------- */
/* Hover / tap card                                                           */
/* -------------------------------------------------------------------------- */

describe('the hover card', () => {
  it('shows name, Member ID, status, joined date and team counts on hover', async () => {
    renderChart()
    const node = await findNode('Somanath Kousalya, JEE100003, Active')

    fireEvent.pointerEnter(node, { pointerType: 'mouse' })

    const card = screen.getByRole('tooltip')
    expect(card).toHaveTextContent('Somanath Kousalya')
    expect(card).toHaveTextContent('JEE100003')
    expect(card).toHaveTextContent('StatusActive')
    expect(card).toHaveTextContent(`Joined${formatDate('2026-11-02T06:30:00Z')}`)
    expect(card).toHaveTextContent('Left team1')
    expect(card).toHaveTextContent('Right team1')
    expect(card).not.toHaveTextContent('+ means')

    // The card describes the circle it belongs to.
    expect(node).toHaveAttribute('aria-describedby', card.id)

    fireEvent.pointerLeave(node, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(node).not.toHaveAttribute('aria-describedby')
  })

  it('shows the full name when the drawn one was cut', async () => {
    renderChart()
    const node = await findNode(`${LONG_NAME}, JEE100005, Blocked`)

    fireEvent.pointerEnter(node, { pointerType: 'mouse' })
    expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_NAME)
    expect(screen.getByRole('tooltip')).toHaveTextContent('StatusBlocked')
  })

  it('opens on a tap, selects the member as before, and stays open when the finger lifts', async () => {
    const { onSelect } = renderChart()
    const node = await findNode('Asha Rao, JEE100006, Pending activation')

    tap(node)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ memberCode: 'JEE100006' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Pending activation')

    // A touch pointer leaves as it lifts; that must not close the card.
    fireEvent.pointerLeave(node, { pointerType: 'touch' })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    // The tapped member is marked.
    await waitFor(() => expect(node.querySelector('.jeevon-node-halo')).not.toBeNull())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
  })

  it('does not select anything at the end of a drag', async () => {
    const { onSelect } = renderChart()
    const node = await findNode('Asha Rao, JEE100006, Pending activation')

    fireEvent.pointerDown(node, { pointerId: 3, pointerType: 'touch', clientX: 0, clientY: 0 })
    fireEvent.pointerUp(node, { pointerId: 3, pointerType: 'touch', clientX: 60, clientY: 0 })

    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('closes when the empty canvas is pressed, and when the view is zoomed', async () => {
    renderChart()
    const node = await findNode('Somanath Kousalya, JEE100003, Active')

    tap(node)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    fireEvent.pointerDown(document.querySelector('.rd3t-svg'))
    expect(screen.queryByRole('tooltip')).toBeNull()

    tap(node)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    act(() => screen.getByRole('button', { name: 'Zoom in' }).click())
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('selects with Enter, as before', async () => {
    const { onSelect } = renderChart()
    const node = await findNode('Somanath Kousalya, JEE100003, Active')

    fireEvent.keyDown(node, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ memberCode: 'JEE100003' }))
  })
})

/* -------------------------------------------------------------------------- */
/* Legend and controls                                                        */
/* -------------------------------------------------------------------------- */

describe('legend and controls', () => {
  it('explains the three circle colours, the gold ring and the open slot', async () => {
    renderChart()
    await findNode('Jeevon Root, JEE100001, Active')

    const legend = screen.getByRole('list', { name: 'Legend' })
    const items = within(legend).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Active',
      'Pending',
      'Blocked',
      'Top of tree',
      'Open slot',
    ])

    // Each swatch is painted by the same class as the circles it explains.
    expect(legend.querySelector('[data-legend="active"] .jeevon-avatar--active')).not.toBeNull()
    expect(legend.querySelector('[data-legend="pending"] .jeevon-avatar--pending')).not.toBeNull()
    expect(legend.querySelector('[data-legend="blocked"] .jeevon-avatar--blocked')).not.toBeNull()
    expect(legend.querySelector('[data-legend="root"] .jeevon-avatar--root')).not.toBeNull()
    expect(legend.querySelector('[data-legend="vacant"] .jeevon-slot')).not.toBeNull()
  })

  it('keeps zoom, reset and expand, and draws the same circles and legend expanded', async () => {
    renderChart()
    await findNode('Jeevon Root, JEE100001, Active')

    for (const name of ['Zoom in', 'Zoom out', 'Reset view', 'Expand tree']) {
      expect(screen.getByRole('button', { name })).toBeEnabled()
    }

    act(() => screen.getByRole('button', { name: 'Expand tree' }).click())

    const dialog = await screen.findByRole('dialog', { name: 'Expanded network tree for JEE100001' })
    expect(
      await within(dialog).findByRole('button', { name: 'Somanath Kousalya, JEE100003, Active' }),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('list', { name: 'Legend' })).toBeInTheDocument()
  })
})

/* -------------------------------------------------------------------------- */
/* Markup baseline                                                            */
/* -------------------------------------------------------------------------- */

describe('markup', () => {
  it('matches the recorded member circle and open slot', async () => {
    renderChart()
    const member = await findNode('Somanath Kousalya, JEE100003, Active')
    const slot = await findNode('Open slot on the right of JEE100004')

    expect(member).toMatchSnapshot('member circle')
    expect(slot).toMatchSnapshot('open slot')
  })
})

/* -------------------------------------------------------------------------- */
/* Both host screens                                                          */
/* -------------------------------------------------------------------------- */

describe('on the member tree (My tree)', () => {
  beforeEach(() => {
    api.fetchDownline.mockResolvedValue(DOWNLINE_ROWS)
    api.fetchLegCounts.mockResolvedValue({ left: 1, right: 0 })
  })

  it('draws the circles, and marks counts that stop at the levels fetched', async () => {
    render(
      <MemoryRouter>
        <TreeView />
      </MemoryRouter>,
    )

    const root = await findNode('Somanath Kousalya, JEE100003, Active')
    expect(avatarOf(root)).toHaveClass('jeevon-avatar--root')

    // get_downline was asked for 4 levels and returned 2, so nobody is at the
    // fetch limit and every count is exact. No joined date on this read.
    fireEvent.pointerEnter(root, { pointerType: 'mouse' })
    const card = screen.getByRole('tooltip')
    expect(card).toHaveTextContent('Left team1')
    expect(card).toHaveTextContent('Right team0')
    expect(card).not.toHaveTextContent('Joined')
  })

  it('still shows the referral link when an open slot is tapped', async () => {
    render(
      <MemoryRouter>
        <TreeView />
      </MemoryRouter>,
    )

    const slot = await findNode('Open slot on the right of JEE100003')
    tap(slot)

    expect(await screen.findByRole('heading', { name: 'Open slot' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Your referral link' })).toHaveValue(
      `${window.location.origin}/register?ref=JEE100003`,
    )
  })
})

describe('on the admin network tree', () => {
  beforeEach(() => {
    api.fetchNetwork.mockResolvedValue(NETWORK_ROWS)
  })

  it('draws the same circles, with joined dates in the card, and selects on tap', async () => {
    render(
      <MemoryRouter>
        <NetworkTree />
      </MemoryRouter>,
    )

    const node = await findNode(`${LONG_NAME}, JEE100005, Blocked`)
    expect(avatarOf(node)).toHaveClass('jeevon-avatar--blocked')

    fireEvent.pointerEnter(node, { pointerType: 'mouse' })
    expect(screen.getByRole('tooltip')).toHaveTextContent(`Joined${formatDate('2026-11-04T06:30:00Z')}`)

    tap(node)
    expect(await screen.findByRole('heading', { name: LONG_NAME })).toBeInTheDocument()
  })
})
