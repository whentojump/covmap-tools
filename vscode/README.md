# Covmap Tools for VS Code

Open a saved C file and run **Covmap Tools: Dump Coverage Mapping** from the
Command Palette. The **Covmap Tools** Output channel displays Clang's raw
coverage mapping and diagnostics. The command does not leave an object file.

The command also highlights mapping ranges in the active editor: rose for
plain regions, purple for decisions, green for branches, and amber for gaps.
The backgrounds are opaque, with shades for light and dark themes.
Overlapping highlights may obscure one another.
Highlights clear when the file is edited. File IDs and counter expressions
are ignored; the ranges are not runtime coverage results.

Run **Covmap Tools: Show Legend** to open a read-only editor with an example of
each highlight. No file is created on disk.

For live updates, click the **Show coverage mapping** CodeLens at the bottom of
a C editor. The extension compiles the current buffer, including unsaved edits,
after 500 ms without typing. Edits clear the previous highlights. If Clang
cannot compile the buffer, diagnostics go to the Output channel without a
pop-up, and highlighting resumes once the code compiles. Click **Hide coverage
mapping** or switch editors to stop live updates. CodeLens must be enabled in
VS Code settings.

Set **Covmap Tools: Clang Path** (`covmapTools.clangPath`) to the absolute path
of a Clang executable that supports `-fcoverage-mcdc`. In a Remote - SSH
window, set this in the remote settings and use a path on the remote host
(for example, `/usr/bin/clang-23` on `dspsb-220-1.1`). If this setting is empty,
the extension looks for `clang` on `PATH` in a fresh interactive Bash shell.
This picks up `PATH` changes in `~/.bashrc` on the extension host, but not
changes made manually in an already-open terminal. The command reports an
error if it cannot run `clang`.

To run from source, open this `vscode` directory in your Remote - SSH window and
press **F5** to launch **Run Covmap Tools**. Run the command in the Extension
Development Host window. No build step or npm dependencies are required.
