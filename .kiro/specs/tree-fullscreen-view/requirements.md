# Requirements Document

## Introduction

The genealogy chart (`src/components/member/TreeChart.jsx`) is shared by the member's own tree
(`/dashboard/tree`) and the admin network tree (`/admin/tree`). Today it renders inside a panel that
is 70% of the viewport height, with three controls in the top-right corner: zoom in, zoom out, and a
`⤢` glyph that resets the view. Two problems follow from that.

First, the panel is too small to read a wide tree. The `⤢` control looks like an expand affordance,
and members press it expecting the tree to open large; instead the view snaps back to its default
zoom. This feature makes that control open the tree in an expanded view that covers the viewport, on
phones as well as on desktops, so the whole tree can be read at once.

Second, the text drawn inside each node card reads as heavy black type rather than the quiet,
normal-weight labels the rest of the dashboard uses, and the cards look cramped and clipped at the
edges of the panel. The current source already asks for lighter weights and softer fills, so the
observable outcome — normal-weight text in palette colours, fully inside its card — is what this
feature specifies, not any particular attribute value. The colours the chart uses are literals in
`TreeChart.jsx` (`#3f5a3c`, `#8a8f84`, `#9aa093`, `#aab0a2`, `#dce3d7`, `#eef3ec`, `#8aa786`), and
none of those seven values equals any Palette_Token declared in `src/index.css`. That mismatch is why
Requirement 6 asks for value equality with a Palette_Token rather than merely for "a palette colour".

Scope is the chart component and the two screens that mount it. The underlying data (`get_downline`,
the member-row read used by the admin console) and the hierarchy builder in `src/lib/tree.js` are
unchanged.

## Glossary

- **Tree_Chart**: The chart component in `src/components/member/TreeChart.jsx` that draws a built
  hierarchy using `react-d3-tree`. Receives `data` (a hierarchy root) and `onSelect` (a node
  callback).
- **Host_Screen**: Either screen that mounts the Tree_Chart — the Member_Tree_Screen or the
  Admin_Network_Screen.
- **Member_Tree_Screen**: `src/components/member/TreeView.jsx`, route `/dashboard/tree` on
  jeevon.shop. Renders the Tree_Chart only for a member whose status is `active`.
- **Admin_Network_Screen**: `src/components/admin/NetworkTree.jsx`, route `/admin/tree` on
  admin.jeevon.shop.
- **Inline_Chart**: The Tree_Chart as drawn inside its panel on a Host_Screen, in the container that
  is currently `h-[70vh] min-h-[26rem]`.
- **Expanded_View**: The new surface, introduced by this feature, that draws the same tree across the
  whole browser viewport above the rest of the page.
- **Expand_Control**: The control in the Tree_Chart's control stack that opens the Expanded_View. It
  occupies the position currently held by the `⤢` reset control.
- **Reset_Control**: The control that returns the chart to its default zoom and centred pan.
- **Close_Control**: The control inside the Expanded_View that closes it and returns the member to
  the Host_Screen. Carries the accessible name `Close expanded tree`.
- **Member_Node**: A node card representing a placed member. Carries `memberCode` (for example
  `JEE100001`), `fullName`, `status`, `leg` and `depth`.
- **Vacant_Node**: A node card representing an empty left or right placement slot, synthesised by
  `src/lib/tree.js`.
- **Node_Label**: Any text drawn inside a Member_Node or Vacant_Node card — the member code, the
  member name, or the "Open slot" wording.
- **Normal_Weight**: A CSS font weight of 400 or 500. Weights of 600 and above are outside this
  range. A Node_Label's weight is observed as the value the browser reports in the computed style of
  that text element, after all stylesheets and inheritance are applied, not as the value written in
  the source.
- **Palette_Token**: A colour defined as a CSS custom property in `src/index.css` (the ivory, cream,
  sand, ink, muted, sage and blush scales).
- **Node_Box**: The rectangle drawn for a node card, as given by its `x`, `y`, `width` and `height`.
- **Visible_Bounds**: The rectangle of the chart container that is not clipped by the container's
  `overflow: hidden`.

