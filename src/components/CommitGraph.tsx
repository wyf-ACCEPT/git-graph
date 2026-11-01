import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { GitCommit, WorkingTree } from '../../shared/git.schema'
import { computeGraphLayout, graphLinkColorLane } from '../../shared/graphLayout'
import { findHeadState } from '../../shared/gitActions'
import { fuzzyHighlight, type FuzzyHighlight } from '../../shared/fuzzy'
import { groupRefDecorations, type RefGroup } from '../../shared/refGroup'
import { CommitRefRow } from './RefPill'
import { formatCommitDate } from '../lib/commitDate'
import { UncommittedChangesRow } from './UncommittedChangesRow'
import { ROW_HEIGHT, GRAPH_LANE_GAP, GRAPH_NODE_COLUMN_X, graphColumnWidth, graphContentLeft } from './graphGeometry'
export { ROW_HEIGHT, GRAPH_NODE_COLUMN_X, graphColumnWidth, graphContentLeft } from './graphGeometry'

// The reusable commit-graph view: commits in, SVG + rows out. It owns no data
// fetching and no app chrome, so it can be lifted into another host
// (nightshift-ui) as-is. Rendering geometry and behaviour are the parity port
// of the mission-control-center prototype (git-graph/index.html @ 9f74265).

const NODE_RADIUS = 5
const HEAD_NODE_RADIUS = 6

// Distinct lane hues, cycled by lane index. The values live in the theme tokens
// (`--lane-*` in theme.css) so they retune per color theme — the dark set reads
// on the dark canvas, the light override keeps its contrast on white — the same
// way the SVG already reads `var(--color-canvas)` for node fills below.
const LANE_COUNT = 10
const laneColor = (laneIndex: number) => `var(--lane-${laneIndex % LANE_COUNT})`

const laneX = (lane: number) => GRAPH_NODE_COLUMN_X + lane * GRAPH_LANE_GAP
const baseRowY = (row: number) => row * ROW_HEIGHT + ROW_HEIGHT / 2

// Curve from a child node down to a parent node. When lanes differ, complete
// the horizontal shift inside the first row (a smooth elbow) then run straight
// down the parent's lane — so long edges never diagonally cross other columns.
// Takes explicit y for both ends so the caller can offset the rows below an
// inline commit-detail expansion without this geometry knowing about it — an
// edge that spans the expansion just runs its straight segment down the gap.
function edgePath(childLane: number, startY: number, parentLane: number, endY: number) {
  const startX = laneX(childLane)
  const endX = laneX(parentLane)
  if (childLane === parentLane) return `M${startX},${startY} L${endX},${endY}`
  const dip = Math.min(ROW_HEIGHT, endY - startY)
  const elbowY = startY + dip
  let path = `M${startX},${startY} C${startX},${startY + dip * 0.5} ${endX},${startY + dip * 0.5} ${endX},${elbowY}`
  if (elbowY < endY) path += ` L${endX},${endY}`
  return path
}

/** Matched-character highlighting (ADR-0019): matched runs render as <mark>. */
function FuzzySegments({ highlight }: { highlight: FuzzyHighlight }) {
  return (
    <>
      {highlight.segments.map((segment, segmentIndex) =>
        segment.matched ? (
          <mark key={segmentIndex}>{segment.text}</mark>
        ) : (
          <span key={segmentIndex}>{segment.text}</span>
        ),
      )}
    </>
  )
}

export type CommitGraphStats = {
  laneCount: number
  selectedLaneColor?: string | null
  /** Number of rows matching the search query; null when there is no query. */
  matchCount: number | null
}

/** What a row or pill hands the host when its context menu is asked for. */
export type CommitContextMenuRequest = {
  commit: GitCommit
  /** The commit's refs, grouped exactly as the row renders them. */
  refGroups: RefGroup[]
  /** The pill the menu was opened on, or null for the row itself. */
  focusedGroup: RefGroup | null
  /** Viewport coordinates to open at: the pointer, or beneath the row's content for the keyboard. */
  anchor: { x: number; y: number }
}

/** Shift+F10 and the dedicated context-menu key — the keyboard's right-click. */
const isContextMenuKey = (event: KeyboardEvent) =>
  event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)

