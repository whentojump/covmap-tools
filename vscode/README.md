# Covmap Tools for VS Code

For a one-off diagnostic, run **Covmap Tools: Dump Coverage Mapping** from the
Command Palette on a saved C file. The **Covmap Tools** Output channel displays
Clang's raw coverage mapping and diagnostics. The command does not enable live
updates or leave an object file.

The default highlights are gray for plain regions, purple for decisions,
green for branches, amber for gaps, rose for skipped regions, and cyan for
expansion sites.
The backgrounds are opaque, with shades for light and dark themes.
Where ranges overlap, the highest-priority visible type wins. **Select Regions**
and **Configure** list types from highest to lowest priority: Expansion, Branch,
Decision, Skipped, Gap, Code. Hiding a region reveals any lower-priority highlight
underneath.
Highlights clear when the file is edited. File IDs and counter expressions
are ignored; the ranges are not runtime coverage results. An expansion
highlight marks the invocation, not the expanded contents.

Run **Covmap Tools: Show Legend** to open a read-only editor with an example of
each highlight. The colors are restored when you return to the legend tab.
No file is created on disk.

For live updates, click the **Show coverage mapping** (eye) icon in the upper
right of a C editor. The extension compiles the current buffer, including
unsaved edits, after 500 ms without typing. Each run uses a snapshot of the
editor text, even if the file on disk changes. Edits clear the previous highlights.
If Clang cannot compile the buffer, diagnostics go to the Output channel without
a pop-up, and highlighting resumes once the code compiles. Live coverage is
per file and stays on when you switch tabs. Click **Hide coverage mapping**
or close the file to stop live updates. You can also run **Covmap
Tools: Toggle Live Coverage Mapping** from the Command Palette.

Hover over a position in a C file to see every coverage record whose range
includes it, in Clang's dump order. This works with highlights off and includes
records hidden by filters or other highlights. The first hover for a new buffer
version may wait for Clang if no live compilation is available.

Click **Covmap Tools: Select Regions** beside the toggle to open the selector
alongside the editor. Use **All regions**, the type checkboxes, or individual
records to change highlights immediately. The lower list follows Clang's dump
order; function names and lines without a highlight are read-only. Closing
the tab keeps your selections. Editing the file closes the selector because its
ranges are out of date. If no mapping is available, this starts live coverage.
Type filters apply across live edits; individual records match by type and
coordinates. Hiding live coverage resets the selection.

Click the **Configure** gear beside **Select Regions** to set which types
show by default in newly opened C files and to pick each type's background
color for light and dark themes. Visibility changes leave already open files
alone. Color changes update current highlights and the legend immediately.
Preferences are saved automatically in the active VS Code profile's extension
storage, not in `settings.json`. **Restore defaults** asks for confirmation
before resetting the colors and making all types visible in newly opened C
files.

Set **Covmap Tools: Clang Path** (`covmapTools.clangPath`) to the absolute path
of a Clang executable. If Clang rejects `-fcoverage-mcdc` as unsupported, the
extension retries once without it; the resulting dump has no MC/DC Decision
records. In a Remote - SSH
window, set this in the remote settings and use a path on the remote host
(for example, `/usr/bin/clang-23` on `dspsb-220-1.1`). If this setting is empty,
the extension looks for `clang` on `PATH` in a fresh interactive Bash shell.
This picks up `PATH` changes in `~/.bashrc` on the extension host, but not
changes made manually in an already-open terminal. The command reports an
error if it cannot run `clang`.

The extension follows [clangd's compilation database
conventions](https://clangd.llvm.org/design/compile-commands). At each level,
starting in the source file's directory and walking up, it checks
`compile_commands.json`, `build/compile_commands.json`, then
`compile_flags.txt`. The first database wins.

For JSON, it uses the first matching entry's flags and working directory.
For `compile_flags.txt`, put one argument per line, with no compiler or source
filename. Relative paths resolve from the directory containing that file.
The extension still uses its configured Clang and suppresses normal object
and dependency outputs. With no database or matching JSON entry, it uses
default flags. It does not read `.clangd` settings or infer flags from another
source file.

To run from source, open this `vscode` directory in your Remote - SSH window and
press **F5** to launch **Run Covmap Tools**. Run the command in the Extension
Development Host window. No build step or npm dependencies are required.

The extension icon is `logo.png`, rendered from `logo.svg`. After editing the
SVG, regenerate the PNG with `convert -background none logo.svg PNG32:logo.png`.