## Requirements

### Requirement 1: Expand the tree from the chart controls

**User Story:** As a member looking at my tree, I want the expand control to open the tree in a large
window, so that I can read the whole genealogy without squinting at a small panel.

#### Acceptance Criteria

1. THE Tree_Chart SHALL render an Expand_Control in the control stack at the position previously
   occupied by the `⤢` Reset_Control, with the accessible name `Expand tree`, reachable by Tab
   keyboard focus and showing a visible focus indicator while focused.
2. WHEN a user activates the Expand_Control with a pointer, THE Tree_Chart SHALL open the
   Expanded_View within 300 ms, the Expanded_View occupying 100% of the viewport width and 100% of
   the viewport height and overlaying all host-screen content.
3. WHEN the Expanded_View opens, THE Expanded_View SHALL draw a hierarchy whose node count,
   parent-child links, and per-node member code, display name and node kind (member or vacant slot)
   are identical to those in the `data` prop the Inline_Chart received, and SHALL issue zero
   additional data requests.
4. THE Tree_Chart SHALL render, while the Inline_Chart is displayed, a control stack of exactly four
   controls — a zoom-in control, a zoom-out control, a Reset_Control and the Expand_Control — so
   that resetting the view remains available alongside expanding it.
5. WHEN the Expand_Control holds keyboard focus and a user presses the Enter key or the Space key,
   THE Tree_Chart SHALL open the Expanded_View within 300 ms and SHALL suppress the default
   page-scroll action of the Space key.
6. WHILE the Expanded_View is open, THE Tree_Chart SHALL retain the Inline_Chart's zoom value within
   ±0.001 of the value held at the moment of activation (bounded to the 0.2–2.0 zoom range) and its
   pan coordinates within ±1 CSS pixel, so that closing the Expanded_View returns the member to the
   view they left.
7. IF the `data` prop received by the Tree_Chart is null, undefined or contains no root node, THEN
   THE Tree_Chart SHALL render the Expand_Control in a disabled state exposed to assistive
   technology and SHALL NOT open the Expanded_View on pointer or keyboard activation.
8. IF the Expand_Control is activated while the Expanded_View is already open, THEN THE Tree_Chart
   SHALL keep exactly one Expanded_View open with its current zoom and pan values unchanged.

### Requirement 2: Read the whole tree in the Expanded_View

**User Story:** As an administrator reviewing the network, I want the expanded window to show the
entire tree at once, so that I can see the shape of the network in one glance.

#### Acceptance Criteria

1. WHILE the Expanded_View is open, THE Expanded_View SHALL occupy the full browser viewport, with
   its rendered width and height each equal to the current viewport width and height within 1 CSS
   pixel, and with no Host_Screen content visible outside it.
2. WHEN the Expanded_View opens, THE Expanded_View SHALL, within 500 milliseconds of the
   Expanded_View becoming visible, set the initial zoom and pan so that every Node_Box in the
   hierarchy lies entirely within the Visible_Bounds — including each Node_Box border and every
   Node_Label — with at least 16 CSS pixels of clearance between the outermost Node_Box edges and
   each edge of the Visible_Bounds, and with the zoom value clamped to the range 0.2 to 2 inclusive.
3. IF the hierarchy cannot satisfy criterion 2 at the minimum zoom of 0.2, THEN THE Expanded_View
   SHALL render at zoom 0.2 with the root Node_Box lying entirely within the Visible_Bounds and its
   horizontal centre within 8 CSS pixels of the horizontal midpoint of the Visible_Bounds, and SHALL
   permit panning far enough that any Node_Box in the hierarchy can be brought entirely within the
   Visible_Bounds.
4. WHILE the Expanded_View is open, THE Expanded_View SHALL pan the tree in response to a pointer
   drag, change the zoom in response to a wheel or pinch gesture, invoke the Tree_Chart's `onSelect`
   callback when a node card is activated by pointer or by the Enter or Space key, and keep the zoom
   value within the range 0.2 to 2 inclusive for every one of these interactions.
