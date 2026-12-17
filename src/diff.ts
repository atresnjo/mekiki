// unified diff → files the model can review. pure: no effects here

export interface Line {
  /** `=`: unchanged code around a hunk that the diff itself doesn't show (see `extend`) */
  readonly kind: "+" | "-" | " " | "="
  /** line number in the new file; absent for removed lines */
  readonly newLine: number | undefined
  readonly text: string
}

export interface Hunk {
  readonly header: string
  readonly lines: ReadonlyArray<Line>
}

export interface FileDiff {
  readonly path: string
  readonly status: "added" | "deleted" | "modified" | "renamed"
  readonly binary: boolean
  readonly hunks: ReadonlyArray<Hunk>
  readonly additions: number
  readonly deletions: number
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

export const parseDiff = (text: string): Array<FileDiff> => {
  const files: Array<FileDiff> = []
  let file: { path: string; status: FileDiff["status"]; binary: boolean; hunks: Array<Hunk>; additions: number; deletions: number } | undefined
  let hunk: { header: string; lines: Array<Line> } | undefined
  let next = 0

  const flush = () => {
    if (file) files.push(file)
    file = undefined
    hunk = undefined
  }

  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flush()
      const m = raw.match(/^diff --git a\/(.+) b\/(.+)$/)
      file = { path: m?.[2] ?? "", status: "modified", binary: false, hunks: [], additions: 0, deletions: 0 }
      continue
    }
    if (!file) continue
    if (!hunk) {
      if (raw.startsWith("new file mode")) file.status = "added"
      else if (raw.startsWith("deleted file mode")) file.status = "deleted"
      else if (raw.startsWith("rename to ")) file.status = "renamed"
      else if (raw.startsWith("Binary files ")) file.binary = true
      else if (raw.startsWith("+++ ") && raw !== "+++ /dev/null") file.path = raw.slice(4).replace(/^b\//, "")
    }
    const h = raw.match(HUNK)
    if (h) {
      hunk = { header: raw, lines: [] }
      file.hunks.push(hunk)
      next = Number(h[1])
      continue
    }
    if (!hunk) continue
    const kind = raw[0]
    if (kind === "+") {
      hunk.lines.push({ kind: "+", newLine: next++, text: raw.slice(1) })
      file.additions++
    } else if (kind === "-") {
      hunk.lines.push({ kind: "-", newLine: undefined, text: raw.slice(1) })
      file.deletions++
    } else if (kind === " ") {
      hunk.lines.push({ kind: " ", newLine: next++, text: raw.slice(1) })
    }
    // "\ No newline at end of file" and trailing blanks fall through
  }
  flush()
  return files
}

const IGNORED: ReadonlyArray<RegExp> = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|Podfile\.lock|flake\.lock)$/,
  /\.(min\.(js|css)|map|snap|lock|svg|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|mp4|mp3|zip|gz)$/i,
  /(^|\/)(node_modules|vendor|dist|build|out|\.next|coverage|__generated__|generated)\//,
  /\.(pb|generated|gen)\.\w+$/,
]

export const isIgnored = (path: string) => IGNORED.some((re) => re.test(path))

/**
 * a settings glob as people write them: `*.snap` or `fixtures/` anywhere, `/docs/**` from the root.
 * gitignore's way, since that's the one everybody knows
 */
const toGlob = (pattern: string) => {
  // a trailing slash: everything under that directory
  const glob = pattern.endsWith("/") ? `${pattern}**` : pattern
  // a leading slash, or one in the middle: from the root. none: at any depth
  if (glob.startsWith("/")) return glob.slice(1)
  return pattern.replace(/\/$/, "").includes("/") ? glob : `**/${glob}`
}

/** the exclude pattern a path matches, if any */
export const excludedBy = (patterns: ReadonlyArray<string>) => {
  const globs = patterns.map((pattern) => [pattern, new Bun.Glob(toGlob(pattern))] as const)
  return (path: string) => globs.find(([, glob]) => glob.match(path))?.[0]
}