export type CommitGraphProps = {
  /** Commits in topological order (children before all of their parents). */
  commits: GitCommit[]
  /**
   * The repository's remote names (`CommitLog.remotes`), which arrive on the
   * same payload as the commits. Ref decorations are grouped against them, so a
   * branch and the remotes that agree with it render as one pill.
   *
   * Required, not optional: an empty array has to mean "this repository has no
   * remotes", so there is no value that could stand for "the host did not say" —
   * a pill would otherwise have to guess, and a guessed remote is a sync claim
   * about a ref that may not exist.
   */
  remotes: string[]
  /** Fuzzy search query; matching rows highlight, the rest dim. */
  searchQuery?: string
  /** Reports derived numbers for host chrome (readouts). Pass a stable callback. */
  onStats?: (stats: CommitGraphStats) => void
  /** Hash of the highlighted row; null when nothing is selected. */
  selectedHash?: string | null
  /** Called when a row is activated by click or keyboard. */
  onSelectCommit?: (commit: GitCommit) => void
  /**
   * Detail to expand in-flow directly beneath the selected row (the app's
   * inline commit-detail view). When set and a row is selected, the graph
   * inserts it after that row and offsets the SVG geometry for every row below
   * so nodes and edges stay aligned. Null keeps the graph unbroken — the host
   * is showing the detail elsewhere (e.g. a docked sidebar), or nothing at all.
   */
  selectedDetail?: ReactNode
  /**
   * Opens the host's context menu (`GitActionMenu`) for a row or one of its ref
   * pills. When set, a right-click on a row or pill — or Shift+F10 / the
   * context-menu key on a focused row — asks for it, and the browser's own menu
   * is suppressed over exactly those targets, nowhere else. Absent → rows keep
   * the browser's menu.
   */
  onContextMenu?: (request: CommitContextMenuRequest) => void
  /** Double-click a non-current local branch; the host checks cleanliness before switching. */
  onCheckoutBranch?: (branchName: string) => void
  onCheckoutRemoteBranch?: (branchName: string) => void
  localBranchNames?: readonly string[]
  /** Optional working-tree row and graph node; never inserted into commit data. */
  workingTree?: WorkingTree | null
  workingHref?: string | null
  workingDetail?: ReactNode
  workingSelected?: boolean
  onOpenWorkingTree?: (() => void) | null
}