5. WHEN the browser viewport is resized while the Expanded_View is open, THE Expanded_View SHALL,
   within 300 milliseconds of the last resize event, recompute its drawing area so that criterion 1
   holds for the new viewport size, and SHALL leave the current zoom value unchanged.
6. WHILE the Expanded_View is open, THE Expanded_View SHALL render a zoom-in control, a zoom-out
   control and a Reset_Control, where each activation of the zoom-in or zoom-out control changes the
   zoom value by 0.2 and the Reset_Control sets the zoom and pan to the fit defined by criterion 2 or
   criterion 3 computed for the current viewport size.
7. IF the zoom value is already 2 when the zoom-in control is activated, or already 0.2 when the
   zoom-out control is activated, THEN THE Expanded_View SHALL leave the zoom and pan values
   unchanged and SHALL keep the tree rendered.
8. IF the Expanded_View cannot measure a Visible_Bounds with a width and height both greater than
   zero, THEN THE Expanded_View SHALL render the tree at the Inline_Chart's default zoom with the
   root Node_Box centred horizontally, and SHALL apply the fit defined by criterion 2 once a
   Visible_Bounds with non-zero width and height is measured.

### Requirement 3: Close the Expanded_View

**User Story:** As a member, I want to leave the expanded tree easily, so that I can get back to the
rest of my dashboard.

#### Acceptance Criteria

1. WHILE the Expanded_View is open, THE Expanded_View SHALL render a close control that is reachable
   by keyboard tab order within the Expanded_View focus containment described in Requirement 9.3 and
   that exposes the accessible name `Close expanded tree`.
2. WHEN a user activates the close control by pointer click, by Enter key, or by Space key, THE
   Expanded_View SHALL close within 300 ms and THE Host_Screen SHALL display the Inline_Chart with
   the zoom and pan values retained per Requirement 1.6.
3. WHEN a user presses the Escape key while the Expanded_View is open and keyboard focus is inside
   the Expanded_View, THE Expanded_View SHALL close within 300 ms and THE Host_Screen SHALL remain
   on the route that was active when the Expanded_View opened.
4. WHEN the Expanded_View closes and the Expand_Control is present in the document and focusable,
   THE Tree_Chart SHALL move keyboard focus to the Expand_Control within 300 ms of the close, such
   that the Expand_Control is the active element of the document.
5. WHEN the Expanded_View closes, THE Host_Screen SHALL re-enable the document scrolling that was
   suppressed while the Expanded_View was open, and SHALL restore the document vertical and
   horizontal scroll offsets recorded at the moment the Expanded_View opened to within 2 CSS pixels,
   within 300 ms of the close.
6. WHEN the active route changes while the Expanded_View is open, whether by in-app navigation or by
   a browser history back or forward action, THE Expanded_View SHALL close and THE Host_Screen SHALL
   re-enable document scrolling within 300 ms, without blocking or deferring the route change.
7. IF the Expanded_View closes while the Expand_Control is absent from the document or is not
   focusable, THEN THE Tree_Chart SHALL move keyboard focus to the panel container of the
   Inline_Chart when that container is present and focusable, and SHALL make no focus change when it
   is not.
8. WHEN the Expanded_View closes, THE Expanded_View SHALL leave the browser history entry count and
   the current history entry unchanged, so that the next browser back action navigates away from the
   Host_Screen rather than reopening or re-closing the Expanded_View.
9. IF the recorded scroll offset cannot be reached when the Expanded_View closes because the
   restored document is shorter or narrower than that offset, THEN THE Host_Screen SHALL scroll to
   the maximum offset available in that axis and SHALL retain the Inline_Chart zoom and pan values.

### Requirement 4: Use the Expanded_View on a phone

**User Story:** As a member using my phone, I want the expanded tree to fill my screen and respond to
touch, so that the feature is as useful on mobile as on a laptop.

#### Acceptance Criteria

1. WHILE the Expanded_View is open on a touch device, THE Expanded_View SHALL pan the tree in
   response to a one-finger drag that begins inside its drawing area and SHALL zoom the tree in
   response to a two-finger pinch that begins inside its drawing area, keeping the resulting zoom
   value within the range 0.2 to 2 inclusive and clamping any gesture that would leave that range to
   the nearer bound.
