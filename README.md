# dsh-word-diff

Word-level (intra-line) diff highlighting for the **changed-files review** in the
[DeepSeek Harness](https://github.com/deepseek-ai) Web GUI. A removed line keeps its red
background and the words it lost get a *deeper* red; an added line keeps its green
background and the words it gained get a *brighter* green — the way Claude Code and
VS Code show a word diff, instead of painting the whole line.

![Unified and side-by-side views with intra-line word highlights](docs/preview.png)

> 改动审阅里的行内高亮：删除行内的被删片段用更深的红，新增行内的新增片段用更亮的绿 ——
> 类似 Claude Code / VS Code 的逐词 diff，而不是整行染色。支持统一 / 双栏、自动换行，
> 并记住你的视图偏好。

## Features

- **Intra-line marks** on rewritten lines: deeper red for removed words, brighter green
  for inserted words, on top of the usual line backgrounds.
- **Only rewrites are marked.** A purely added or purely deleted line keeps nothing but
  its line background, so the view never turns into a wall of highlight.
- **Few long marks, not one per word.** The spaces and punctuation between two changes are
  folded into them, so a rewritten passage draws as a handful of continuous marks instead of
  a confetti of single words; every word between two changes still stays plain.
- **Moved text is not marked again.** The two sides of a change are aligned as one character
  stream rather than line by line, so text that only moved — a reordered list, a rewrapped
  sentence — lines up with itself instead of reading as a deletion plus an insertion.
- **Marks stop at word edges.** A rewritten identifier is marked whole (`isEnabled` → `isOn`),
  never as the halves of the two words that happen to differ.
- **Survives a whole-file replacement.** When the Host's own comparison degrades to
  "every line deleted, every line added" — because the file only changed its line endings
  (CRLF ↔ LF), or because its line diff hit the Host's 100 ms timeout — the plugin rebuilds
  the comparison from the two sides it carries and shows the real edits again.
- **Shows a rename as a rename.** A path that disappeared and a path that appeared in the
  same turn are compared with each other; when their content lines up, the review draws the
  pair as one renamed file with its real edits instead of "the whole file was deleted".
- **Says what a deletion really means.** A path the Host only saw disappear is labelled as
  such, because a rename done outside the file tools looks exactly like a deletion to the
  change recorder.
- **Unified and side-by-side** layouts; side-by-side pairs each removal with the addition
  that rewrote it (git-style similarity alignment), not by blind position.
- **Wrap toggle** that really wraps (long lines fold in unified view, clip per column in
  side-by-side when off).
- **Remembers your layout**: the wrap and side-by-side/unified choices persist in the
  browser, so every review and every reload opens the way you left it.
- **Theme-aware** (light / dark) through DSH design tokens, with English and 中文 copy.
- **Non-invasive**: reads the Host's own change routes, patches no shipped file, and hands
  the tab back to the built-in view when disabled or removed.

## Install

Requires a DeepSeek Harness installation with the Web GUI. The package is not published to
npm; install it from source. Any one of these works:

### 1. Clone, then add the folder as a plugin (recommended)

```bash
git clone https://github.com/georgeseeker/dsh-word-diff.git
```

In the Web GUI open **Plugins → Add plugin** and point it at the cloned
`dsh-word-diff` directory. The bundle mounts itself and takes over the review tab.

### 2. A `link:` dependency in your profile

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": {
    "@local/dsh-word-diff": "link:C:/path/to/dsh-word-diff"
  },
  "dsh": { "profile": { "bundles": ["…", "@local/dsh-word-diff"] } }
}
```

### 3. Straight from GitHub (pnpm resolves the repository)

```jsonc
{
  "dependencies": {
    "@local/dsh-word-diff": "github:georgeseeker/dsh-word-diff"
  },
  "dsh": { "profile": { "bundles": ["…", "@local/dsh-word-diff"] } }
}
```

The `@local` scope is only the package identifier; it installs fine from GitHub. After
installing, open any turn's **changed files** review — this plugin draws it. Disable or
remove the plugin and the shipped view returns unchanged.

## Controls

| Control | Effect |
|---|---|
| file picker | switch between the turn's changed files |
| side by side / unified | two-column pairing or the usual single-column diff |
| wrap lines / no wrap | wrap long lines, or scroll / clip horizontally |
| word highlights | turn the intra-line marks off |

The **side by side / unified** and **wrap** choices are remembered in the browser
(`localStorage`, key `dsh-word-diff:view`). The word-highlight toggle is per-view.

## How it hooks in

The right-Sidebar tab registry keeps one `builtin` and one `extension` registration per
tab kind, and the extension is the one in force. This plugin registers the
`changes-review` kind (the review a turn's "changed files" card opens) as an extension
with the same address globs, so every review of that kind is drawn by `client.js` while
the plugin is enabled.

Comparisons come from the Host routes the product already serves
(`api/changes.summary`, `api/changes.diff`), so what counts as a change is unchanged and
no extra diffs are computed server-side.

## What gets marked

A block of removals and additions between two context lines is aligned as **one character
stream** per side, not line by line. Text that only moved therefore lines up with itself and
stays plain, and a change may span the boundary between two rows.

Whether a row carries marks at all is decided by the line-level pairing, by two rules:

- a removal and an addition must look like the same line rewritten: at least 25% of their
  tokens in common. A line below that bar keeps only its line background, so a paragraph
  replaced by an unrelated one reads as a deletion and an addition, not as an edit;
- the marks may not cover more than 85% of the row. Past that they repaint the line and say
  nothing its background does not, so the row is drawn plain.
- a row carrying more than a dozen marks is drawn plain as well, and so is the rest of its
  block. A paragraph rewritten sentence by sentence produces dozens of small marks that say
  less than its background does, and marking one side of a pair but not the other reads as a
  mistake.

A row that fails either rule keeps only its line background, exactly what a purely added or
deleted line gets.

Inside that, the alignment does the work, and two rules shape what it draws.

**A mark never starts or ends inside a word.** The character alignment leaves single letters
unclaimed surprisingly often — the same letter occurs elsewhere in the block, gets matched
there, and the word it belonged to is drawn as if only that letter had changed. Every change
is therefore grown to the words it cuts, so `isEnabled` → `isOn` is two whole words and
`section` is never drawn as `se⟦c⟧tion`. A change that can be stated at several positions,
such as an insertion among repeated characters, is first slid to the best boundary it can
reach — beside a space or a comma rather than between two letters. The slide never changes
the text the comparison produces.

**Few long marks.** Changes separated by at most two unchanged characters are drawn as one
mark, which is what stops a heavily rewritten line from turning into confetti; a gap holding
a word is never swallowed, so two edits separated by real text stay two marks.

Blocks shorter than 500 characters are aligned with a filled table, which favours consecutive
matches over a merely longest one. Larger blocks use Myers' `O(ND)` pass instead, so their cost
grows with the block rather than with its square — a 400-line block aligns in a few
milliseconds, and a 2,500-character edit is about twenty times faster than the table. A block
whose two sides have almost nothing in common is abandoned after a fixed amount of work and
drawn line by line, exactly as a block past 200,000 characters is.

## When the Host comparison is degenerate

A comparison that replaces every line and keeps no context hides the real edits, and two
ordinary situations produce exactly that:

- **Line endings changed.** The recorder compares the turn's two copies as raw bytes, so a
  file that was CRLF at turn start and LF at turn end differs on every single line, even
  though `git diff` shows a handful of edits (`core.autocrlf` hides it).
- **The line comparison timed out.** `@deepseek-ai/dsh-workspace-changes` allows its diff
  `diffTimeoutMs` (100 ms by default) and degrades to one hunk replacing every line.

In both cases the plugin rebuilds the comparison: it recovers the old and new text from
that single hunk, compares line by line with the line terminator ignored, and produces
proper hunks with three context lines, which then flow through the same word-marking
pipeline. The header's `+N -M` totals are recomputed from the rebuilt comparison so they
match what is drawn. Ordinary comparisons — pure additions, pure deletions, any hunk with
context — are left exactly as the Host served them.

## When a rename looks like a deletion

The Host records a turn's changed files from git snapshots, or — where no repository encloses
the working directory — from whole-file copies taken around the file tools. A rename it
cannot see therefore arrives as one-sided listings: a path with every line removed, and, when
a file tool created the new name, another with every line added. A `git mv` (or any rename
run through a shell command) in a workspace whose directory is not itself a git repository
produces only the first of the two, because nothing a file tool touched ever holds the new
name, and the review shows the old file as wholly deleted.

When both ends are listed, the plugin compares the removed path's lines with the created
path's lines. At 50% or more of the lines still lining up in order — a rename keeps its
content — the pair is drawn as one file: the created name in the body, the real edits between
the two versions, that rebuild's own `+N -M` totals, a `Renamed in this turn: old → new`
note, and the same word-level marks as any other comparison. Either end opens the same way.
A created file that does not line up, or a deletion with no counterpart at all, stays as
served, with a note that the path is simply gone at the end of the turn.

## Compatibility

Built against the DSH `0.2.3-alpha.2` web client. It uses only public client extension
points (`slots`, `locale`, `sidebarRightTabs`) and `--dsw-alias-*` theme tokens, and imports
no Harness client package, so it stays a self-contained bundle.

## License

[MIT](LICENSE)
