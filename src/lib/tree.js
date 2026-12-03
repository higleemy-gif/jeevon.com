/**
 * Turn `get_downline`'s flat rows into the hierarchy `react-d3-tree` wants, and
 * put a visible placeholder in every empty slot.
 *
 * Pure module: no React, no I/O. The interesting logic in the member dashboard
 * is in here precisely so it can be reasoned about and tested without mounting
 * an SVG.
 *
 * ## Why vacant slots are synthesised
 *
 * A binary tree where every node has 0, 1 or 2 children renders, without help,
 * as a lopsided graph in which a member cannot tell a left child from a right
 * child. A node with one child is the ambiguous case and it is also the common
 * case: the child is drawn in the middle either way, so "I have someone on my
 * left" and "I have someone on my right" look identical.
 *
 * So every member who is missing a child gets an explicit `vacant` node for that
 * side. This does three things at once: left and right become positionally
 * meaningful, the member can see where the next person will land, and the
 * placeholder is a natural place to put the referral link.
 *
 * Vacant nodes are only added down to the depth actually fetched. Adding them at
 * the fetch boundary would claim a member has no team below that point, which is
 * a different statement from "we did not look that far".
 */

/** What `get_downline` is asked for, and what the tree renders to. */
export const DEFAULT_TREE_DEPTH = 4

/**
 * Build the hierarchy.
 *
 * `react-d3-tree` reads `name` for the label and `children` for the structure,
 * and hands the whole node object to a custom renderer — so everything else
 * rides along in `attributes` and in our own fields and nothing is lost.
 *
 * @param {Array<{member_id: string, member_code: string, full_name: string,
 *                placement_parent_id: string|null, leg: string|null,
 *                status: string, depth: number}>} rows
 *        `get_downline`'s output. The root is the only row at depth 0.
 * @param {object} [options]
 * @param {number} [options.maxDepth]  How deep vacant slots are synthesised.
 *                                     Defaults to the deepest row present.
 * @returns {object|null}  The root node, or `null` when `rows` is empty.
 */
export function buildTree(rows, { maxDepth } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return null

  const byId = new Map()
  for (const row of rows) {
    byId.set(row.member_id, { ...row, left: null, right: null })
  }

  // The root is the row nobody in this result set claims as a child. Computed
  // rather than assumed from `depth === 0`, because a result set is only ever
  // one subtree and its root's own `placement_parent_id` points at a member who
  // is not in it — testing for a parent that is present is the robust question.
  let root = null

  for (const row of rows) {
    const node = byId.get(row.member_id)
    const parent = row.placement_parent_id ? byId.get(row.placement_parent_id) : null

    if (!parent) {
      // Two rows with no visible parent would mean a malformed result. Keep the
      // shallowest, so a tree still renders rather than nothing at all.
      if (!root || row.depth < root.depth) root = node
      continue
    }

    if (row.leg === 'right') parent.right = node
    else parent.left = node
  }

  if (!root) return null

  const deepest =
    maxDepth ?? rows.reduce((max, row) => Math.max(max, Number(row.depth) || 0), 0)

  // `get_downline` was asked for `deepest` levels, so a member sitting exactly
  // there may have a team nobody fetched. Their count is a lower bound.
  const teams = countTeams(root, (node) => Number(node.depth) >= deepest)

  return toHierarchy(root, 0, deepest, teams)
}

/**
 * One node, recursively, with vacant slots filled in.
 *
 * `children` is omitted entirely rather than set to `[]` at the depth limit:
 * `react-d3-tree` draws a collapse affordance for a node with an empty array,
 * which invites a click that does nothing.
 */
function toHierarchy(node, depth, maxDepth, teams) {
  const self = {
    name: node.member_code,
    kind: 'member',
    memberId: node.member_id,
    memberCode: node.member_code,
    fullName: node.full_name,
    status: node.status,
    leg: node.leg,
    depth,
    // Only the admin read carries `created_at`; `get_downline` does not return
    // it, so on a member's own tree this is `null` and the hover card omits it.
    joinedAt: node.created_at ?? null,
    team: teamOf(node, teams),
    attributes: { Name: node.full_name },
  }

  if (depth >= maxDepth) return self

  const left = node.left
    ? toHierarchy(node.left, depth + 1, maxDepth, teams)
    : vacant(node.member_code, 'left', depth + 1)

  const right = node.right
    ? toHierarchy(node.right, depth + 1, maxDepth, teams)
    : vacant(node.member_code, 'right', depth + 1)

  self.children = [left, right]
  return self
}

/**
 * Size every subtree in the fetched data, bottom-up, in one pass.
 *
 * Counts follow the internal `left`/`right` links, so they cover every row that
 * was fetched, not just the levels drawn: the admin read holds the whole
 * network, so a node drawn at the depth limit still reports its real team.
 *
 * `isCut(node)` says whether a node's own children were left unfetched. Any
 * subtree containing such a node is marked `cut`, and its size is a lower
 * bound rather than a total.
 *
 * Iterative, with a `seen` guard, because a corrupted placement chain could
 * form a cycle. The database forbids one (`members_no_placement_cycle`), but a
 * hover card is no reason to hang the tab if that ever fails: a revisited node
 * contributes nothing and the walk ends.
 *
 * @returns {Map<object, {size: number, edge: boolean, cut: boolean}>}
 *          `edge`: this node's own children were not fetched.
 *          `cut`: this node or someone below it is an edge.
 */