2. WHILE the Expanded_View is open, THE Host_Screen SHALL prevent the page behind the Expanded_View
   from scrolling by wheel, keyboard or touch drag, such that the page's horizontal and vertical
   scroll offsets stay equal to the values they had at the moment the Expanded_View opened, and such
   that a touch gesture beginning inside the Expanded_View changes only the tree's pan and zoom.
3. THE Expanded_View SHALL render each of its controls — the close control, the zoom-in control, the
   zoom-out control and the Reset_Control — with a touch target of at least 44 by 44 CSS pixels, with
   no overlap between any two touch targets and at least 8 CSS pixels of separation between adjacent
   touch targets.
4. WHILE the Expanded_View is open on a viewport from 320 to 639 CSS pixels wide inclusive, THE
   Expanded_View SHALL render every one of its controls with its full 44 by 44 CSS pixel touch target
   inside the Visible_Bounds and with no part of that touch target overlapping the regions given by
   the device safe-area insets reported by `env(safe-area-inset-*)`.
5. WHEN the device orientation changes while the Expanded_View is open, THE Expanded_View SHALL,
   within 500 ms of the new viewport dimensions being reported, recompute its drawing area to the new
   viewport width and height, retain the zoom value in use immediately before the change, and keep
   the root Node_Box within the Visible_Bounds.
6. THE Expand_Control SHALL render at a touch target of at least 44 by 44 CSS pixels on the
   Inline_Chart at every viewport width of 320 CSS pixels or more, without overlapping the touch
   target of the zoom-in control, the zoom-out control or the Reset_Control.
7. WHILE the Expanded_View is open, IF a touch that begins on a node card ends within 500 ms and
   within 10 CSS pixels of its starting point, THEN THE Expanded_View SHALL treat that touch as a
   selection of that node card and SHALL leave its zoom and pan values unchanged.
8. WHILE the Expanded_View is open, IF a touch that begins on a node card moves more than 10 CSS
   pixels from its starting point, THEN THE Expanded_View SHALL pan the tree and SHALL NOT invoke the
   Tree_Chart's `onSelect` callback for that node card.
9. WHILE the Expanded_View is open on a touch device, THE Expanded_View SHALL size its width and
   height to the browser's currently visible viewport area, so that every control's touch target stays
   fully visible when browser chrome shows or hides.

### Requirement 5: Select a node from the Expanded_View

**User Story:** As an administrator, I want tapping a node in the expanded tree to record that
selection, so that the details I opened are the ones I see when I return to the page.

#### Acceptance Criteria

1. WHEN a user taps or clicks a Member_Node or a Vacant_Node card inside the Expanded_View, THE
   Expanded_View SHALL invoke the Tree_Chart's `onSelect` callback exactly once, within 100
   milliseconds of the activation, passing the same node object from the hierarchy that the card was
   drawn from — carrying `memberCode`, `fullName`, `status`, `leg` and `depth` for a Member_Node, or
   `leg`, `parentCode` and `depth` for a Vacant_Node.
2. WHEN the Expanded_View closes after one or more nodes were selected inside it, THE Host_Screen
   SHALL display in its details panel the details of the node from the most recent of those
   selections.
3. WHILE the Expanded_View is open and a node is selected, THE Expanded_View SHALL mark that node's
   card, and no more than that one card, with an outline at least 1 CSS pixel wider than the outline
   of an unselected card of the same kind and with a fill taken from a Palette_Token that differs
   from the fill of an unselected card of the same kind, so that the distinction does not rely on
   colour alone.
4. WHEN a user selects a node card inside the Expanded_View, THE Expanded_View SHALL remain open with
   its current zoom and pan values unchanged.
5. IF the Expanded_View closes with no node selected inside it, THEN THE Host_Screen SHALL leave its
   details panel showing the same content it showed immediately before the Expanded_View opened.