/** Real history plus an optional connected working-tree row above HEAD. */
export function CommitGraph({
  commits,
  remotes,
  searchQuery = '',
  onStats,
  selectedHash = null,
  onSelectCommit,
  selectedDetail = null,
  onContextMenu,
  onCheckoutBranch,
  onCheckoutRemoteBranch,
  localBranchNames,
  workingTree = null,
  workingHref = null,
  workingDetail = null,
  workingSelected = false,
  onOpenWorkingTree = null,
}: CommitGraphProps) {
  const headHash = useMemo(() => findHeadState(commits, remotes).hash, [commits, remotes])
  const headRow = headHash === null ? -1 : commits.findIndex(commit => commit.hash === headHash)
  const dirty = (workingTree?.files.length ?? 0) > 0
  const headCommit = headRow < 0 ? null : commits[headRow]!
  // Do not connect a newer working snapshot to a stale or absent graph HEAD.
  const connectWorkingTree = dirty && headCommit !== null && workingTree?.head != null &&
    (headCommit.fullHash || headCommit.hash).startsWith(workingTree.head)
  const layout = useMemo(() => computeGraphLayout(commits, { reserveLaneFor: connectWorkingTree ? headHash : null }), [commits, connectWorkingTree, headHash])
  const workingOffset = workingTree === null ? 0 : ROW_HEIGHT

  const rows = useMemo(
    () =>
      commits.map((commit) => {
        const subject = fuzzyHighlight(commit.subject, searchQuery)
        const hash = fuzzyHighlight(commit.hash, searchQuery)
        const author = fuzzyHighlight(commit.author, searchQuery)
        // One pill per ref identity, not per decoration: a branch and the
        // remotes pointing at the same commit are a single ref.
        const refGroups = groupRefDecorations(commit.refs, remotes)
        return {
          commit,
          subject,
          hash,
          author,
          date: formatCommitDate(commit.date),
          refGroups,
          matched: subject.matched || hash.matched || author.matched,
        }
      }),
    [commits, remotes, searchQuery],
  )

  const matchCount = searchQuery
    ? rows.reduce((count, row) => count + (row.matched ? 1 : 0), 0)
    : null

  const selectedLane = selectedHash === null ? undefined : layout.placements[commits.findIndex(commit => commit.hash === selectedHash)]?.lane
  const selectedLaneColor = selectedLane === undefined ? null : laneColor(selectedLane)
  useEffect(() => {
    onStats?.({ laneCount: layout.laneCount, matchCount, selectedLaneColor })
  }, [layout.laneCount, matchCount, selectedLaneColor, onStats])

  // Bring the first match into view when the query changes.
  const rowsContainerRef = useRef<HTMLDivElement>(null)
  const firstMatchRow = searchQuery ? rows.findIndex((row) => row.matched) : -1
  useEffect(() => {
    if (firstMatchRow < 0) return
    rowsContainerRef.current?.children[firstMatchRow]?.scrollIntoView({ block: 'center' })
  }, [searchQuery, firstMatchRow])

  // Keep the selected row reachable when selection moves from outside the list
  // (keyboard, or following a parent hash from the detail panel). `nearest`
  // means clicking a row that is already visible never scrolls the graph.
  const selectedRow = selectedHash === null ? -1 : commits.findIndex((commit) => commit.hash === selectedHash)
  useEffect(() => {
    if (selectedRow < 0) return
    rowsContainerRef.current?.children[selectedRow]?.scrollIntoView({ block: 'nearest' })
  }, [selectedRow])

  // The row after which the inline commit-detail view expands, and its measured
  // height. Everything below this row is pushed down by the DOM automatically;
  // the absolutely-positioned SVG is a separate layer, so it re-derives the same
  // offset from the measured height to keep nodes and edges aligned with rows.
  const workingDetailOpen = dirty && workingDetail !== null
  const hasInlineDetail = workingDetailOpen || (selectedDetail !== null && selectedRow >= 0)
  const detailAfterRow = selectedDetail !== null && selectedRow >= 0 ? selectedRow : -1
  const detailRef = useRef<HTMLDivElement>(null)
  const [detailHeight, setDetailHeight] = useState(0)
  useLayoutEffect(() => {
    const node = detailRef.current
    if (!hasInlineDetail || node === null) {
      setDetailHeight(0)
      return
    }
    const measure = () => setDetailHeight(node.offsetHeight)
    measure()
    // Re-measure as the detail grows and shrinks (a file diff expands inside it),
    // so the rows below track its height. Guarded for the test DOM, which has no
    // ResizeObserver — there the one-shot measure above is enough.
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [detailAfterRow, workingDetailOpen, hasInlineDetail])

  const rowY = (row: number) =>
    workingOffset + baseRowY(row) + (workingDetailOpen || (detailAfterRow >= 0 && row > detailAfterRow) ? detailHeight : 0)

  const graphWidth = graphColumnWidth(layout.laneCount)
  const totalHeight = workingOffset + commits.length * ROW_HEIGHT + (hasInlineDetail ? detailHeight : 0)

  return (
    <div className="relative">
      <svg
        className="pointer-events-none absolute top-0 left-0 z-10"
        width={graphWidth}
        height={totalHeight}
        aria-hidden="true"
      >
        {layout.links.map((link, linkIndex) => (
          <path
            key={linkIndex}
            d={edgePath(link.childLane, rowY(link.childRow), link.parentLane, rowY(link.parentRow))}
            fill="none"
            stroke={laneColor(graphLinkColorLane(link, commits))}
            strokeWidth={2}
          />
        ))}
        {connectWorkingTree && <path data-working-tree-edge="true"
          d={edgePath(0, ROW_HEIGHT / 2, layout.placements[headRow]!.lane, rowY(headRow))}
          fill="none" stroke="var(--color-dim)" strokeWidth={2} strokeLinecap="round" />}
        {dirty && <circle data-working-tree-node="true" cx={GRAPH_NODE_COLUMN_X} cy={ROW_HEIGHT / 2}
          r={NODE_RADIUS} fill="var(--color-canvas)" stroke="var(--color-dim)" strokeWidth={2} />}
        {commits.map((commit, row) => {
          const lane = layout.placements[row]!.lane
          const isHead = commit.hash === headHash
          return (
            <circle
              key={commit.hash}
              cx={laneX(lane)}
              cy={rowY(row)}
              r={isHead ? HEAD_NODE_RADIUS : NODE_RADIUS}
              fill={isHead ? 'var(--color-canvas)' : laneColor(lane)}
              stroke={isHead ? laneColor(lane) : 'var(--color-canvas)'}
              strokeWidth={isHead ? 2.5 : 1.5}
            />
          )
        })}
      </svg>

      {workingTree !== null && <UncommittedChangesRow working={workingTree}
        contentLeft={graphContentLeft(layout.laneCount)} href={workingHref} onOpen={onOpenWorkingTree}
        showMarker={!dirty} selected={workingSelected} />}
      {workingDetailOpen && <div ref={detailRef} style={{ paddingLeft: graphWidth }}>{workingDetail}</div>}
      <div ref={rowsContainerRef} className="relative">
        {/* One wrapper per row keeps children[row] stable for scrollIntoView even
            when the inline detail is inserted after the selected row. */}
        {rows.map(({ commit, subject, hash, author, date, refGroups, matched }, row) => (
          <div key={`${commit.hash}-${row}`}>
            <button
              type="button"
              aria-current={commit.hash === selectedHash ? 'true' : undefined}
              aria-keyshortcuts={onContextMenu ? 'Shift+F10' : undefined}
              className={`flex w-full cursor-pointer items-center gap-2 pr-4 text-left whitespace-nowrap hover:bg-rowhover ${
                commit.hash === selectedHash ? 'bg-rowselected' : ''
              } ${searchQuery && !matched ? 'opacity-25 hover:opacity-60' : ''}`}
              style={{ height: ROW_HEIGHT, paddingLeft: graphContentLeft(layout.laneCount) }}
              onClick={() => onSelectCommit?.(commit)}
              onContextMenu={
                onContextMenu &&
                ((event) => {
                  event.preventDefault()
                  onContextMenu({
                    commit,
                    refGroups,
                    focusedGroup: null,
                    anchor: { x: event.clientX, y: event.clientY },
                  })
                })
              }
              onKeyDown={
                onContextMenu &&
                ((event) => {
                  if (!isContextMenuKey(event)) return
                  // Handled here so the browser's own menu never opens as well.
                  event.preventDefault()
                  const bounds = event.currentTarget.getBoundingClientRect()
                  onContextMenu({
                    commit,
                    refGroups,
                    focusedGroup: null,
                    anchor: { x: bounds.left + graphContentLeft(layout.laneCount), y: bounds.bottom },
                  })
                })
              }
            >
              {/* The row's refs as one cluster — ring and pills, arranged once
                  in CommitRefRow rather than re-placed per surface (ADR-0027). */}
              <CommitRefRow
                groups={refGroups}
                onCheckoutBranch={onCheckoutBranch}
                onCheckoutRemoteBranch={onCheckoutRemoteBranch}
                localBranchNames={localBranchNames}
                laneColor={laneColor(layout.placements[row]!.lane)}
                onRefContextMenu={
                  onContextMenu &&
                  ((group, event) =>
                    onContextMenu({
                      commit,
                      refGroups,
                      focusedGroup: group,
                      anchor: { x: event.clientX, y: event.clientY },
                    }))
                }
              />
              <span className="min-w-0 flex-1 truncate">
                <FuzzySegments highlight={subject} />
              </span>
              <span className="shrink-0 font-mono text-[11.5px] text-faint">
                <span className="text-dim">
                  <FuzzySegments highlight={hash} />
                </span>
                <span className="mx-1.5 opacity-40">·</span>
                <FuzzySegments highlight={author} />
                <span className="mx-1.5 opacity-40">·</span>
                <time dateTime={commit.date || undefined} title={date.title}>{date.text}</time>
              </span>
            </button>
            {/* Inline commit detail, expanded in-flow beneath its row. Indented
                clear of the graph gutter so a branch line that spans the
                expansion still runs cleanly down beside it. */}
            {row === detailAfterRow && (
              <div ref={detailRef} style={{ paddingLeft: graphWidth }}>
                {selectedDetail}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