function countTeams(root, isCut) {
  const sizes = new Map()
  const seen = new Set()
  const stack = [{ node: root, done: false }]

  while (stack.length > 0) {
    const { node, done } = stack.pop()

    if (done) {
      const left = node.left ? sizes.get(node.left) : null
      const right = node.right ? sizes.get(node.right) : null
      const edge = Boolean(isCut(node))
      sizes.set(node, {
        size: 1 + (left?.size ?? 0) + (right?.size ?? 0),
        edge,
        cut: edge || Boolean(left?.cut) || Boolean(right?.cut),
      })
      continue
    }

    if (seen.has(node)) continue
    seen.add(node)

    stack.push({ node, done: true })
    if (node.right) stack.push({ node: node.right, done: false })
    if (node.left) stack.push({ node: node.left, done: false })
  }

  return sizes
}

/**
 * The left and right team sizes for one member, or `null` when its own
 * children were never fetched (it sits at the fetch boundary), because "0" would
 * then be a guess.
 *
 * `partial` on a leg means the count is a lower bound: somebody in that leg is
 * at the fetch boundary.
 */
function teamOf(node, teams) {
  const self = teams?.get(node)
  if (!self || self.edge) return null

  const left = node.left ? teams.get(node.left) : null
  const right = node.right ? teams.get(node.right) : null

  return {
    left: { count: left?.size ?? 0, partial: Boolean(left?.cut) },
    right: { count: right?.size ?? 0, partial: Boolean(right?.cut) },
  }
}

/** An empty slot: not a member, and marked so the renderer can tell. */
function vacant(parentCode, leg, depth) {
  return {
    name: 'Open',
    kind: 'vacant',
    leg,
    depth,
    parentCode,
    // A stable id, so React's keys and d3's node identity do not change between
    // renders and cause the whole tree to re-animate on every poll.
    id: `vacant-${parentCode}-${leg}`,
  }
}

/**
 * Build the WHOLE network hierarchy from a flat list of every member.
 *
 * The admin console reads all members directly (its RLS returns every row) and
 * builds the tree here from `placement_parent_id`, rather than through
 * `get_downline`. Only placed members form the tree: the seeded network root
 * (the one member with neither a sponsor nor a placement parent) is the top,
 * and anyone still inactive has no placement and simply is not attached.
 *
 * Reuses the same `toHierarchy`/`vacant` machinery as a member's own tree, so
 * the admin chart renders identically — left/right slots, open positions and
 * all.
 *
 * @param {Array<{id: string, member_code: string, full_name: string,
 *                status: string, leg: string|null,
 *                placement_parent_id: string|null, sponsor_id: string|null,
 *                created_at?: string}>} rows
 * @param {object} [options]
 * @param {number} [options.maxDepth]  How deep to draw. Default 6.
 * @returns {object|null}
 */
export function buildNetworkTree(rows, { maxDepth = 6 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return null

  const byId = new Map()
  for (const row of rows) {
    byId.set(row.id, {
      member_id: row.id,
      member_code: row.member_code,
      full_name: row.full_name,
      status: row.status,
      leg: row.leg,
      placement_parent_id: row.placement_parent_id,
      created_at: row.created_at ?? null,
      left: null,
      right: null,
    })
  }

  // The network root: no sponsor and no placement parent. Fall back to any
  // unparented row if the seed shape is ever different.
  let root =
    rows.find((row) => row.placement_parent_id == null && row.sponsor_id == null) ??
    rows.find((row) => row.placement_parent_id == null) ??
    null
  root = root ? byId.get(root.id) : null
  if (!root) return null

  for (const row of rows) {
    if (!row.placement_parent_id) continue
    const parent = byId.get(row.placement_parent_id)
    if (!parent) continue
    const node = byId.get(row.id)
    if (row.leg === 'right') parent.right = node
    else parent.left = node
  }

  // Every member was read, so nobody's children are missing and every team
  // count is exact, including below the levels drawn.
  const teams = countTeams(root, () => false)

  return toHierarchy(root, 0, maxDepth, teams)
}

/**
 * Count the members and the open slots in a built hierarchy.
 *
 * Used for the summary line above the chart. Walks the hierarchy rather than the
 * original rows, so the two can never disagree about what is on screen.
 *
 * @returns {{ members: number, vacant: number, depth: number }}
 */
export function summarise(node) {
  if (!node) return { members: 0, vacant: 0, depth: 0 }

  let members = 0
  let vacantSlots = 0
  let depth = 0

  const stack = [node]
  while (stack.length > 0) {
    const current = stack.pop()

    if (current.kind === 'vacant') vacantSlots += 1
    else members += 1

    depth = Math.max(depth, current.depth ?? 0)

    for (const child of current.children ?? []) stack.push(child)
  }

  return { members, vacant: vacantSlots, depth }
}