6. IF the hierarchy drawn in the Expanded_View changes while it is open so that the selected node is
   no longer present, THEN THE Expanded_View SHALL mark no node card as selected and SHALL remain
   open.

### Requirement 6: Node text reads as normal body text

**User Story:** As a member reading my tree, I want the member IDs and names in the tree to look like
ordinary text, so that the chart reads calmly instead of shouting.

#### Acceptance Criteria

1. WHEN a Member_Node is rendered, THE Tree_Chart SHALL draw the member code at a computed font
   weight within Normal_Weight, as reported by the browser's computed style for that text element.
2. WHEN a Member_Node is rendered, THE Tree_Chart SHALL draw the member name at a computed font
   weight of 400, as reported by the browser's computed style for that text element.
3. WHEN a Vacant_Node is rendered, THE Tree_Chart SHALL draw every Node_Label on that card — the
   "Open slot" wording and the leg wording — at a computed font weight within Normal_Weight.
4. THE Tree_Chart SHALL draw every Node_Label in a fill colour whose value equals the value of a
   Palette_Token, at a contrast ratio of at least 3:1 against the fill of the card the label sits on.
5. IF a stylesheet supplied by `react-d3-tree`, or a font weight inherited from an ancestor element,
   declares a font weight outside Normal_Weight for a Node_Label, THEN THE Tree_Chart SHALL still
   produce a computed font weight within Normal_Weight for that Node_Label once all stylesheets are
   applied.
6. THE Tree_Chart SHALL draw each Node_Label with the same computed font weight, fill colour and
   font family in the Inline_Chart and in the Expanded_View, at every zoom value in the range 0.2 to
   2 inclusive.
7. THE Tree_Chart SHALL draw every Node_Label with no stroke painted on the text — a computed stroke
   of none or a computed stroke width of 0 — so that glyph edges are not thickened beyond the weight
   of the face.
8. IF the loaded font family has no face at the weight requested for a Node_Label, THEN THE
   Tree_Chart SHALL render the nearest available lighter face and SHALL NOT render a
   browser-synthesised bold face.
9. THE Tree_Chart SHALL draw every Node_Label in the same computed font family as the Host_Screen's
   body text.

### Requirement 7: Node text fits inside its card

**User Story:** As an administrator, I want each node's text to sit fully inside its card, so that I
can read member IDs and names without them being cut off.

#### Acceptance Criteria

1. WHEN a Member_Node is rendered, THE Tree_Chart SHALL draw the member code and the member name so
   that each label's text bounding box sits inside the inner edge of that node's Node_Box border
   with a clearance of at least 6 units horizontally and at least 2 units vertically, measured in the
   Node_Box's own coordinate space (equivalently, at zoom 1), and so that the two bounding boxes do
   not overlap each other.
2. IF the rendered width of a member name exceeds the Node_Box width less twice the horizontal
   clearance, THEN THE Tree_Chart SHALL shorten the drawn name and append a single trailing ellipsis
   character, such that the rendered width of the shortened name including that ellipsis is no
   greater than that available width.
3. WHEN a Member_Node is rendered, THE Tree_Chart SHALL use the member's full, untruncated name
   together with the member code as the node's accessible name, whether or not the drawn name was
   shortened, so that a truncated card is still identifiable to a screen reader.
4. WHEN the Inline_Chart or the Expanded_View renders its initial view, or returns to that view
   through the Reset_Control, THE Tree_Chart SHALL place the root Node_Box, including its border and
   its Node_Labels, entirely within the Visible_Bounds with at least 8 CSS pixels between each outer
   edge of the root Node_Box and the nearest edge of the Visible_Bounds, at every container width
   from 320 CSS pixels upward.
5. WHEN a Vacant_Node is rendered, THE Tree_Chart SHALL draw every Node_Label inside the inner edge
   of that node's Node_Box border with the same horizontal and vertical clearances stated for a
   Member_Node.
6. IF a Member_Node's member name is absent, empty, or contains only whitespace, THEN THE Tree_Chart
   SHALL draw the member code as the node's only Node_Label.
