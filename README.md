# Covmap Tools for VS Code

See which parts of a C file Clang maps for
[source-based coverage](https://releases.llvm.org/23.1.0/tools/clang/docs/SourceBasedCodeCoverage.html).
Covmap Tools runs Clang with `-Xclang -dump-coverage-mapping`, highlights the
reported ranges in your editor, and shows the
[coverage mapping](https://releases.llvm.org/23.1.0/docs/CoverageMappingFormat.html)
records on hover. It shows what Clang maps, not which code your tests actually
ran. No test execution or profiling data is needed.

## Quick start

You need VS Code 1.74 or later, a trusted workspace, and Clang on the machine
where the extension runs. If you have a `.vsix`, install it with
**Extensions: Install from VSIX...** in the Command Palette. For Remote-SSH,
install the extension in the remote window and Clang on the remote host.

1. Open a C file.
2. Click **Show coverage mapping** (eye icon) in the upper-right editor toolbar.
3. Hover over a condition or macro invocation to see its coverage records,
   or click **Select Regions** beside the eye icon to filter the highlights.

![C editor showing coverage highlights, a hover tooltip with coverage mapping records, and the Select Regions panel](images/screenshot.png)

## Features

### Live highlights

Highlights update after 500 ms without edits, including changes you haven't
saved. Editing clears the old highlights. If compilation fails, the highlights
stay off until Clang can compile the file again. Live highlighting is per file:
switching tabs leaves it on; clicking **Hide coverage mapping** or closing the
file stops it.

### Inspect regions on hover

Hover shows **every matching record** in Clang's dump order, even when
highlights are off or a record is hidden by a filter. The first hover after an
edit may wait for Clang.

### Filter highlights with Select Regions

**Select Regions** opens a side panel with checkboxes for all regions, each
type, and individual records. Changes apply immediately to the current file.
Closing the panel keeps your selection; editing closes it because the listed
ranges are stale. Type filters carry across edits, while individual selections
match by type and coordinates. **Hide coverage mapping** resets the selection.
If no current mapping is available, opening the selector starts live coverage.

### Region types

When ranges overlap, the highest-priority visible region supplies the
background. From highest to lowest: **Expansion, Branch, Decision, Skipped,
Gap, Code**. Hide a region to reveal the next one underneath.

Run **Covmap Tools: Show Legend** to preview the colors in a read-only tab.

## Configuration

### Colors and default visibility

Click **Configure** (gear icon) in the C editor toolbar to choose a light- and
dark-theme background color for each type and which types are visible by
default. Colors update immediately in the editor and legend; visibility
defaults apply only to newly opened files.

These preferences are stored in your local VS Code profile's extension
storage, not in `settings.json`. They follow that profile across SSH remotes.
**Restore defaults** asks for confirmation before resetting the colors and
making all types visible by default again.

### Clang executable

Set **Covmap Tools: Clang Path** (`covmapTools.clangPath`) to an absolute path,
such as `/usr/bin/clang-23`. This is a machine-scoped setting: in a Remote-SSH
window, set it in **Remote Settings** for that host.

If left blank, Covmap Tools finds `clang` on the `PATH` of a fresh interactive
Bash shell. That includes changes in `~/.bashrc`, but not changes made only in
an already-open terminal.

Clang 18 through 23 have been tested with MC/DC enabled. If Clang rejects
`-fcoverage-mcdc` (as Clang 14 through 17 do), the extension retries once without it.
Those dumps don't include MC/DC Decision regions.

### Project compile flags

If your project needs include paths, defines, or other compiler flags, provide a
`compile_commands.json` or a `compile_flags.txt`. Covmap Tools walks up from the
C file's directory, checking these paths at each level:

1. `compile_commands.json`
2. `build/compile_commands.json`
3. `compile_flags.txt`

The first file found wins. For JSON, Covmap Tools uses the first matching
entry's flags and working directory, but runs its own configured Clang. For
`compile_flags.txt`, use one argument per line, without the compiler or source
filename. Relative paths resolve from the directory containing that file.

If no database is found or the JSON database has no entry for the file, Covmap
Tools uses its default flags. It does not read `.clangd` or borrow flags from
neighboring files.

## Commands

Search for **Covmap Tools** in the Command Palette. The show and hide buttons
are only in the C editor toolbar.

| Command | Where | What it does |
| --- | --- | --- |
| **Show coverage mapping** / **Hide coverage mapping** | Toolbar | Start or stop live highlights for this file. |
| **Toggle Live Coverage Mapping** | Command Palette | Toggle live highlights for the active C file. |
| **Select Regions** | Toolbar, Command Palette | Choose which regions to highlight in this file. |
| **Configure** | Toolbar, Command Palette | Set colors and default visibility. |
| **Show Legend** | Command Palette | Preview each region type's highlight. |
| **Dump Coverage Mapping** | Command Palette | Run Clang once on a saved C file and show the raw dump without starting live updates. |

## License

Covmap Tools was developed primarily with LLM assistance. The
[MIT No Attribution license](LICENSE) covers only rights the project's
contributors can grant. It does not claim copyright in material that is not
copyrightable or grant rights to third-party material.
