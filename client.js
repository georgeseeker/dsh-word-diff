/**
 * Word-level diff — browser half.
 *
 * Takes over the `changes-review` tab type (the right-Sidebar review of one
 * turn's changed files) and renders it with intra-line highlighting: a removed
 * word inside a red line gets a deeper red, an inserted word inside a green
 * line gets a brighter green, the way Claude Code and VS Code show a word diff.
 *
 * How the takeover works: the sidebar tab registry keeps one `builtin` and one
 * `extension` registration per kind, and the extension is the one in force, so
 * registering the same kind and address globs from this external package routes
 * every changed-files review to our body. Uninstalling the plugin hands the tab
 * back to the shipped implementation.
 *
 * The comparison itself is read from the Host's own routes — the same
 * `api/changes.summary` / `api/changes.diff` records the shipped view reads —
 * so no Host-side work is involved and nothing about what counts as a change
 * changes.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-word-diff',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    /** Locale namespace this plugin owns. */
    const NS = 'word-diff'
    /** The tab kind we take over. */
    const KIND = 'changes-review'
    /** Resource-address prefix of a turn's review tab. */
    const ADDRESS_PREFIX = 'dsh-resource://changes-review/session/'
    /** Host route serving one turn's change summary. */
    const SUMMARY_ROUTE = 'api/changes.summary'
    /** Host route serving one listed file's comparison. */
    const DIFF_ROUTE = 'api/changes.diff'
    /** Lines drawn per comparison before the remainder is cut off. */
    const MAX_ROWS = 4000
    /** Ceiling on the token matrix one line pair may build. */
    const MAX_MATRIX = 250000
    const GROUPED = new Intl.NumberFormat('en-US')

    const zh = {
      title: '第 {turn} 轮改动',
      select: '选择文件',
      wrap: '自动换行',
      nowrap: '不换行',
      split: '并排对比',
      unified: '统一视图',
      inline: '逐词高亮',
      inlineOff: '只按整行高亮',
      loading: '加载中…',
      missing: '这一轮的改动记录已不可用',
      error: '读取对比失败',
      retry: '重试',
      binary: '二进制文件，无法显示改动',
      oversized: '文件过大，无法显示改动',
      created: '本轮新建的文件',
      deletedFile: '本轮删除的文件',
      deletedHint: '这个路径在回合结束时已不存在（删除、改名或移动都会这样记录）',
      renamed: '本轮重命名：{from} → {to}',
      unchanged: '两侧内容相同',
      coarse: '逐行对比超时，按整体替换显示',
      truncated: '只显示前 {count} 行',
      added: '+{count}',
      deleted: '-{count}',
      binaryShort: '二进制',
      oversizedShort: '过大',
    }

    const en = {
      title: 'Turn {turn} changes',
      select: 'Select file',
      wrap: 'Wrap lines',
      nowrap: 'No wrap',
      split: 'Side by side',
      unified: 'Unified',
      inline: 'Word highlights',
      inlineOff: 'Line highlights only',
      loading: 'Loading…',
      missing: 'This turn’s change record is no longer available',
      error: 'Could not read this comparison',
      retry: 'Retry',
      binary: 'Binary file; changes cannot be shown',
      oversized: 'File too large; changes cannot be shown',
      created: 'Created in this turn',
      deletedFile: 'Deleted in this turn',
      deletedHint: 'This path no longer exists at the end of the turn (a deletion, a rename, or a move all look like this)',
      renamed: 'Renamed in this turn: {from} → {to}',
      unchanged: 'Both sides hold the same lines',
      coarse: 'Line comparison timed out; shown as a whole-file replacement',
      truncated: 'Showing the first {count} lines',
      added: '+{count}',
      deleted: '-{count}',
      binaryShort: 'binary',
      oversizedShort: 'too large',
    }

    // ── address and routes ────────────────────────────────────────────────────

    /**
     * Read a review address back into coordinates.
     * @param {unknown} address - a resource address.
     * @returns {{sessionId: string, seq: number, turn: number} | undefined} the coordinates.
     */
    function parseAddress(address) {
      if (typeof address !== 'string' || !address.startsWith(ADDRESS_PREFIX)) return undefined
      const parts = address.slice(ADDRESS_PREFIX.length).split('/')
      if (parts.length !== 3) return undefined
      const [rawSession, seq, turn] = parts
      if (rawSession === '' || !/^\d+$/.test(seq) || !/^[1-9]\d*$/.test(turn)) return undefined
      try {
        return { sessionId: decodeURIComponent(rawSession), seq: Number(seq), turn: Number(turn) }
      } catch {
        return undefined
      }
    }

    /** @returns {string} the summary route for one announced turn. */
    function summaryUrl(sessionId, seq) {
      return SUMMARY_ROUTE + '?' + new URLSearchParams({ sessionId, seq: String(seq) })
    }

    /** @returns {string} the comparison route for one listed file. */
    function diffUrl(sessionId, seq, index) {
      return DIFF_ROUTE + '?' + new URLSearchParams({ sessionId, seq: String(seq), index: String(index) })
    }

    function isRecord(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    function isSummary(value) {
      if (!isRecord(value)) return false
      const { turn, cwd, files, total, added, deleted } = value
      return Number.isSafeInteger(turn) && typeof cwd === 'string'
        && Number.isSafeInteger(total) && Number.isSafeInteger(added) && Number.isSafeInteger(deleted)
        && Array.isArray(files) && files.every(file => isRecord(file)
          && typeof file.path === 'string' && typeof file.display === 'string')
    }

    function isDiff(value) {
      if (!isRecord(value)) return false
      if (value.kind === 'binary' || value.kind === 'oversized') return true
      if (value.kind !== 'text') return false
      return Array.isArray(value.hunks) && value.hunks.every(hunk => isRecord(hunk)
        && Array.isArray(hunk.lines) && hunk.lines.every(line => typeof line === 'string'))
    }

    /** A read settles within this budget, so a stalled request can never leave the view loading. */
    const READ_TIMEOUT_MS = 15000

    /**
     * Read one authenticated Host record.
     * @param {string} url - a document-relative route.
     * @param {AbortSignal} signal - cancelled when the coordinates change.
     * @param {(value: unknown) => boolean} decode - shape check for the served JSON.
     * @returns {Promise<unknown | 'missing' | 'error'>} the record, or the state to show.
     */
    async function readJson(url, signal, decode) {
      const budget = typeof AbortSignal.timeout === 'function' && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
        : signal
      try {
        const response = await fetch(url, { signal: budget })
        if (response.status === 404) return 'missing'
        if (!response.ok) return 'error'
        const value = await response.json()
        return decode(value) ? value : 'error'
      } catch {
        return 'error'
      }
    }

    // ── word diff ─────────────────────────────────────────────────────────────

    /**
     * Split a line into comparison tokens: each CJK character, each word, each
     * whitespace run, and each remaining punctuation mark.
     * @param {string} text - one line of source.
     * @returns {string[]} the tokens in order.
     */
    function tokenize(text) {
      const tokens = []
      const pattern = /[\u3400-\u9fff\u3040-\u30ff\uf900-\ufaff]|[\p{L}\p{N}_$]+|\s+|[\s\S]/gu
      let match
      while ((match = pattern.exec(text)) !== null) tokens.push(match[0])
      return tokens
    }

    /**
     * Longest-common-subsequence edit script over two token arrays.
     * @param {string[]} left - tokens of the old line's changed span.
     * @param {string[]} right - tokens of the new line's changed span.
     * @returns {{kind: 'same' | 'del' | 'add', token: string}[]} the script.
     */
    function lcsOps(left, right) {
      const n = left.length
      const m = right.length
      const width = m + 1
      const table = new Uint32Array((n + 1) * width)
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          table[i * width + j] = left[i] === right[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
        }
      }
      const ops = []
      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (left[i] === right[j]) {
          ops.push({ kind: 'same', token: left[i] })
          i += 1
          j += 1
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
          ops.push({ kind: 'del', token: left[i] })
          i += 1
        } else {
          ops.push({ kind: 'add', token: right[j] })
          j += 1
        }
      }
      while (i < n) { ops.push({ kind: 'del', token: left[i] }); i += 1 }
      while (j < m) { ops.push({ kind: 'add', token: right[j] }); j += 1 }
      return ops
    }

    /**
     * Coalesce an edit script into drawn runs for one side.
     * @param {{kind: string, token: string}[]} ops - the edit script.
     * @param {'left' | 'right'} side - which line is being drawn.
     * @returns {{text: string, changed: boolean}[]} the runs.
     */
    function runsOf(ops, side) {
      const runs = []
      const push = (text, changed) => {
        if (text === '') return
        const last = runs[runs.length - 1]
        if (last !== undefined && last.changed === changed) last.text += text
        else runs.push({ text, changed })
      }
      for (const op of ops) {
        if (op.kind === 'same') push(op.token, false)
        else if (side === 'left' ? op.kind === 'del' : op.kind === 'add') push(op.token, true)
      }
      return runs
    }

    /** Separators that carry no word, so folding them into a change costs the reader nothing. */
    const SEPARATOR_RUN = /^[\s\p{P}]*$/u

    /**
     * Fold the separators between two changes into them, so a rewritten passage draws
     * as a few long marks instead of one mark per word. Only a run holding no word and
     * sitting between two changes is folded; every word between two changes stays plain,
     * which keeps separate edits separate.
     * @param {{text: string, changed: boolean}[]} runs - one side's raw runs.
     * @returns {{text: string, changed: boolean}[]} the runs to draw.
     */
    function coalesceRuns(runs) {
      const merged = []
      const push = (text, changed) => {
        if (text === '') return
        const last = merged[merged.length - 1]
        if (last !== undefined && last.changed === changed) last.text += text
        else merged.push({ text, changed })
      }
      for (const run of runs) push(run.text, run.changed)
      const drawn = []
      for (let at = 0; at < merged.length; at += 1) {
        const run = merged[at]
        const between = at > 0 && at < merged.length - 1
        const fold = !run.changed && between && SEPARATOR_RUN.test(run.text)
          && merged[at - 1].changed && merged[at + 1].changed
        const last = drawn[drawn.length - 1]
        if (last !== undefined && last.changed === (fold || run.changed)) last.text += run.text
        else drawn.push({ text: run.text, changed: fold || run.changed })
      }
      return drawn
    }

    /**
     * Mark what changed inside one paired deletion and addition.
     * @param {string} leftText - the removed line, without its sign.
     * @param {string} rightText - the added line, without its sign.
     * @returns {{left: {text: string, changed: boolean}[], right: {text: string, changed: boolean}[]}} both sides.
     */
    function wordDiff(leftText, rightText) {
      const left = tokenize(leftText)
      const right = tokenize(rightText)
      let prefix = 0
      while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
      let suffix = 0
      while (suffix < left.length - prefix && suffix < right.length - prefix
        && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1
      const leftMiddle = left.slice(prefix, left.length - suffix)
      const rightMiddle = right.slice(prefix, right.length - suffix)
      const leftRuns = []
      const rightRuns = []
      if (prefix > 0) {
        leftRuns.push({ text: left.slice(0, prefix).join(''), changed: false })
        rightRuns.push({ text: right.slice(0, prefix).join(''), changed: false })
      }
      if (leftMiddle.length === 0 && rightMiddle.length === 0) {
        // The two lines tokenize identically; the line backgrounds already say so.
      } else if (leftMiddle.length === 0 || rightMiddle.length === 0
        || leftMiddle.length * rightMiddle.length > MAX_MATRIX) {
        if (leftMiddle.length > 0) leftRuns.push({ text: leftMiddle.join(''), changed: true })
        if (rightMiddle.length > 0) rightRuns.push({ text: rightMiddle.join(''), changed: true })
      } else {
        const ops = lcsOps(leftMiddle, rightMiddle)
        leftRuns.push(...runsOf(ops, 'left'))
        rightRuns.push(...runsOf(ops, 'right'))
      }
      if (suffix > 0) {
        leftRuns.push({ text: left.slice(left.length - suffix).join(''), changed: false })
        rightRuns.push({ text: right.slice(right.length - suffix).join(''), changed: false })
      }
      return { left: leftRuns, right: rightRuns }
    }

    // ── hunk model ────────────────────────────────────────────────────────────

    /**
     * Similarity at or above which a removal and an addition are the same line rewritten.
     *
     * A lower bar was once kept for sentences rewritten in place, which keep only a
     * fraction of their words. It turned out to pair paragraphs that merely share a
     * topic: a 500-character paragraph replaced by an 876-character one scored 0.245,
     * cleared that bar, and was drawn as an edit of the paragraph it replaced. The bar
     * is the whole rule now, and a line below it keeps only its line background.
     */
    const MIN_PAIR_SIMILARITY = 0.25
    /**
     * Share of a line the marks may cover before it is drawn as a plain replacement.
     * Past this the marks repaint the line and say nothing the background does not.
     */
    const MAX_MARK_RATIO = 0.85
    /** Largest removal/add run aligned by score; longer runs pair by position instead. */
    const MAX_ALIGN_ROWS = 40

    /**
     * Token overlap of two lines, used to decide which removal an addition rewrote.
     * @param {string} leftText - the removed line.
     * @param {string} rightText - the added line.
     * @returns {number} twice the shared prefix–suffix-agnostic token count over their
     *   total length.
     */
    function similarity(leftText, rightText) {
      // Whitespace is ignored here: every indented line shares it, and it would
      // otherwise score two unrelated lines as half identical.
      const left = tokenize(leftText).filter(token => token.trim() !== '')
      const right = tokenize(rightText).filter(token => token.trim() !== '')
      if (left.length === 0 && right.length === 0) return 1
      if (left.length === 0 || right.length === 0) return 0
      const width = right.length + 1
      const table = new Uint16Array((left.length + 1) * width)
      for (let i = left.length - 1; i >= 0; i -= 1) {
        for (let j = right.length - 1; j >= 0; j -= 1) {
          table[i * width + j] = left[i] === right[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
        }
      }
      return (2 * table[0]) / (left.length + right.length)
    }

    /**
     * Align one run of removals with one run of additions, in order, so that the
     * summed line similarity is largest — git's pairing heuristic. Lines with no
     * good counterpart stay unpaired and keep only their line background.
     * @param {number[]} dels - removal row indexes, ascending.
     * @param {number[]} adds - addition row indexes, ascending.
     * @param {ReturnType<typeof hunkRows>} rows - the hunk's rows.
     * @returns {[number, number][]} removal row → addition row pairs, ascending.
     */
    function alignRun(dels, adds, rows) {
      const n = dels.length
      const m = adds.length
      const pairs = []
      if (n === 0 || m === 0) return pairs
      if (n > MAX_ALIGN_ROWS || m > MAX_ALIGN_ROWS) {
        for (let k = 0; k < Math.min(n, m); k += 1) pairs.push([dels[k], adds[k]])
        return pairs
      }
      const score = []
      for (let i = 0; i < n; i += 1) {
        const row = []
        for (let j = 0; j < m; j += 1) row.push(similarity(rows[dels[i]].text, rows[adds[j]].text))
        score.push(row)
      }
      const best = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          best[i][j] = Math.max(score[i][j] + best[i + 1][j + 1], best[i + 1][j], best[i][j + 1])
        }
      }
      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (best[i][j] === score[i][j] + best[i + 1][j + 1]) {
          if (score[i][j] >= MIN_PAIR_SIMILARITY) pairs.push([dels[i], adds[j]])
          i += 1
          j += 1
        } else if (best[i][j] === best[i + 1][j]) i += 1
        else j += 1
      }
      return pairs
    }

    /**
     * Number a hunk's lines: context lines count on both sides, deletions on the
     * old side, additions on the new side.
     * @param {object} hunk - a served hunk.
     * @returns {{kind: 'add' | 'del' | 'context', old?: number, new?: number, text: string}[]} the rows.
     */
    function hunkRows(hunk) {
      let oldNo = Number(hunk.oldStart) || 0
      let newNo = Number(hunk.newStart) || 0
      return hunk.lines.map((line) => {
        const text = line.slice(1)
        switch (line[0]) {
          case '+': return { kind: 'add', old: undefined, new: newNo++, text }
          case '-': return { kind: 'del', old: oldNo++, new: undefined, text }
          default: return { kind: 'context', old: oldNo++, new: newNo++, text }
        }
      })
    }

    /**
     * Pair each run of removals with the additions that replaced it, then diff the
     * paired lines word by word. Pairing follows git's heuristic: removals and
     * additions are aligned in order so that the total token overlap is largest,
     * which keeps an inserted line from being compared against the wrong removal.
     * @param {ReturnType<typeof hunkRows>} rows - one hunk's rows.
     * @returns {Map<number, number>} removal row index → addition row index.
     */
    function pairRows(rows) {
      const pairing = new Map()
      let at = 0
      while (at < rows.length) {
        if (rows[at].kind === 'context') { at += 1; continue }
        const dels = []
        const adds = []
        while (at < rows.length && rows[at].kind !== 'context') {
          if (rows[at].kind === 'del') dels.push(at)
          else adds.push(at)
          at += 1
        }
        for (const pair of alignRun(dels, adds, rows)) pairing.set(pair[0], pair[1])
      }
      return pairing
    }

    /**
     * Mark what changed inside every paired line.
     *
     * The pairing path, kept for a block too large to align as one character stream.
     * Only a rewrite is marked: a line that was purely added or purely deleted has
     * no counterpart, so it keeps nothing but its line background. A pair whose
     * marks would cover most of both lines is dropped as well — at that point the
     * line is effectively replaced wholesale and full highlighting reads as noise.
     * The coverage that decides this is the raw edit script's; the drawn runs then
     * fold the separators between changes so a rewritten passage reads as a few long
     * marks rather than one mark per word.
     * @param {ReturnType<typeof hunkRows>} rows - one hunk's rows.
     * @param {Iterable<[number, number]>} pairing - removal row → addition row.
     * @returns {(undefined | {text: string, changed: boolean}[])[]} runs per row index.
     */
    function annotatePairs(rows, pairing) {
      const runs = new Array(rows.length)
      for (const [del, add] of pairing) {
        const diff = wordDiff(rows[del].text, rows[add].text)
        if (markedRatio(rows[del].text, diff.left) > MAX_MARK_RATIO) continue
        if (markedRatio(rows[add].text, diff.right) > MAX_MARK_RATIO) continue
        runs[del] = coalesceRuns(diff.left)
        runs[add] = coalesceRuns(diff.right)
      }
      return runs
    }

    /**
     * The share of a line the marks would cover.
     * @param {string} text - the line without its sign.
     * @param {{text: string, changed: boolean}[]} runs - its runs.
     * @returns {number} 0..1.
     */
    function markedRatio(text, runs) {
      if (runs === undefined || text.length === 0) return 0
      let marked = 0
      for (const run of runs) if (run.changed) marked += run.text.length
      return marked / text.length
    }

    // ── block-wide character alignment ────────────────────────────────────────

    /** Characters a block may hold before it is drawn line by line instead of aligned. */
    const MAX_BLOCK_CHARS = 200_000
    /**
     * Character pairs the table pass may fill before the Myers pass takes over.
     *
     * The table is O(n*m) in time and memory whatever the change looks like, but on a
     * short slice it favours consecutive matches over a merely longest one, which reads
     * better. Myers is O(n+m) in memory and O((n+m)*d) in time, so it is what carries
     * the large blocks — and the same split VS Code makes.
     */
    const SMALL_BLOCK_CHARS = 500
    /** Lane visits one Myers pass may spend before it leaves the rest of the block unaligned. */
    const MAX_MYERS_WORK = 2_000_000
    /** Nesting of the divide-and-conquer pass; deeper is treated as a failure. */
    const MAX_MYERS_DEPTH = 64
    /** Equal characters two changes may leave between them before they draw as one. */
    const MAX_MATCH_GAP = 2
    /**
     * Marks one row may carry before the row is drawn line by line instead.
     *
     * A paragraph rewritten sentence by sentence produces dozens of small marks that
     * say less than the line background does, so past this many the whole block keeps
     * only its backgrounds. The count is per row, and one row over the line drops the
     * block: a pair with marks on one side and none on the other reads as a mistake.
     */
    const MAX_MARKS_PER_ROW = 12
    /** Characters a one-sided change may slide while the text it produces stays the same. */
    const MAX_SHIFT_CHARS = 100

    // How good a boundary is to put a change on, as VS Code ranks them: between two
    // word characters is the worst place, beside a space is fine, beside a comma is
    // best, and the ends of the text are fine too.
    const CATEGORY_LOWER = 0
    const CATEGORY_UPPER = 1
    const CATEGORY_NUMBER = 2
    const CATEGORY_END = 3
    const CATEGORY_OTHER = 4
    const CATEGORY_SEPARATOR = 5
    const CATEGORY_SPACE = 6
    const CATEGORY_CR = 7
    const CATEGORY_LF = 8
    const CATEGORY_SCORE = [0, 0, 0, 10, 2, 30, 3, 10, 10]

    /**
     * The kind of character a boundary sits next to.
     * @param {number} code - a UTF-16 code unit, or -1 past either end.
     * @returns {number} one of the CATEGORY_ constants.
     */
    function categoryOf(code) {
      if (code === 10) return CATEGORY_LF
      if (code === 13) return CATEGORY_CR
      if (code === 32 || code === 9) return CATEGORY_SPACE
      if (code >= 97 && code <= 122) return CATEGORY_LOWER
      if (code >= 65 && code <= 90) return CATEGORY_UPPER
      if (code >= 48 && code <= 57) return CATEGORY_NUMBER
      if (code === -1) return CATEGORY_END
      if (code === 44 || code === 59) return CATEGORY_SEPARATOR
      return CATEGORY_OTHER
    }

    /**
     * How good a position is to end a change on.
     * @param {string} text - the stream the position belongs to.
     * @param {number} at - a position between two characters.
     * @returns {number} the score, larger being a better place to cut.
     */
    function boundaryScore(text, at) {
      const previous = categoryOf(at > 0 ? text.charCodeAt(at - 1) : -1)
      const next = categoryOf(at < text.length ? text.charCodeAt(at) : -1)
      if (previous === CATEGORY_CR && next === CATEGORY_LF) return 0
      if (previous === CATEGORY_LF) return 150
      let score = 0
      if (previous !== next) {
        score += 10
        if (previous === CATEGORY_LOWER && next === CATEGORY_UPPER) score += 1
      }
      return score + CATEGORY_SCORE[previous] + CATEGORY_SCORE[next]
    }

    /**
     * Slide a one-sided change to the best boundary it can reach.
     *
     * An insertion or a deletion that sits among repeated characters can be stated at
     * several positions and still produce the same text. The alignment picks one
     * arbitrarily, which can leave a mark in the middle of a word; among the positions
     * that say the same thing, this keeps the one a reader would have chosen.
     * @param {string} left - the removed stream.
     * @param {string} right - the added stream.
     * @param {[[number, number], [number, number]]} gap - the change on both sides.
     * @param {[number, number, number, number]} bounds - how far each side may move.
     * @returns {[[number, number], [number, number]]} the change, possibly slid.
     */
    function shiftChange(left, right, gap, bounds) {
      const insertion = gap[0][0] === gap[0][1]
      const deletion = gap[1][0] === gap[1][1]
      if (insertion === deletion) return gap
      const text = insertion ? right : left
      const start = insertion ? gap[1][0] : gap[0][0]
      const end = insertion ? gap[1][1] : gap[0][1]
      const textLow = insertion ? bounds[2] : bounds[0]
      const textHigh = insertion ? bounds[3] : bounds[1]
      const pointLow = insertion ? bounds[0] : bounds[2]
      const pointHigh = insertion ? bounds[1] : bounds[3]
      const point = insertion ? gap[0][0] : gap[1][0]
      let back = 0
      while (back < MAX_SHIFT_CHARS && start - back - 1 >= textLow && end - back - 1 >= textLow
        && point - back - 1 >= pointLow
        && text.charCodeAt(start - back - 1) === text.charCodeAt(end - back - 1)) back += 1
      let forward = 0
      while (forward < MAX_SHIFT_CHARS && end + forward < textHigh && point + forward < pointHigh
        && text.charCodeAt(start + forward) === text.charCodeAt(end + forward)) forward += 1
      if (back === 0 && forward === 0) return gap
      let best = 0
      let bestScore = -1
      for (let delta = -back; delta <= forward; delta += 1) {
        const score = insertion
          ? boundaryScore(left, gap[0][0] + delta)
            + boundaryScore(right, gap[1][0] + delta)
            + boundaryScore(right, gap[1][1] + delta)
          : boundaryScore(left, gap[0][0] + delta)
            + boundaryScore(left, gap[0][1] + delta)
            + boundaryScore(right, gap[1][0] + delta)
        if (score > bestScore) {
          bestScore = score
          best = delta
        }
      }
      return [
        [gap[0][0] + best, gap[0][1] + best],
        [gap[1][0] + best, gap[1][1] + best],
      ]
    }

    /**
     * Whether one character can sit inside a word.
     *
     * ASCII letters and digits only, as VS Code decides it: a word therefore never
     * crosses a line break, and Chinese is never a word — every character stands alone.
     * @param {number} code - a UTF-16 code unit.
     * @returns {boolean} whether it may sit inside a word.
     */
    function isWordCode(code) {
      return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    }

    /**
     * The common runs of two streams, from a filled table.
     * @param {string} left - the removed rows, joined with newlines.
     * @param {string} right - the added rows, joined with newlines.
     * @returns {{left: number, right: number, length: number}[]} the common runs.
     */
    function commonRunsByTable(left, right) {
      const length = left.length
      const width = right.length + 1
      const table = new Uint32Array((length + 1) * width)
      for (let i = length - 1; i >= 0; i -= 1) {
        const code = left.charCodeAt(i)
        const row = i * width
        const next = row + width
        for (let j = right.length - 1; j >= 0; j -= 1) {
          table[row + j] = code === right.charCodeAt(j)
            ? table[next + j + 1] + 1
            : (table[next + j] >= table[row + j + 1] ? table[next + j] : table[row + j + 1])
        }
      }
      const runs = []
      let i = 0
      let j = 0
      let open
      while (i < length && j < right.length) {
        if (left.charCodeAt(i) === right.charCodeAt(j)) {
          if (open === undefined) {
            open = { left: i, right: j, length: 0 }
            runs.push(open)
          }
          open.length += 1
          i += 1
          j += 1
          continue
        }
        open = undefined
        if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1
        else j += 1
      }
      return runs
    }

    /**
     * Where the shortest edit path crosses the middle of a slice.
     *
     * Myers walks one diagonal per edit distance and never fills a matrix: a diagonal
     * name `k` is `x - y`, and the furthest it reaches is kept for each `k`. A forward
     * sweep and a backward sweep are advanced in lock-step, so the two meet in the
     * middle after `d` steps instead of after `n*m` cells.
     * @param {string} left - the removed stream.
     * @param {string} right - the added stream.
     * @param {number} lf - first left character of the slice.
     * @param {number} lt - one past its last left character.
     * @param {number} rf - first right character of the slice.
     * @param {number} rt - one past its last right character.
     * @param {{left: number}} budget - lane visits still allowed; spent in place.
     * @returns {{x: number, y: number} | undefined} the meeting point, absolute.
     */
    function myersSplit(left, right, lf, lt, rf, rt, budget) {
      const width = lt - lf
      const height = rt - rf
      const span = (width + height + 1) >> 1
      const offset = span + 1
      const size = 2 * span + 3
      const forward = new Int32Array(size).fill(-1)
      const backward = new Int32Array(size).fill(-1)
      forward[offset + 1] = 0
      backward[offset + 1] = 0
      const delta = width - height
      const odd = (delta & 1) !== 0
      let forwardStart = 0
      let forwardEnd = 0
      let backwardStart = 0
      let backwardEnd = 0
      for (let distance = 0; distance < span; distance += 1) {
        for (let lane = -distance + forwardStart; lane <= distance - forwardEnd; lane += 2) {
          const at = offset + lane
          let x = (lane === -distance || (lane !== distance && forward[at - 1] < forward[at + 1]))
            ? forward[at + 1]
            : forward[at - 1] + 1
          let y = x - lane
          while (x < width && y < height && left.charCodeAt(lf + x) === right.charCodeAt(rf + y)) {
            x += 1
            y += 1
          }
          forward[at] = x
          budget.left -= 1
          if (x > width) forwardEnd += 2
          else if (y > height) forwardStart += 2
          else if (odd) {
            const mirror = offset + delta - lane
            if (mirror >= 0 && mirror < size && backward[mirror] !== -1) {
              if (x >= width - backward[mirror]) return { x: lf + x, y: rf + y }
            }
          }
        }
        for (let lane = -distance + backwardStart; lane <= distance - backwardEnd; lane += 2) {
          const at = offset + lane
          let x = (lane === -distance || (lane !== distance && backward[at - 1] < backward[at + 1]))
            ? backward[at + 1]
            : backward[at - 1] + 1
          let y = x - lane
          while (x < width && y < height
            && left.charCodeAt(lt - x - 1) === right.charCodeAt(rt - y - 1)) {
            x += 1
            y += 1
          }
          backward[at] = x
          budget.left -= 1
          if (x > width) backwardEnd += 2
          else if (y > height) backwardStart += 2
          else if (!odd) {
            const mirror = offset + delta - lane
            if (mirror >= 0 && mirror < size && forward[mirror] !== -1) {
              const x1 = forward[mirror]
              if (x1 >= width - x) return { x: lf + x1, y: rf + x1 - delta + lane }
            }
          }
        }
        if (budget.left <= 0) return undefined
      }
      return undefined
    }

    /**
     * Common runs of a slice, by trimming the equal ends and splitting the middle.
     * @param {string} left - the removed stream.
     * @param {string} right - the added stream.
     * @param {number} lf - first left character of the slice.
     * @param {number} lt - one past its last left character.
     * @param {number} rf - first right character of the slice.
     * @param {number} rt - one past its last right character.
     * @param {{left: number, right: number, length: number}[]} runs - filled in order.
     * @param {{left: number}} budget - lane visits still allowed; spent in place.
     * @param {number} depth - nesting so far.
     */
    function myersRuns(left, right, lf, lt, rf, rt, runs, budget, depth) {
      const startLeft = lf
      const startRight = rf
      while (lf < lt && rf < rt && left.charCodeAt(lf) === right.charCodeAt(rf)) {
        lf += 1
        rf += 1
      }
      if (lf > startLeft) runs.push({ left: startLeft, right: startRight, length: lf - startLeft })
      let suffix = 0
      while (lf < lt && rf < rt && left.charCodeAt(lt - 1) === right.charCodeAt(rt - 1)) {
        lt -= 1
        rt -= 1
        suffix += 1
      }
      if (lf < lt && rf < rt && depth < MAX_MYERS_DEPTH && budget.left > 0) {
        const split = myersSplit(left, right, lf, lt, rf, rt, budget)
        if (split !== undefined
          && (split.x > lf || split.y > rf) && (split.x < lt || split.y < rt)) {
          myersRuns(left, right, lf, split.x, rf, split.y, runs, budget, depth + 1)
          myersRuns(left, right, split.x, lt, split.y, rt, runs, budget, depth + 1)
        }
      }
      if (suffix > 0) runs.push({ left: lt, right: rt, length: suffix })
    }

    /**
     * The runs of characters two streams share, in order.
     *
     * Both sides of a change are aligned as one stream instead of line by line, so text
     * that only moved — a reordered argument list, a wrapped sentence — is recognised as
     * the same text and is not marked twice. Short blocks use the table, which favours
     * consecutive matches; long ones use Myers, whose memory does not grow with the block.
     * @param {string} left - the removed rows, joined with newlines.
     * @param {string} right - the added rows, joined with newlines.
     * @returns {{left: number, right: number, length: number}[]} the common runs.
     */
    function commonRuns(left, right) {
      if (left.length + right.length < SMALL_BLOCK_CHARS) return commonRunsByTable(left, right)
      const runs = []
      const budget = { left: MAX_MYERS_WORK }
      myersRuns(left, right, 0, left.length, 0, right.length, runs, budget, 0)
      return runs
    }

    /**
     * Widen one span to whole words where it cuts them.
     * @param {string} text - one side's stream.
     * @param {[number, number]} span - the change.
     * @returns {[number, number]} the span, widened to word edges when it cut a word.
     */
    function wordSpan(text, span) {
      let start = span[0]
      let end = span[1]
      if (start > 0 && start < text.length
        && isWordCode(text.charCodeAt(start - 1)) && isWordCode(text.charCodeAt(start))) {
        while (start > 0 && isWordCode(text.charCodeAt(start - 1))) start -= 1
      }
      if (end > 0 && end < text.length
        && isWordCode(text.charCodeAt(end - 1)) && isWordCode(text.charCodeAt(end))) {
        while (end < text.length && isWordCode(text.charCodeAt(end))) end += 1
      }
      return [start, end]
    }

    /**
     * Widen a change to the words it cuts, so no mark ever starts or ends inside a word.
     *
     * Half a word reads as a typo in the highlighter, and the character alignment
     * produces those often: when the same letters occur elsewhere in the block, a word
     * can be left with one unclaimed character in the middle and be drawn as if that
     * letter alone had changed. Widening says what happened — the word changed — rather
     * than pointing at a letter that did not.
     * @param {string} left - the removed stream.
     * @param {string} right - the added stream.
     * @param {[number, number]} leftSpan - the change on the removed side.
     * @param {[number, number]} rightSpan - the change on the added side.
     * @returns {[[number, number], [number, number]]} the change to draw.
     */
    function growChange(left, right, leftSpan, rightSpan) {
      return [wordSpan(left, leftSpan), wordSpan(right, rightSpan)]
    }

    /**
     * Cut one side's changed spans into per-row cuts.
     * @param {ReturnType<typeof hunkRows>} rows - the hunk's rows.
     * @param {number[]} indexes - this side's row indexes, ascending.
     * @param {[number, number][]} spans - the side's changes, in stream coordinates.
     * @param {Set<number>} allowed - rows that have a counterpart, so may carry marks.
     * @returns {{index: number, text: string, cuts: [number, number][]}[]} the rows that carry marks.
     */
    function rowCuts(rows, indexes, spans, allowed) {
      const out = []
      let offset = 0
      for (const index of indexes) {
        const text = rows[index].text
        const cuts = []
        for (const span of spans) {
          const from = Math.max(span[0], offset)
          const to = Math.min(span[1], offset + text.length)
          if (to > from) cuts.push([from - offset, to - offset])
        }
        offset += text.length + 1
        if (cuts.length === 0 || text.length === 0 || !allowed.has(index)) continue
        cuts.sort((first, second) => first[0] - second[0])
        const merged = []
        for (const cut of cuts) {
          const last = merged[merged.length - 1]
          if (last !== undefined && cut[0] <= last[1] + MAX_MATCH_GAP) last[1] = Math.max(last[1], cut[1])
          else merged.push([cut[0], cut[1]])
        }
        out.push({ index, text, cuts: merged })
      }
      return out
    }

    /**
     * Turn per-row cuts into runs, dropping a row the marks would repaint.
     * @param {{index: number, text: string, cuts: [number, number][]}[]} rowCuts - the cuts to draw.
     * @returns {{index: number, runs: {text: string, changed: boolean}[]}[]} the rows to draw.
     */
    function buildRuns(rowCuts) {
      const out = []
      for (const { index, text, cuts } of rowCuts) {
        let marked = 0
        for (const cut of cuts) marked += cut[1] - cut[0]
        if (marked / text.length > MAX_MARK_RATIO) continue
        const drawn = []
        let at = 0
        for (const cut of cuts) {
          if (cut[0] > at) drawn.push({ text: text.slice(at, cut[0]), changed: false })
          drawn.push({ text: text.slice(cut[0], cut[1]), changed: true })
          at = cut[1]
        }
        if (at < text.length) drawn.push({ text: text.slice(at), changed: false })
        out.push({ index, runs: coalesceRuns(drawn) })
      }
      return out
    }

    /**
     * The marks a row's runs would draw.
     * @param {{text: string, changed: boolean}[]} runs - one row's runs.
     * @returns {number} how many marks they hold.
     */
    function markCount(runs) {
      let count = 0
      for (const run of runs) if (run.changed) count += 1
      return count
    }

    /**
     * Mark one block of removed and added rows as a single character alignment.
     * @param {ReturnType<typeof hunkRows>} rows - the hunk's rows.
     * @param {number[]} dels - the block's removal row indexes.
     * @param {number[]} adds - the block's addition row indexes.
     * @param {(undefined | {text: string, changed: boolean}[])[]} runs - filled per row.
     */
    function annotateBlock(rows, dels, adds, allowed, runs) {
      const leftText = dels.map(index => rows[index].text).join('\n')
      const rightText = adds.map(index => rows[index].text).join('\n')
      if (leftText === '' || rightText === '') return
      if (leftText.length + rightText.length > MAX_BLOCK_CHARS) {
        const fallback = annotatePairs(rows, alignRun(dels, adds, rows))
        for (let at = 0; at < rows.length; at += 1) if (fallback[at] !== undefined) runs[at] = fallback[at]
        return
      }
      const common = commonRuns(leftText, rightText)
      const gaps = []
      let leftAt = 0
      let rightAt = 0
      for (const run of common) {
        if (run.left > leftAt || run.right > rightAt) gaps.push([[leftAt, run.left], [rightAt, run.right]])
        leftAt = run.left + run.length
        rightAt = run.right + run.length
      }
      if (leftAt < leftText.length || rightAt < rightText.length) {
        gaps.push([[leftAt, leftText.length], [rightAt, rightText.length]])
      }
      const leftSpans = []
      const rightSpans = []
      for (let at = 0; at < gaps.length; at += 1) {
        const before = at > 0 ? gaps[at - 1] : undefined
        const after = at + 1 < gaps.length ? gaps[at + 1] : undefined
        const bounds = [
          before === undefined ? 0 : before[0][1],
          after === undefined ? leftText.length : after[0][0],
          before === undefined ? 0 : before[1][1],
          after === undefined ? rightText.length : after[1][0],
        ]
        const shifted = shiftChange(leftText, rightText, gaps[at], bounds)
        const grown = growChange(leftText, rightText, shifted[0], shifted[1])
        leftSpans.push(grown[0])
        rightSpans.push(grown[1])
      }
      const leftCuts = rowCuts(rows, dels, leftSpans, allowed)
      const rightCuts = rowCuts(rows, adds, rightSpans, allowed)
      const leftRuns = buildRuns(leftCuts)
      const rightRuns = buildRuns(rightCuts)
      for (const row of leftRuns) if (markCount(row.runs) > MAX_MARKS_PER_ROW) return
      for (const row of rightRuns) if (markCount(row.runs) > MAX_MARKS_PER_ROW) return
      for (const row of leftRuns) runs[row.index] = row.runs
      for (const row of rightRuns) runs[row.index] = row.runs
    }

    /**
     * Mark every block of one hunk.
     *
     * A block is a run of removals and additions between context lines. Both sides are
     * aligned as one character stream, so a row is not matched against a single
     * counterpart row — text that moved is recognised as the same text.
     * @param {ReturnType<typeof hunkRows>} rows - one hunk's rows.
     * @param {Map<number, number>} pairing - removal row → addition row.
     * @returns {(undefined | {text: string, changed: boolean}[])[]} runs per row index.
     */
    function annotateBlocks(rows, pairing) {
      const allowed = new Set(pairing.keys())
      for (const add of pairing.values()) allowed.add(add)
      const runs = new Array(rows.length)
      let at = 0
      while (at < rows.length) {
        if (rows[at].kind === 'context') {
          at += 1
          continue
        }
        const dels = []
        const adds = []
        while (at < rows.length && rows[at].kind !== 'context') {
          if (rows[at].kind === 'del') dels.push(at)
          else adds.push(at)
          at += 1
        }
        if (dels.length === 0 || adds.length === 0) continue
        annotateBlock(rows, dels, adds, allowed, runs)
      }
      return runs
    }

    /**
     * Pair a hunk's rows for the side-by-side view, keeping both sides' order.
     * @param {ReturnType<typeof hunkRows>} rows - one hunk's rows.
     * @param {(undefined | {text: string, changed: boolean}[])[]} runs - per-row runs.
     * @param {Map<number, number>} pairing - removal row → addition row.
     * @returns {{left?: object, right?: object}[]} the paired rows.
     */
    function splitRows(rows, runs, pairing) {
      const consumed = new Set(pairing.values())
      const out = []
      for (let at = 0; at < rows.length; at += 1) {
        const row = rows[at]
        if (row.kind === 'context') {
          out.push({
            left: { no: row.old, text: row.text, kind: 'context', runs: undefined },
            right: { no: row.new, text: row.text, kind: 'context', runs: undefined },
          })
        } else if (row.kind === 'del') {
          const add = pairing.get(at)
          const inserted = add === undefined ? undefined : rows[add]
          out.push({
            left: { no: row.old, text: row.text, kind: 'del', runs: runs[at] },
            right: inserted === undefined ? undefined : { no: inserted.new, text: inserted.text, kind: 'add', runs: runs[add] },
          })
        } else if (!consumed.has(at)) {
          out.push({ right: { no: row.new, text: row.text, kind: 'add', runs: runs[at] } })
        }
      }
      return out
    }

    /** @returns {string} the `@@` header of one hunk. */
    function hunkHeader(hunk) {
      return '@@ -' + hunk.oldStart + ',' + hunk.oldLines + ' +' + hunk.newStart + ',' + hunk.newLines + ' @@'
    }

    /**
     * Build everything one comparison draws, cutting the tail past {@link MAX_ROWS}.
     * @param {object} diff - a served text comparison.
     * @param {boolean} inline - whether word-level runs are wanted.
     * @returns {{hunks: object[], truncated: boolean}} the model.
     */
    function buildModel(diff, inline) {
      let budget = MAX_ROWS
      let truncated = false
      const hunks = []
      for (const hunk of diff.hunks) {
        if (budget <= 0) { truncated = true; break }
        const limited = hunk.lines.length <= budget ? hunk : { ...hunk, lines: hunk.lines.slice(0, budget) }
        budget -= limited.lines.length
        const rows = hunkRows(limited)
        const pairing = pairRows(rows)
        const runs = inline ? annotateBlocks(rows, pairing) : new Array(rows.length)
        hunks.push({
          header: hunkHeader(limited),
          rows,
          runs,
          pairing,
          split: splitRows(rows, runs, pairing),
        })
      }
      if (!truncated) truncated = hunks.length < diff.hunks.length
      return { hunks, truncated }
    }

    // ── rebuilding a degenerate comparison ────────────────────────────────────

    /** Context lines drawn around each rebuilt change, as the shipped comparison uses. */
    const CONTEXT_LINES = 3
    /** Lines one rebuilt comparison may hold; past this the served view stands as-is. */
    const MAX_REBUILD_LINES = 20000
    /** Line-matrix cells the rebuild may build before it anchors on unique lines instead. */
    const MAX_LINE_MATRIX = 4_000_000
    /** Remaining recursion depth for anchored segment diffing. */
    const MAX_ANCHOR_DEPTH = 6

    /**
     * Longest run of candidate matches that keeps the right side ascending.
     * @param {[number, number][]} pairs - candidate (left, right) indexes, ascending on the left.
     * @returns {[number, number][]} the pairs to anchor on.
     */
    function increasingPairs(pairs) {
      const tails = []
      const tailAt = []
      const previous = new Array(pairs.length).fill(-1)
      for (let at = 0; at < pairs.length; at += 1) {
        const value = pairs[at][1]
        let low = 0
        let high = tails.length
        while (low < high) {
          const middle = (low + high) >> 1
          if (tails[middle] < value) low = middle + 1
          else high = middle
        }
        tails[low] = value
        tailAt[low] = at
        previous[at] = low > 0 ? tailAt[low - 1] : -1
      }
      const kept = []
      let at = tails.length === 0 ? -1 : tailAt[tails.length - 1]
      while (at >= 0) {
        kept.push(pairs[at])
        at = previous[at]
      }
      return kept.reverse()
    }

    /**
     * Line-level edit script: an LCS while its matrix stays affordable, and
     * unique-line anchoring on the segments between anchors once it does not.
     * @param {string[]} left - the old lines.
     * @param {string[]} right - the new lines.
     * @param {number} depth - remaining anchoring depth.
     * @returns {{kind: 'same' | 'del' | 'add', token: string}[]} the script.
     */
    function lineOps(left, right, depth = MAX_ANCHOR_DEPTH) {
      if (left.length === 0) return right.map(token => ({ kind: 'add', token }))
      if (right.length === 0) return left.map(token => ({ kind: 'del', token }))
      if (left.length * right.length <= MAX_LINE_MATRIX) return lcsOps(left, right)
      const replaceAll = () => [
        ...left.map(token => ({ kind: 'del', token })),
        ...right.map(token => ({ kind: 'add', token })),
      ]
      if (depth === 0) return replaceAll()
      const leftCount = new Map()
      const rightCount = new Map()
      for (const line of left) leftCount.set(line, (leftCount.get(line) ?? 0) + 1)
      for (const line of right) rightCount.set(line, (rightCount.get(line) ?? 0) + 1)
      const rightAt = new Map()
      for (let at = 0; at < right.length; at += 1) {
        if (rightCount.get(right[at]) === 1) rightAt.set(right[at], at)
      }
      const candidates = []
      for (let at = 0; at < left.length; at += 1) {
        if (leftCount.get(left[at]) !== 1) continue
        const match = rightAt.get(left[at])
        if (match !== undefined) candidates.push([at, match])
      }
      const anchors = increasingPairs(candidates)
      if (anchors.length === 0) return replaceAll()
      const ops = []
      let leftAt = 0
      let rightAt2 = 0
      for (const [anchorLeft, anchorRight] of anchors) {
        ops.push(...lineOps(left.slice(leftAt, anchorLeft), right.slice(rightAt2, anchorRight), depth - 1))
        ops.push({ kind: 'same', token: left[anchorLeft] })
        leftAt = anchorLeft + 1
        rightAt2 = anchorRight + 1
      }
      ops.push(...lineOps(left.slice(leftAt), right.slice(rightAt2), depth - 1))
      return ops
    }

    /**
     * Group a line script into numbered hunks with context around each change.
     * @param {{kind: string, token: string}[]} ops - the line script.
     * @returns {{oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[]}[]} the hunks.
     */
    function hunksFromOps(ops) {
      let oldNo = 1
      let newNo = 1
      const rows = []
      const oldBefore = []
      const newBefore = []
      for (const op of ops) {
        oldBefore.push(oldNo - 1)
        newBefore.push(newNo - 1)
        if (op.kind === 'same') { rows.push({ sign: ' ', text: op.token }); oldNo += 1; newNo += 1 }
        else if (op.kind === 'del') { rows.push({ sign: '-', text: op.token }); oldNo += 1 }
        else { rows.push({ sign: '+', text: op.token }); newNo += 1 }
      }
      const changed = []
      for (let at = 0; at < rows.length; at += 1) if (rows[at].sign !== ' ') changed.push(at)
      if (changed.length === 0) return []
      const groups = []
      let from = changed[0]
      let to = changed[0]
      for (const at of changed.slice(1)) {
        if (at - to <= CONTEXT_LINES * 2) to = at
        else { groups.push([from, to]); from = at; to = at }
      }
      groups.push([from, to])
      return groups.map(([start, end]) => {
        const first = Math.max(0, start - CONTEXT_LINES)
        const last = Math.min(rows.length - 1, end + CONTEXT_LINES)
        const body = rows.slice(first, last + 1)
        return {
          oldStart: oldBefore[first] + 1,
          oldLines: body.filter(row => row.sign !== '+').length,
          newStart: newBefore[first] + 1,
          newLines: body.filter(row => row.sign !== '-').length,
          lines: body.map(row => row.sign + row.text),
        }
      })
    }

    /**
     * Whether a served comparison replaced every line without any context, which
     * is what a line-ending-only difference or a timed-out line comparison looks
     * like. Both hide the real edits behind a whole-file replacement.
     * @param {object} diff - a served text comparison.
     * @returns {boolean} whether the plugin should rebuild the comparison.
     */
    function isDegenerate(diff) {
      if (diff.kind !== 'text' || diff.hunks.length !== 1) return false
      const lines = diff.hunks[0].lines
      if (lines.length < 2 || lines.length > MAX_REBUILD_LINES) return false
      let dels = 0
      let adds = 0
      for (const line of lines) {
        if (line.startsWith('-')) dels += 1
        else if (line.startsWith('+')) adds += 1
        else return false
      }
      return dels > 0 && adds > 0
    }

    /**
     * Rebuild a degenerate comparison from the two sides it carries, comparing
     * line by line with the line terminator ignored, so a file that only changed
     * its line endings — or whose Host comparison timed out — shows its real
     * edits instead of the whole file deleted and re-added.
     * @param {object} diff - the degenerate served comparison.
     * @returns {object} the comparison to draw, carrying its own change totals.
     */
    function rebuildComparison(diff) {
      const withoutCr = text => (text.endsWith('\r') ? text.slice(0, -1) : text)
      const left = []
      const right = []
      for (const line of diff.hunks[0].lines) {
        const text = withoutCr(line.slice(1))
        if (line.startsWith('-')) left.push(text)
        else if (line.startsWith('+')) right.push(text)
        else { left.push(text); right.push(text) }
      }
      const ops = lineOps(left, right)
      let added = 0
      let deleted = 0
      for (const op of ops) {
        if (op.kind === 'add') added += 1
        else if (op.kind === 'del') deleted += 1
      }
      return { ...diff, hunks: hunksFromOps(ops), coarse: false, added, deleted }
    }

    // ── recovering a rename the Host recorded as a deletion ───────────────────

    /**
     * Share of two line lists that still lines up in order, 0..1. A renamed file
     * keeps nearly all of its lines, so this separates it from a turn that simply
     * created an unrelated file.
     */
    const RENAME_MIN_SIMILARITY = 0.5
    /** Comparisons read while looking for the file a deletion was renamed to. */
    const MAX_RENAME_CANDIDATES = 2

    /**
     * The lines one side of a served comparison carries, without their sign.
     * @param {object[]} hunks - a served text comparison's hunks.
     * @param {'-' | '+'} sign - which side to keep.
     * @returns {string[]} that side's lines, in order.
     */
    function sideLines(hunks, sign) {
      const lines = []
      for (const hunk of hunks) {
        for (const line of hunk.lines) if (line[0] === sign) lines.push(line.slice(1))
      }
      return lines
    }

    /**
     * How much of two line lists still lines up in order.
     * @param {string[]} left - one side's lines.
     * @param {string[]} right - the other side's lines.
     * @returns {number} 0..1, the aligned share of the two lists.
     */
    function lineSimilarity(left, right) {
      if (left.length === 0 && right.length === 0) return 1
      if (left.length === 0 || right.length === 0) return 0
      let same = 0
      for (const op of lineOps(left, right)) if (op.kind === 'same') same += 1
      return (2 * same) / (left.length + right.length)
    }

    /**
     * Draw one path's disappearance as the rename its counterpart shows it to be:
     * the removed file's lines against the lines of the file created in the same
     * turn, through the same hunk pipeline every other comparison uses.
     * @param {string[]} beforeLines - the removed path's lines.
     * @param {{path: string, display: string, lines: string[]}} partner - the created file.
     * @returns {{diff: object, added: number, deleted: number}} the comparison and its totals.
     */
    function renameComparison(beforeLines, partner) {
      const ops = lineOps(beforeLines, partner.lines)
      let added = 0
      let deleted = 0
      for (const op of ops) {
        if (op.kind === 'add') added += 1
        else if (op.kind === 'del') deleted += 1
      }
      return {
        diff: {
          kind: 'text',
          path: partner.path,
          display: partner.display,
          before: true,
          after: true,
          coarse: false,
          hunks: hunksFromOps(ops),
        },
        added,
        deleted,
      }
    }

    // ── drawing ───────────────────────────────────────────────────────────────

    /** @returns {string | object[]} the text of one row, with marked runs when it has any. */
    function rowText(text, runs, kind) {
      if (runs === undefined || runs.length === 0) return text
      return runs.map((run, at) => (run.changed
        ? h('span', {
          key: at,
          className: kind === 'add' ? 'wd-mark wd-mark-add' : 'wd-mark wd-mark-del',
          'data-wd-mark': kind,
        }, run.text)
        : run.text))
    }

    function signOf(kind) {
      return kind === 'add' ? '+' : kind === 'del' ? '-' : ' '
    }

    /**
     * The last segment of a slash-separated display path.
     * @param {string} path - a summary `display` value.
     * @returns {string} its last segment, i.e. the file name.
     */
    function basenameOf(path) {
      const at = path.lastIndexOf('/')
      return at < 0 ? path : path.slice(at + 1)
    }

    function Status({ text, children }) {
      return h('p', { className: 'wd-status', role: 'status' }, h('span', null, text), children)
    }

    function Counts({ file, t, counts }) {
      if (file.binary === true) return h('span', { className: 'wd-count wd-count-quiet' }, t('binaryShort'))
      if (file.oversized === true) return h('span', { className: 'wd-count wd-count-quiet' }, t('oversizedShort'))
      const added = counts === undefined || counts.added === undefined ? file.added : counts.added
      const deleted = counts === undefined || counts.deleted === undefined ? file.deleted : counts.deleted
      return h(React.Fragment, null,
        h('span', { className: 'wd-count wd-count-add' }, t('added', { count: GROUPED.format(added ?? 0) })),
        h('span', { className: 'wd-count wd-count-del' }, t('deleted', { count: GROUPED.format(deleted ?? 0) })))
    }

    /** The glyph inside a header tool: one 15px stroke drawing that inherits the button's colour. */
    function ToolIcon({ kind }) {
      const common = {
        viewBox: '0 0 16 16',
        className: 'wd-glyph wd-glyph-' + kind,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
      }
      if (kind === 'split') {
        return h('svg', common,
          h('rect', { x: 1.9, y: 2.4, width: 12.2, height: 11.2, rx: 1.8 }),
          h('path', { d: 'M8 2.4v11.2' }))
      }
      if (kind === 'unified') {
        return h('svg', common,
          h('rect', { x: 1.9, y: 2.4, width: 12.2, height: 11.2, rx: 1.8 }),
          h('path', { d: 'M1.9 8h12.2' }))
      }
      if (kind === 'wrap') {
        return h('svg', common,
          h('path', { d: 'M2.4 4.2h11.2M2.4 7.8h8a2.1 2.1 0 0 1 0 4.2H7.6' }),
          h('path', { d: 'M9.2 10.2 7.3 12l1.9 1.9' }))
      }
      if (kind === 'nowrap') {
        return h('svg', common,
          h('path', { d: 'M2.4 4.2h11.2M2.4 7.8h11.2M2.4 11.4h7.4' }))
      }
      // 'inline': a highlighted word inside a line.
      return h('svg', common,
        h('rect', { x: 1.9, y: 3.1, width: 12.2, height: 9.8, rx: 1.8 }),
        h('rect', { x: 5.2, y: 6.6, width: 5.6, height: 2.8, rx: 0.9, fill: 'currentColor', stroke: 'none' }))
    }

    function ToolButton({ pressed, label, icon, onClick, testId }) {
      return h('button', {
        type: 'button',
        className: 'wd-tool',
        'aria-pressed': pressed,
        'aria-label': label,
        title: label,
        'data-wd-tool': testId,
        onClick,
      }, h(ToolIcon, { kind: icon }))
    }

    /**
     * Draw one comparison.
     * @param {object} props - the comparison, the layout choices, and an optional lead note.
     * @returns {import('react').ReactNode} the comparison.
     */
    function DiffView({ diff, split, wrap, inline, lead, t }) {
      const model = useMemo(() => (diff.kind === 'text' ? buildModel(diff, inline) : undefined), [diff, inline])
      if (diff.kind === 'binary') return h(Status, { text: t('binary') })
      if (diff.kind === 'oversized') return h(Status, { text: t('oversized') })
      const note = !diff.before ? 'created' : !diff.after ? 'deletedFile' : model.hunks.length === 0 ? 'unchanged' : undefined
      const children = []
      if (lead !== undefined) children.push(lead)
      if (note !== undefined) {
        children.push(h('p', { key: 'note', className: 'wd-note', 'data-wd-note': note }, t(note)))
      }
      // A path that is gone at turn end is all the Host can report: the file may
      // have been deleted, renamed, or moved by a command the recorder cannot see.
      if (note === 'deletedFile') {
        children.push(h('p', { key: 'deleted-hint', className: 'wd-note', 'data-wd-note': 'deletedHint' }, t('deletedHint')))
      }
      if (diff.coarse === true) {
        children.push(h('p', { key: 'coarse', className: 'wd-note' }, t('coarse')))
      }
      if (model.truncated) {
        children.push(h('p', { key: 'truncated', className: 'wd-note' }, t('truncated', { count: String(MAX_ROWS) })))
      }
      const body = h('div', {
        key: 'body',
        className: 'wd-body' + (wrap ? ' wd-wrap' : ''),
        'data-wd-view': split ? 'split' : 'unified',
      }, model.hunks.map((hunk, position) => h('section', { key: position, className: 'wd-hunk' },
        h('div', { className: 'wd-hunk-header' }, hunk.header),
        split
          ? hunk.split.map((row, at) => h('div', {
            key: at,
            className: 'wd-split-line',
            'data-wd-line': row.left?.kind === 'del' ? 'del' : row.right?.kind === 'add' ? 'add' : 'context',
          },
          h('span', {
            className: 'wd-cell' + (row.left === undefined ? ' wd-empty' : row.left.kind === 'del' ? ' wd-del' : ' wd-context'),
          },
          h('span', { className: 'wd-number' }, row.left?.no ?? ''),
          h('span', { className: 'wd-text' }, rowText(row.left?.text ?? '', row.left?.runs, 'del'))),
          h('span', {
            className: 'wd-cell' + (row.right === undefined ? ' wd-empty' : row.right.kind === 'add' ? ' wd-add' : ' wd-context'),
          },
          h('span', { className: 'wd-number' }, row.right?.no ?? ''),
          h('span', { className: 'wd-text' }, rowText(row.right?.text ?? '', row.right?.runs, 'add')))))
          : hunk.rows.map((row, at) => h('div', {
            key: at,
            className: 'wd-line wd-' + row.kind,
            'data-wd-line': row.kind,
          },
          h('span', { className: 'wd-number' }, row.old ?? ''),
          h('span', { className: 'wd-number' }, row.new ?? ''),
          h('span', { className: 'wd-sign' }, signOf(row.kind)),
          h('span', { className: 'wd-text' }, rowText(row.text, hunk.runs[at], row.kind)))))))
      children.push(body)
      return h('div', { className: 'wd-diff' }, children)
    }

    const CSS = `
.wd-root { display: flex; flex-direction: column; box-sizing: border-box; width: 100%; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); }
.wd-header { display: flex; flex: 0 0 auto; gap: 8px; align-items: center; box-sizing: border-box; min-height: 38px; padding: 0 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.wd-selector-label { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wd-select { flex: 1 1 auto; min-width: 0; max-width: 420px; height: 24px; padding: 0 6px; font: inherit; font-size: 12px; color: inherit; background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 6px; }
.wd-counts { display: inline-flex; gap: 6px; flex: 0 0 auto; font: var(--dsw-font-xs-13, inherit); font-variant-numeric: tabular-nums; }
.wd-count-add { color: rgb(1, 162, 65); }
.wd-count-del { color: rgb(186, 39, 35); }
.wd-count-quiet { color: var(--dsw-alias-label-tertiary); }
.wd-tools { display: inline-flex; flex: 0 0 auto; gap: 2px; align-items: center; margin-left: auto; }
.wd-tool { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.wd-tool svg { display: block; width: 15px; height: 15px; }
.wd-tool:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.wd-tool[aria-pressed='true'] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.wd-retry-button { height: 24px; padding: 0 10px; font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 6px; cursor: pointer; }
.wd-status { margin: 0; padding: 16px; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.wd-note { margin: 0; padding: 4px 16px 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.wd-diff { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }
.wd-body { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; overflow: auto; padding: 8px 0 16px; font: var(--dsw-font-markdown-code-block); font-size: 12px; line-height: 22px; }
/* Only the unwrapped unified view sizes its track to the longest line so it scrolls sideways. Wrapping must drop that track, or the column stays as wide as the longest line and pre-wrap never has a narrow enough box to wrap into. */
.wd-body[data-wd-view='unified']:not(.wd-wrap) { display: grid; grid-template-columns: minmax(max-content, 100%); align-content: start; }
.wd-hunk { margin-bottom: 8px; }
.wd-hunk-header { padding: 4px 16px; color: var(--dsw-alias-label-tertiary); white-space: pre; }
.wd-line { display: grid; grid-template-columns: 3.5em 3.5em 1.2em minmax(0, 1fr); box-sizing: border-box; min-height: 22px; line-height: 22px; white-space: pre; }
.wd-split-line { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); min-height: 22px; line-height: 22px; white-space: pre; }
.wd-cell { display: grid; grid-template-columns: 3.5em minmax(0, 1fr); box-sizing: border-box; min-width: 0; }
.wd-cell + .wd-cell { border-left: 0.5px solid var(--dsw-alias-border-l2); }
.wd-number { padding-right: 8px; color: var(--dsw-alias-label-tertiary); text-align: right; user-select: none; }
.wd-sign { text-align: center; user-select: none; }
.wd-text { padding-right: 16px; }
.wd-wrap .wd-line, .wd-wrap .wd-split-line { white-space: pre-wrap; }
.wd-wrap .wd-text { overflow-wrap: anywhere; }
/* Unwrapped side-by-side clips each column's long lines so they never run under the peer column. */
.wd-body[data-wd-view='split']:not(.wd-wrap) .wd-cell { overflow: hidden; }
.wd-body[data-wd-view='split']:not(.wd-wrap) .wd-text { overflow: hidden; text-overflow: ellipsis; }
.wd-add { --wd-gutter: var(--dsw-alias-file-diff-added-gutter); --wd-marker: var(--dsw-alias-file-diff-added-marker); background: var(--dsw-alias-file-diff-added-bg); }
.wd-del { --wd-gutter: var(--dsw-alias-file-diff-deleted-gutter); --wd-marker: var(--dsw-alias-file-diff-deleted-marker); background: var(--dsw-alias-file-diff-deleted-bg); }
.wd-add .wd-number, .wd-del .wd-number { background: var(--wd-gutter, transparent); color: var(--wd-marker, var(--dsw-alias-label-tertiary)); }
.wd-add .wd-sign, .wd-del .wd-sign { color: var(--wd-marker, var(--dsw-alias-label-tertiary)); }
.wd-add .wd-number:first-child, .wd-del .wd-number:first-child { box-shadow: inset 3px 0 0 var(--wd-marker, transparent); }
.wd-context .wd-text { color: var(--dsw-alias-label-secondary); }
.wd-empty { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 50%, transparent); }
.wd-mark { border-radius: 2px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.wd-mark-add { background: color-mix(in srgb, var(--dsw-alias-file-diff-added-marker) 28%, transparent); }
.wd-mark-del { background: color-mix(in srgb, var(--dsw-alias-file-diff-deleted-marker) 28%, transparent); }
.wd-retry { padding: 8px 16px 0; }
`

    // ── remembered view ───────────────────────────────────────────────────────

    /** Where the two layout toggles are remembered across reviews and reloads. */
    const PREFS_KEY = 'dsh-word-diff:view'

    /**
     * Read the remembered layout, falling back to unified and unwrapped.
     * @returns {{split: boolean, wrap: boolean}} the remembered toggles.
     */
    function readViewPrefs() {
      try {
        const raw = window.localStorage.getItem(PREFS_KEY)
        if (raw === null) return { split: false, wrap: false }
        const value = JSON.parse(raw)
        return { split: value?.split === true, wrap: value?.wrap === true }
      } catch {
        return { split: false, wrap: false }
      }
    }

    /**
     * Remember the layout so the next review opens the way this one was left.
     * @param {{split: boolean, wrap: boolean}} prefs - the toggles to remember.
     */
    function writeViewPrefs(prefs) {
      try {
        window.localStorage.setItem(PREFS_KEY, JSON.stringify({ split: prefs.split === true, wrap: prefs.wrap === true }))
      } catch {
        // A browser that refuses storage just keeps the in-memory choice.
      }
    }

    // ── the review body ───────────────────────────────────────────────────────

    /**
     * The changed-files review with intra-line highlighting.
     * @param {object} props - slot props: session identity, the tab hook, and copy.
     * @returns {import('react').ReactNode} the review.
     */
    function WordDiffReview(props) {
      const { useTabInfo, sessionId, t: translate } = props
      const t = useCallback((key, vars) => {
        const value = typeof translate === 'function' ? translate(key, vars) : undefined
        return typeof value === 'string' ? value : key
      }, [translate])
      const info = typeof useTabInfo === 'function' ? useTabInfo() : undefined
      const tab = info === undefined ? undefined : info.tab
      const contentId = tab === undefined ? undefined : tab.contentId
      const coordinates = useMemo(() => parseAddress(contentId), [contentId])

      const [summary, setSummary] = useState(undefined)
      const [summaryReload, setSummaryReload] = useState(0)
      const [diff, setDiff] = useState(undefined)
      const [reload, setReload] = useState(0)
      const [chosen, setChosen] = useState(undefined)
      const [split, setSplit] = useState(() => readViewPrefs().split)
      const [wrap, setWrap] = useState(() => readViewPrefs().wrap)
      const [inline, setInline] = useState(true)

      // Remember the two layout toggles so the next review opens as this one was left.
      useEffect(() => { writeViewPrefs({ split, wrap }) }, [split, wrap])

      const sessionKey = coordinates === undefined ? undefined : coordinates.sessionId
      const seqKey = coordinates === undefined ? undefined : coordinates.seq

      // One request per read, aborted when the coordinates change: the state this
      // effect writes must never be part of its dependencies, or the cleanup would
      // cancel the request that is still in flight and the view would load forever.
      useEffect(() => {
        if (sessionKey === undefined || seqKey === undefined) return undefined
        const controller = new AbortController()
        setSummary('loading')
        readJson(summaryUrl(sessionKey, seqKey), controller.signal, isSummary)
          .then((value) => { if (!controller.signal.aborted) setSummary(value) })
        return () => { controller.abort() }
      }, [sessionKey, seqKey, summaryReload])

      const navigated = tab === undefined || tab.navigation === undefined ? undefined : tab.navigation
      const navigatedRevision = navigated === undefined ? undefined : navigated.revision
      useEffect(() => {
        if (navigated === undefined) return
        const index = navigated.params === undefined ? undefined : navigated.params.index
        if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) setChosen(index)
      }, [navigatedRevision])

      const files = summary !== null && typeof summary === 'object' ? summary.files : []
      const index = chosen !== undefined && files[chosen] !== undefined ? chosen : 0
      const file = files[index]
      const url = sessionKey === undefined || seqKey === undefined || file === undefined
        ? undefined : diffUrl(sessionKey, seqKey, index)

      useEffect(() => {
        if (url === undefined) { setDiff(undefined); return undefined }
        const controller = new AbortController()
        setDiff('loading')
        readJson(url, controller.signal, isDiff)
          .then((value) => { if (!controller.signal.aborted) setDiff(value) })
        return () => { controller.abort() }
      }, [url, reload])

      const retry = useCallback(() => { setReload((count) => count + 1) }, [])

      // A comparison the Host served as one whole-file replacement hides the real
      // edits behind it; rebuild it from the two sides it carries before drawing.
      const prepared = useMemo(() => {
        if (diff === null || typeof diff !== 'object') return undefined
        if (!isDegenerate(diff)) return { diff, counts: undefined }
        const rebuilt = rebuildComparison(diff)
        return { diff: rebuilt, counts: { added: rebuilt.added, deleted: rebuilt.deleted } }
      }, [diff])

      // A path listed as gone, or one listed as created, may be one end of the same
      // rename: the Host drops a rename it cannot see — a move done through a shell
      // command, or one its git comparison reported as a deletion plus a creation —
      // into two one-sided listings. Read the opposite listings that could be the
      // other end and draw the pair as the rename it is.
      const [renamed, setRenamed] = useState(undefined)
      /** Which side of a one-sided comparison this file is, if it is one. */
      const side = prepared === undefined || prepared.diff.kind !== 'text'
        || prepared.diff.before === prepared.diff.after ? undefined
        : prepared.diff.before ? 'gone' : 'new'
      const counterparts = useMemo(() => {
        if (side === undefined || file === undefined) return []
        const ownLines = side === 'gone' ? file.deleted : file.added
        const found = []
        for (let at = 0; at < files.length; at += 1) {
          const entry = files[at]
          if (at === index || entry.binary === true || entry.oversized === true) continue
          // Only the opposite one-sided listing can hold the other name of this file.
          const opposite = side === 'gone' ? entry.added > 0 && entry.deleted === 0 : entry.added === 0 && entry.deleted > 0
          if (!opposite) continue
          const gap = Math.abs((side === 'gone' ? entry.added : entry.deleted) - ownLines)
          // A rename keeps the line count, so a file of a very different size is no counterpart.
          if (gap > Math.max(40, ownLines * 0.6)) continue
          found.push({ at, entry, gap })
        }
        found.sort((left, right) => left.gap - right.gap)
        return found.slice(0, MAX_RENAME_CANDIDATES)
      }, [side, files, index, file])
      const counterpartKey = counterparts.map(counterpart => counterpart.at).join(',')

      useEffect(() => {
        if (side === undefined || counterpartKey === '' || prepared === undefined
          || sessionKey === undefined || seqKey === undefined) {
          setRenamed(undefined)
          return undefined
        }
        const controller = new AbortController()
        const mine = sideLines(prepared.diff.hunks, side === 'gone' ? '-' : '+')
        void (async () => {
          let best
          for (const counterpart of counterparts) {
            const value = await readJson(diffUrl(sessionKey, seqKey, counterpart.at), controller.signal, isDiff)
            if (controller.signal.aborted) return
            if (value === null || typeof value !== 'object' || value.kind !== 'text') continue
            const originLines = side === 'gone' ? mine : sideLines(value.hunks, '-')
            const targetLines = side === 'gone' ? sideLines(value.hunks, '+') : mine
            const score = lineSimilarity(originLines, targetLines)
            if (best === undefined || score > best.score) best = { score, counterpart, originLines, targetLines }
          }
          if (controller.signal.aborted) return
          if (best === undefined || best.score < RENAME_MIN_SIMILARITY) { setRenamed(undefined); return }
          const origin = side === 'gone' ? file : best.counterpart.entry
          const target = side === 'gone' ? best.counterpart.entry : file
          const comparison = renameComparison(best.originLines, {
            path: target.path, display: target.display, lines: best.targetLines,
          })
          // The coordinates ride along, so a slower read can never label another file's view.
          setRenamed({ ...comparison, from: origin.display, to: target.display, url })
        })().catch(() => { if (!controller.signal.aborted) setRenamed(undefined) })
        return () => { controller.abort() }
      }, [side, counterpartKey, prepared, sessionKey, seqKey, file, url])

      // What the body draws: the rename when one was found, otherwise the served comparison.
      const matched = renamed !== undefined && renamed.url === url ? renamed : undefined
      const shown = matched === undefined ? prepared : {
        diff: matched.diff,
        counts: { added: matched.added, deleted: matched.deleted },
      }
      const lead = matched === undefined ? undefined : h('p', {
        key: 'renamed', className: 'wd-note', 'data-wd-note': 'renamed',
      }, t('renamed', { from: basenameOf(matched.from), to: basenameOf(matched.to) }))

      if (coordinates === undefined) {
        return h('div', { className: 'wd-root', 'data-word-diff': '' },
          h('style', { key: 'css' }, CSS),
          h(Status, { text: t('missing') }))
      }

      const header = h('div', { className: 'wd-header' },
        file === undefined
          ? h('span', { className: 'wd-selector-label' }, t('title', { turn: String(coordinates.turn) }))
          : h('select', {
            className: 'wd-select',
            'aria-label': t('select'),
            title: file.display,
            'data-wd-file': file.path,
            value: String(index),
            onChange: (event) => { setChosen(Number(event.target.value)) },
          }, files.map((entry, at) => h('option', { key: at, value: String(at) }, entry.display))),
        file === undefined ? null : h('span', { className: 'wd-counts' }, h(Counts, { file, t, counts: shown === undefined ? undefined : shown.counts })),
        h('span', { className: 'wd-tools' },
          h(ToolButton, {
            pressed: split, testId: 'split', icon: split ? 'unified' : 'split',
            label: t(split ? 'unified' : 'split'),
            onClick: () => { setSplit((value) => !value) },
          }),
          h(ToolButton, {
            pressed: wrap, testId: 'wrap', icon: wrap ? 'nowrap' : 'wrap',
            label: t(wrap ? 'nowrap' : 'wrap'),
            onClick: () => { setWrap((value) => !value) },
          }),
          h(ToolButton, {
            pressed: inline, testId: 'inline', icon: 'inline',
            label: t(inline ? 'inlineOff' : 'inline'),
            onClick: () => { setInline((value) => !value) },
          })))

      const failure = (message, onClick) => h('div', { className: 'wd-failure' },
        h(Status, { text: message }),
        h('div', { className: 'wd-retry' },
          h('button', { type: 'button', className: 'wd-retry-button', onClick }, t('retry'))))

      let body
      if (summary === 'loading' || summary === undefined) body = h(Status, { text: t('loading') })
      else if (summary === 'missing') body = h(Status, { text: t('missing') })
      else if (summary === 'error') body = failure(t('error'), () => { setSummaryReload((count) => count + 1) })
      else if (file === undefined) body = h(Status, { text: t('unchanged') })
      else if (diff === 'loading' || diff === undefined) body = h(Status, { text: t('loading') })
      else if (diff === 'missing') body = h(Status, { text: t('missing') })
      else if (diff === 'error') body = failure(t('error'), retry)
      else if (shown === undefined) body = failure(t('error'), retry)
      else body = h(DiffView, { diff: shown.diff, split, wrap, inline, lead, t })

      return h('div', { className: 'wd-root', 'data-word-diff': '' },
        h('style', { key: 'css' }, CSS),
        header,
        body)
    }

    // ── plugin ────────────────────────────────────────────────────────────────

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'word-diff: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: '@local/dsh-word-diff',
          kind: KIND,
          patterns: [ADDRESS_PREFIX + '**'],
          priority: 'extension',
          canOpen: (address) => parseAddress(address) !== undefined,
          title: (address) => {
            const coordinates = parseAddress(address)
            return coordinates === undefined ? address : t('title', { turn: String(coordinates.turn) })
          },
        }), 'word-diff: changes-review type')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: '@local/dsh-word-diff',
          locale: NS,
          inject: () => ({}),
        }, WordDiffReview)), 'word-diff: review body')
      },
    }
  },
})