7. IF a Member_Node's member name is absent, empty, or contains only whitespace, THEN THE Tree_Chart
   SHALL use the member code alone as the node's accessible name.

### Requirement 8: Both tree screens get the same behaviour

**User Story:** As a maintainer, I want one chart component to serve both tree screens, so that the
member tree and the admin network tree stay consistent.

#### Acceptance Criteria

1. WHEN either the Member_Tree_Screen or the Admin_Network_Screen mounts the Tree_Chart, THE
   Tree_Chart SHALL render the Expand_Control, open the same Expanded_View and apply the same
   Node_Label typography on both Host_Screens, without any Host_Screen-specific prop, flag or
   wrapper being required to enable them.
2. THE Tree_Chart SHALL require exactly two props, `data` and `onSelect`, and SHALL give every other
   prop it accepts a default value, so that a Host_Screen passing only `data` and `onSelect` renders
   the Inline_Chart, the Expand_Control and the Expanded_View without error.
3. WHEN a member whose status is `active` opens the Member_Tree_Screen and the downline hierarchy has
   loaded, THE Member_Tree_Screen SHALL mount the Tree_Chart with that hierarchy as the `data` prop.
4. THE Member_Tree_Screen and the Admin_Network_Screen SHALL load the Tree_Chart lazily, so that no
   `react-d3-tree` or d3 code is included in the initial bundle of either route and the Tree_Chart
   module is requested only after the route has rendered.
5. THE Tree_Chart and the Expanded_View SHALL take every colour they declare — node card fill, node
   card border, Node_Label fill, link stroke, control foreground and background, and the
   Expanded_View backdrop — from a Palette_Token, and SHALL declare no literal colour value for those
   properties.
6. IF the signed-in member's status is not `active`, THEN THE Member_Tree_Screen SHALL NOT mount the
   Tree_Chart, SHALL NOT request the Tree_Chart module, and SHALL display the locked explanation
   panel in the chart's place with no Expand_Control.
7. IF the lazily loaded Tree_Chart module fails to load, THEN THE Host_Screen SHALL display an error
   message indicating that the tree could not be loaded, SHALL offer a retry action that re-requests
   the module, and SHALL keep the remaining controls on the screen usable.

### Requirement 9: The Expanded_View behaves as a dialog

**User Story:** As a member using a keyboard or a screen reader, I want the expanded tree to announce
itself and contain my focus, so that I can use it and leave it predictably.

#### Acceptance Criteria

1. WHILE the Expanded_View is open, THE Expanded_View SHALL expose a dialog role, a modal
   designation, and a non-empty accessible name that includes the member code of the root
   Member_Node of the hierarchy it draws.
2. WHEN the Expanded_View opens, THE Expanded_View SHALL move keyboard focus to its close control
   within 500 ms of the Expanded_View becoming visible, and SHALL render a visible focus indicator
   on that control.
3. WHILE the Expanded_View is open, THE Expanded_View SHALL keep Tab and Shift+Tab focus movement
   within its own controls and node cards, such that Tab from the last focusable element moves focus
   to the first, Shift+Tab from the first focusable element moves focus to the last, and no element
   outside the Expanded_View receives focus.
4. WHILE the Expanded_View is open, THE Expanded_View SHALL render above every other element of the
   Host_Screen, such that no content outside the Expanded_View is visible within the browser
   viewport and no pointer event inside the viewport reaches an element outside the Expanded_View.
5. WHEN a user presses the Enter key or the Space key while keyboard focus is on a Member_Node or
   Vacant_Node card inside the Expanded_View, THE Expanded_View SHALL invoke the Tree_Chart's
   `onSelect` callback exactly once with that node and SHALL suppress the key's default browser
   behaviour so that the page behind does not scroll.
6. WHILE the Expanded_View is open, THE Expanded_View SHALL hide all Host_Screen content outside the
   Expanded_View from assistive technology, so that a screen reader's reading order contains only
   Expanded_View content.
7. IF keyboard focus moves to an element outside the Expanded_View while the Expanded_View is open,
   THEN THE Expanded_View SHALL return keyboard focus to its close control.
