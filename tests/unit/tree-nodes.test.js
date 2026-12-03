/**
 * The pure half of the circular tree nodes: how a name is shortened, how a
 * status maps to a circle colour and a word, how the connectors are routed, and
 * the team counts the hover card shows.
 *
 * The rendering itself is covered in `tests/dom/tree-chart.test.jsx`; these
 * pin the rules it is built from, without an SVG.
 */

import { describe, expect, it } from 'vitest'

import { buildNetworkTree, buildTree } from '../../src/lib/tree'
import {
  AVATAR,
  LABEL,
  NAME_MAX_CHARS,
  NODE_SIZE,
  avatarRadius,
  formatTeamCount,
  labelBaselines,
  linkPath,
  nodeAccessibleName,
  rootCentredTransform,
  statusText,
  statusTone,
  stemStart,
  truncateName,
} from '../../src/lib/treeView'

describe('truncateName', () => {
  it('keeps a short name whole', () => {
    expect(NAME_MAX_CHARS).toBe(16)
    expect(truncateName('Rajesh Bidika')).toBe('Rajesh Bidika')
    expect(truncateName('Abcdefghijklmnop')).toBe('Abcdefghijklmnop')
  })

  it('keeps a name one character over whole, since an ellipsis would save no width', () => {
    // 17 characters.
    expect(truncateName('Somanath Kousalya')).toBe('Somanath Kousalya')
  })

  it('cuts a longer name after 16 characters and adds one ellipsis', () => {
    const cut = truncateName('Bhagyalaxmi Venkataramana Pattnaik')
    expect(cut).toBe('Bhagyalaxmi Venk…')
    expect(Array.from(cut)).toHaveLength(17)
  })

  it('does not leave a space in front of the ellipsis', () => {
    // In both, the cut lands on a space.
    expect(truncateName('Lingaraj Sikhaa Mohapatra')).toBe('Lingaraj Sikhaa…')
    expect(truncateName('Lingaraj Sikha  Mohapatra')).toBe('Lingaraj Sikha…')
  })

  it('counts characters, so a cut never splits one outside the BMP', () => {
    const name = '𝓐'.repeat(20)
    const cut = truncateName(name)
    expect(Array.from(cut)).toHaveLength(17)
    expect(cut.endsWith('…')).toBe(true)
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it('trims surrounding whitespace and returns empty for blank or non-strings', () => {
    expect(truncateName('  Naik Takri  ')).toBe('Naik Takri')
    expect(truncateName('   ')).toBe('')
    expect(truncateName(null)).toBe('')
    expect(truncateName(42)).toBe('')
  })
})

describe('statusTone and statusText', () => {
  it('maps the three member statuses to three circle colours', () => {
    expect(statusTone('active')).toBe('active')
    expect(statusTone('inactive')).toBe('pending')
    expect(statusTone('blocked')).toBe('blocked')
  })

  it('draws an unknown status as pending rather than claiming it is active', () => {
    expect(statusTone(undefined)).toBe('pending')
    expect(statusTone('something-else')).toBe('pending')
    expect(statusText('something-else')).toBe('Pending activation')
  })

  it('names each status in words, so colour is never the only signal', () => {
    expect(statusText('active')).toBe('Active')
    expect(statusText('inactive')).toBe('Pending activation')
    expect(statusText('blocked')).toBe('Blocked')
  })
})

describe('nodeAccessibleName', () => {
  it('reads "<Name>, <Member ID>, <status>" for a member', () => {
    expect(
      nodeAccessibleName({
        kind: 'member',
        fullName: 'Somanath Kousalya',
        memberCode: 'JEE100003',
        status: 'active',
      }),
    ).toBe('Somanath Kousalya, JEE100003, Active')

    expect(
      nodeAccessibleName({ kind: 'member', fullName: 'Asha Rao', memberCode: 'JEE100009', status: 'inactive' }),
    ).toBe('Asha Rao, JEE100009, Pending activation')
  })

  it('uses the full name even when the drawn one is shortened', () => {
    const fullName = 'Bhagyalaxmi Venkataramana Pattnaik'
    expect(
      nodeAccessibleName({ kind: 'member', fullName, memberCode: 'JEE100010', status: 'blocked' }),
    ).toBe(`${fullName}, JEE100010, Blocked`)
  })

  it('leaves out a blank name instead of announcing an empty field', () => {
    expect(
      nodeAccessibleName({ kind: 'member', fullName: '  ', memberCode: 'JEE100004', status: 'active' }),
    ).toBe('JEE100004, Active')
  })

  it('describes an open slot by its side and parent', () => {
    expect(nodeAccessibleName({ kind: 'vacant', leg: 'left', parentCode: 'JEE100003' })).toBe(
      'Open slot on the left of JEE100003',
    )
  })

  it('never returns an empty string', () => {
    expect(nodeAccessibleName(null)).toBe('Tree node')
    expect(nodeAccessibleName({ kind: 'member' })).toBe('Tree node')
  })
})

describe('circle geometry and connectors', () => {
  const root = { kind: 'member', depth: 0 }
  const member = { kind: 'member', depth: 1 }
  const slot = { kind: 'vacant', depth: 1 }

  it('draws members at 64 px and the root at 80 px, open slots at member size', () => {
    expect(avatarRadius(member) * 2).toBe(64)
    expect(avatarRadius(root) * 2).toBe(80)
    expect(avatarRadius(slot) * 2).toBe(64)
    expect(AVATAR.ring).toBe(3)
  })

  it('puts the labels below the circle and the connector below the labels', () => {
    const { code, name } = labelBaselines(member)
    expect(code).toBeGreaterThan(avatarRadius(member))
    expect(name).toBeGreaterThan(code)
    expect(stemStart(member)).toBe(name + LABEL.descent + LABEL.stemGap)
  })

  it('routes the elbow from under the parent labels to the top of the child circle', () => {
    const path = linkPath({
      source: { x: 0, y: 0, data: root },
      target: { x: -92, y: NODE_SIZE.y, data: member },
    })

    const start = stemStart(root)
    const end = NODE_SIZE.y - avatarRadius(member)
    const bar = start + (end - start) / 2

    expect(path).toBe(`M0,${start} V${bar} H-92 V${end}`)
  })

  it('keeps the crossbar clear of the names, even under the larger root', () => {
    for (const parent of [root, member]) {
      const start = stemStart(parent)
      const end = NODE_SIZE.y - avatarRadius(member)
      const bar = start + (end - start) / 2
      const nameBottom = labelBaselines(parent).name + LABEL.descent

      expect(start).toBeGreaterThan(nameBottom)
      expect(bar - nameBottom).toBeGreaterThanOrEqual(30)
      expect(end).toBeGreaterThan(bar)
    }
  })

  it('never produces NaN for a malformed link', () => {
    expect(linkPath({})).not.toMatch(/NaN/)
    expect(linkPath(null)).not.toMatch(/NaN/)
  })

  it('opens with the root circle just below the top edge', () => {
    const view = rootCentredTransform({ width: 800, height: 600 }, 1)
    expect(view.translate.y - AVATAR.root).toBe(16)
  })
})

describe('formatTeamCount', () => {
  it('shows a lower bound with a plus', () => {
    expect(formatTeamCount({ count: 12, partial: false })).toBe('12')
    expect(formatTeamCount({ count: 12, partial: true })).toBe('12+')
    expect(formatTeamCount(null)).toBe('0')
  })
})

/* -------------------------------------------------------------------------- */
/* Team counts and joined date in the built hierarchy                         */
/* -------------------------------------------------------------------------- */

describe('team counts on a member tree (get_downline rows)', () => {
  // R at the top; A left and B right below it; C left of A at the fetch limit.
  const rows = [
    { member_id: 'r', member_code: 'JEE1', full_name: 'Root', placement_parent_id: null, leg: null, status: 'active', depth: 0 },
    { member_id: 'a', member_code: 'JEE2', full_name: 'A', placement_parent_id: 'r', leg: 'left', status: 'active', depth: 1 },
    { member_id: 'b', member_code: 'JEE3', full_name: 'B', placement_parent_id: 'r', leg: 'right', status: 'active', depth: 1 },
    { member_id: 'c', member_code: 'JEE4', full_name: 'C', placement_parent_id: 'a', leg: 'left', status: 'active', depth: 2 },
  ]
  const tree = buildTree(rows, { maxDepth: 2 })
  const [a, b] = tree.children
  const [c] = a.children

  it('counts each leg, marking a leg that reaches the fetch limit as a lower bound', () => {
    expect(tree.team).toEqual({
      left: { count: 2, partial: true },
      right: { count: 1, partial: false },
    })
    expect(a.team).toEqual({
      left: { count: 1, partial: true },
      right: { count: 0, partial: false },
    })
  })

  it('reports an exact zero for a member whose children were fetched and are absent', () => {
    expect(b.team).toEqual({
      left: { count: 0, partial: false },
      right: { count: 0, partial: false },
    })
  })

  it('reports no team at all for a member at the fetch limit, rather than a guessed 0', () => {
    expect(c.team).toBeNull()
  })

  it('has no joined date, because get_downline does not return one', () => {
    expect(tree.joinedAt).toBeNull()
  })
})

describe('team counts on the admin network tree', () => {
  const rows = [
    { id: 'r', member_code: 'JEE1', full_name: 'Root', status: 'inactive', leg: null, placement_parent_id: null, sponsor_id: null, created_at: '2026-11-01T00:00:00Z' },
    { id: 'a', member_code: 'JEE2', full_name: 'A', status: 'active', leg: 'left', placement_parent_id: 'r', sponsor_id: 'r', created_at: '2026-11-02T00:00:00Z' },
    { id: 'c', member_code: 'JEE3', full_name: 'C', status: 'blocked', leg: 'left', placement_parent_id: 'a', sponsor_id: 'a', created_at: '2026-11-03T00:00:00Z' },
    { id: 'd', member_code: 'JEE4', full_name: 'D', status: 'active', leg: 'right', placement_parent_id: 'c', sponsor_id: 'a', created_at: '2026-11-04T00:00:00Z' },
  ]

  it('counts every member read, including those below the levels drawn', () => {
    const tree = buildNetworkTree(rows, { maxDepth: 1 })
    expect(tree.team).toEqual({
      left: { count: 3, partial: false },
      right: { count: 0, partial: false },
    })
    // A is drawn at the depth limit but its real team is still known.
    expect(tree.children[0].team.left).toEqual({ count: 2, partial: false })
  })

  it('carries the joined date through from created_at', () => {
    const tree = buildNetworkTree(rows)
    expect(tree.joinedAt).toBe('2026-11-01T00:00:00Z')
    expect(tree.children[0].joinedAt).toBe('2026-11-02T00:00:00Z')
  })

  it('ignores a corrupted placement cycle that is not attached to the root', () => {
    const cyclic = [
      ...rows.slice(0, 2),
      // X and Y each claim to sit under the other.
      { id: 'x', member_code: 'JEE9', full_name: 'X', status: 'active', leg: 'left', placement_parent_id: 'y', sponsor_id: 'r' },
      { id: 'y', member_code: 'JEE8', full_name: 'Y', status: 'active', leg: 'left', placement_parent_id: 'x', sponsor_id: 'r' },
    ]
    const tree = buildNetworkTree(cyclic, { maxDepth: 3 })
    expect(tree.team.left.count).toBe(1)
  })
})