/** lower is reviewed first when the diff doesn't fit */
const priority = (path: string): number => {
  if (/(auth|security|crypto|payment|billing|session|token|password|secret|permission|migration)/i.test(path)) return 0
  if (/\.(test|spec)\.\w+$|(^|\/)(tests?|__tests__|spec)\//i.test(path)) return 3
  if (/\.(md|mdx|txt|rst)$/i.test(path) || /(^|\/)docs?\//i.test(path)) return 4
  if (/\.(json|ya?ml|toml|ini|env|cfg)$/i.test(path)) return 2
  return 1
}

/** characters the model will see for this file */
export const size = (file: FileDiff) => file.hunks.reduce((n, h) => n + h.lines.reduce((m, l) => m + l.text.length + 8, h.header.length), file.path.length)

export interface Selection {
  readonly selected: ReadonlyArray<FileDiff>
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>
}

export const select = (
  files: ReadonlyArray<FileDiff>,
  options: { readonly maxTotalChars: number; readonly maxFileChars: number; readonly exclude?: ReadonlyArray<string> },
): Selection => {
  const excluded = excludedBy(options.exclude ?? [])
  const selected: Array<FileDiff> = []
  const skipped: Array<{ path: string; reason: string }> = []
  let total = 0
  const ranked = [...files].sort((a, b) => priority(a.path) - priority(b.path) || size(a) - size(b))
  for (const file of ranked) {
    const pattern = excluded(file.path)
    if (file.binary) skipped.push({ path: file.path, reason: "binary" })
    else if (file.status === "deleted") skipped.push({ path: file.path, reason: "deleted" })
    else if (isIgnored(file.path)) skipped.push({ path: file.path, reason: "generated or lockfile" })
    else if (pattern !== undefined) skipped.push({ path: file.path, reason: `excluded by ${pattern}` })
    else if (file.additions === 0) skipped.push({ path: file.path, reason: "no additions" })
    else if (size(file) > options.maxFileChars) skipped.push({ path: file.path, reason: "too large" })
    else if (total + size(file) > options.maxTotalChars) skipped.push({ path: file.path, reason: "diff budget" })
    else {
      selected.push(file)
      total += size(file)
    }
  }
  return { selected, skipped }
}

/**
 * files into chunks, each one agent call: at most `maxChars` of diff and `maxFiles` files in each.
 * with the checkout, a call reads the code around its files, and the more files it has the fewer
 * it reads: a 16-file call read one file and skimmed the rest. so a big pull request gets several
 * calls, the files shared out evenly (9 at 8 a call is 5 and 4, not 8 and 1) and in path order,
 * so files of one directory, which tend to change together, share a call and what it reads
 */
export const chunk = (files: ReadonlyArray<FileDiff>, maxChars: number, maxFiles = Number.POSITIVE_INFINITY): Array<Array<FileDiff>> => {
  if (files.length === 0) return []
  const perChunk = Math.ceil(files.length / Math.ceil(files.length / Math.max(1, maxFiles)))
  const bins: Array<{ files: Array<FileDiff>; size: number }> = []
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const s = size(file)
    const bin = bins.find((b) => b.files.length < perChunk && b.size + s <= maxChars)
    if (bin) {
      bin.files.push(file)
      bin.size += s
    } else bins.push({ files: [file], size: s })
  }
  return bins.map((b) => b.files)
}

/** lines a hunk reaches back, at most, for the line that opens the function or block it sits in */
export const CONTEXT_BEFORE = 40

const indent = (text: string) => text.length - text.trimStart().length
/** a line that closes a block, which doesn't open the one a hunk sits in */
const CLOSER = /^\s*([}\])]|end\b|fi\b|done\b|esac\b)/
/** a brace on a line of its own (C#, Allman style): the line opening the block is the one above */
const BARE = /^\s*[{([]\s*$/
const opens = (text: string, below: number) => text.trim() !== "" && indent(text) < below && !CLOSER.test(text) && !BARE.test(text)

/**
 * pr-agent's dynamic context, by indentation so it works for any language: a hunk inside a function
 * or block reaches back to the line that opens it, up to `max` lines, so the model sees what the
 * change sits in without having to choose to go and read it. `lines` is the file at the head commit.
 * the added lines are `=`: shown, never commented on, never overlapping the hunk before
 */
export const extend = (file: FileDiff, lines: ReadonlyArray<string>, max = CONTEXT_BEFORE): FileDiff => {
  if (file.status === "added") return file
  let shown = 0
  const hunks = file.hunks.map((hunk): Hunk => {
    const numbered = hunk.lines.filter((l) => l.newLine !== undefined)
    const first = numbered[0]
    const last = numbered.at(-1)
    const changed = hunk.lines.find((l) => l.kind !== " " && l.text.trim() !== "")
    const floor = shown
    if (last?.newLine !== undefined) shown = last.newLine
    if (first?.newLine === undefined || changed === undefined) return hunk
    // the checkout isn't the file this diff was made from: leave the hunk as it is
    if (lines[first.newLine - 1] !== first.text) return hunk
    const target = indent(changed.text)
    if (target === 0) return hunk
    // the hunk's own context already shows the opening line
    const before = hunk.lines.slice(0, hunk.lines.indexOf(changed))
    if (before.some((l) => opens(l.text, target))) return hunk
    for (let n = first.newLine - 1; n > Math.max(floor, first.newLine - 1 - max); n--) {
      const text = lines[n - 1]
      if (text === undefined || !opens(text, target)) continue
      const extra = lines.slice(n - 1, first.newLine - 1).map((text, i): Line => ({ kind: "=", newLine: n + i, text }))
      return { header: hunk.header, lines: [...extra, ...hunk.lines] }
    }
    return hunk
  })
  return { ...file, hunks }
}

/** the file as the model sees it: every reviewable line carries its new-file line number */
export const render = (file: FileDiff): string => {
  const out = [`### ${file.path} (${file.status})`]
  for (const hunk of file.hunks) {
    // the surrounding code a hunk was extended by comes before its header, as it does in the file
    const own = hunk.lines.findIndex((l) => l.kind !== "=")
    for (const [i, line] of hunk.lines.entries()) {
      if (i === own) out.push(hunk.header)
      out.push(`${line.newLine === undefined ? "     " : String(line.newLine).padStart(5)} ${line.kind} ${line.text}`)
    }
    if (own === -1) out.push(hunk.header)
  }
  return out.join("\n")
}

/** lines github accepts review comments on (RIGHT side): added and context lines, not the surrounding code `extend` added */
export const commentable = (files: ReadonlyArray<FileDiff>): Map<string, Set<number>> =>
  new Map(files.map((f) => [f.path, new Set(f.hunks.flatMap((h) => h.lines.flatMap((l) => (l.newLine === undefined || l.kind === "=" ? [] : [l.newLine]))))]))

/** keep only the sections of `diff` for files in `paths` */
export const restrictTo = (diff: string, paths: ReadonlySet<string>): string =>
  diff
    .split(/(?=^diff --git )/m)
    .filter((section) => {
      const m = section.match(/^diff --git a\/.+ b\/(.+)$/m)
      return m?.[1] !== undefined && paths.has(m[1])
    })
    .join("")
