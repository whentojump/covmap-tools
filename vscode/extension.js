'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { devNull, tmpdir } = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

function coveragePosition(document, line, byteColumn) {
  if (line < 1 || line > document.lineCount || byteColumn < 1) {
    return;
  }
  // Clang reports one-based UTF-8 byte columns; VS Code uses UTF-16 offsets.
  let bytes = 1;
  let character = 0;
  for (const symbol of document.lineAt(line - 1).text) {
    if (bytes >= byteColumn) {
      break;
    }
    bytes += Buffer.byteLength(symbol);
    character += symbol.length;
  }
  if (bytes === byteColumn) {
    return new vscode.Position(line - 1, character);
  }
}

function coverageRanges(document, dump) {
  const ranges = { File: [], Decision: [], Branch: [], Gap: [] };
  const region = /^\s*(?:(Decision|Branch|Gap),)?File\s+\d+,\s+(\d+):(\d+)\s+->\s+(\d+):(\d+)\s*=/gm;
  for (const [, kind = 'File', startLine, startColumn, endLine, endColumn] of dump.matchAll(region)) {
    const start = coveragePosition(document, Number(startLine), Number(startColumn));
    const end = coveragePosition(document, Number(endLine), Number(endColumn));
    if (start && end && start.isBefore(end)) {
      ranges[kind].push(new vscode.Range(start, end));
    }
  }
  return ranges;
}

function runClang(executable, args, cwd, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout.push(chunk);
      output.append(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => output.append(chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, dump: stdout.join('') }));
  });
}

async function compileCoverage(file, snapshot, output) {
  const clangPath = vscode.workspace.getConfiguration('covmapTools').get('clangPath');
  if (clangPath && !path.isAbsolute(clangPath)) {
    throw new Error('covmapTools.clangPath must be an absolute path.');
  }
  const args = [
    '-c', '-fprofile-instr-generate', '-fcoverage-mapping', '-fcoverage-mcdc',
    '-Xclang', '-dump-coverage-mapping', '-o', devNull
  ];
  const dir = snapshot === undefined ? undefined : await fs.mkdtemp(path.join(tmpdir(), 'covmap-'));
  try {
    if (dir) {
      // Keep the original filename and quoted-include lookup while compiling unsaved text.
      const contents = path.join(dir, 'buffer.c');
      const overlay = path.join(dir, 'overlay.json');
      await fs.writeFile(contents, snapshot);
      await fs.writeFile(overlay, JSON.stringify({
        version: 0,
        'use-external-names': false,
        roots: [{ type: 'file', name: file, 'external-contents': contents }]
      }));
      args.push('-ivfsoverlay', overlay);
    }
    args.push(file);
    // Pass the filename as an argument, not as interpolated shell code.
    const bashArgs = ['-ic', 'command -v clang >/dev/null || exit 127; exec clang "$@"', 'covmap-tools', ...args];
    const { code, signal, dump } = await runClang(clangPath || 'bash', clangPath ? args : bashArgs, path.dirname(file), output);
    if (!clangPath && code === 127) {
      throw new Error('Could not run clang from the Bash PATH. Set covmapTools.clangPath to a Clang executable.');
    }
    if (code !== 0) {
      throw new Error(`Clang ${signal ? `was terminated by ${signal}` : `exited with code ${code}`}. See the Covmap Tools output.`);
    }
    return dump;
  } finally {
    if (dir) {
      await fs.rm(path.join(dir, 'buffer.c'), { force: true });
      await fs.rm(path.join(dir, 'overlay.json'), { force: true });
      await fs.rmdir(dir);
    }
  }
}

function applyCoverage(editor, decorations, ranges = {}) {
  for (const [kind, decoration] of Object.entries(decorations)) {
    editor.setDecorations(decoration, ranges[kind] ?? []);
  }
}

function registerLegend(decorations) {
  const uri = vscode.Uri.parse('covmap-tools:/Coverage Legend.txt');
  const regions = [
    ['File', '<Code region>'],
    ['Gap', '<Gap region>'],
    ['Branch', '<Branch region>'],
    ['Decision', '<Decision region>']
  ];
  return [
    vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
      provideTextDocumentContent: () => regions.map(([, label]) => label).join('\n\n')
    }),
    vscode.commands.registerCommand('covmapTools.showLegend', async () => {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document);
      const ranges = Object.fromEntries(
        regions.map(([kind], index) => [kind, [document.lineAt(index * 2).range]])
      );
      applyCoverage(editor, decorations, ranges);
    })
  ];
}

function isCEditor(editor) {
  return editor?.document.languageId === 'c' && editor.document.uri.scheme === 'file';
}

async function dumpCoverageMapping(editor, output, decorations, latestRun, live = false) {
  if (!isCEditor(editor)) {
    vscode.window.showErrorMessage('Covmap Tools: Open a C file to dump its coverage mapping.');
    return;
  }
  const { document } = editor;
  if (!live && document.isDirty) {
    vscode.window.showErrorMessage('Covmap Tools: Save the C file before dumping its coverage mapping.');
    return;
  }

  const file = document.uri.fsPath;
  const version = document.version;
  const run = Symbol();
  latestRun.set(editor, run);
  applyCoverage(editor, decorations);
  output.appendLine(`\n--- Coverage mapping: ${file} ---`);
  if (!live) {
    output.show(true);
  }
  const isCurrent = () => latestRun.get(editor) === run && document.version === version && !document.isClosed;

  try {
    const dump = await compileCoverage(file, live && document.isDirty ? document.getText() : undefined, output);
    if (isCurrent()) {
      applyCoverage(editor, decorations, coverageRanges(document, dump));
      return true;
    }
  } catch (error) {
    const message = `Could not dump coverage mapping: ${error.message}`;
    output.appendLine(`\n${message}`);
    if (!live) {
      vscode.window.showErrorMessage(`Covmap Tools: ${message}`);
    }
    if (isCurrent()) {
      return false;
    }
  }
}

function registerLiveCoverage(output, decorations, latestRun) {
  const command = 'covmapTools.toggleLiveCoverage';
  const codeLenses = new vscode.EventEmitter();
  let watch;

  const provider = {
    onDidChangeCodeLenses: codeLenses.event,
    provideCodeLenses(document) {
      if (document.languageId !== 'c' || document.uri.scheme !== 'file') {
        return [];
      }
      const line = document.lineCount - 1;
      const active = watch?.editor.document === document;
      return [new vscode.CodeLens(
        new vscode.Range(line, 0, line, 0),
        {
          title: `${active ? 'Hide' : 'Show'} coverage mapping`,
          command
        }
      )];
    }
  };

  function stop() {
    if (watch) {
      clearTimeout(watch.timer);
      latestRun.delete(watch.editor);
      applyCoverage(watch.editor, decorations);
      watch = undefined;
    }
    codeLenses.fire();
  }

  async function refresh(state) {
    if (state.running) {
      state.queued = true;
      return;
    }
    state.running = true;
    state.queued = false;
    await dumpCoverageMapping(state.editor, output, decorations, latestRun, true);
    state.running = false;
    if (watch !== state) {
      return;
    }
    if (state.queued) {
      void refresh(state);
    }
  }

  return [
    codeLenses,
    vscode.languages.registerCodeLensProvider({ language: 'c', scheme: 'file' }, provider),
    { dispose: () => clearTimeout(watch?.timer) },
    vscode.window.onDidChangeActiveTextEditor(() => {
      stop();
      codeLenses.fire();
    }),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (!contentChanges.length || watch?.editor.document !== document) {
        return;
      }
      const state = watch;
      clearTimeout(state.timer);
      state.queued = false;
      state.timer = setTimeout(() => { void refresh(state); }, 500);
    }),
    vscode.commands.registerCommand(command, () => {
      if (watch) {
        stop();
      } else {
        const editor = vscode.window.activeTextEditor;
        if (!isCEditor(editor)) {
          vscode.window.showErrorMessage('Covmap Tools: Open a C file to show live coverage mapping.');
          return;
        }
        watch = { editor };
        codeLenses.fire();
        return refresh(watch);
      }
    })
  ];
}

function activate(context) {
  const output = vscode.window.createOutputChannel('Covmap Tools');
  const latestRun = new WeakMap();
  const createDecoration = options => vscode.window.createTextEditorDecorationType(options);
  const decorations = {
    File: createDecoration({
      backgroundColor: '#48272E',
      light: { backgroundColor: '#F6DCE1' }
    }),
    Decision: createDecoration({
      backgroundColor: '#39294B',
      light: { backgroundColor: '#EDE0F7' }
    }),
    Branch: createDecoration({
      backgroundColor: '#1E3B2E',
      light: { backgroundColor: '#D9F0E2' }
    }),
    Gap: createDecoration({
      backgroundColor: '#463518',
      light: { backgroundColor: '#F6E8CB' }
    })
  };
  context.subscriptions.push(
    output,
    ...Object.values(decorations),
    ...registerLegend(decorations),
    ...registerLiveCoverage(output, decorations, latestRun),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length) {
        for (const editor of vscode.window.visibleTextEditors) {
          if (editor.document === document && latestRun.has(editor)) {
            applyCoverage(editor, decorations);
          }
        }
      }
    }),
    vscode.commands.registerCommand('covmapTools.helloWorld', () =>
      vscode.window.showInformationMessage('Covmap Tools is running.')
    ),
    vscode.commands.registerCommand('covmapTools.dumpCoverageMapping', () =>
      dumpCoverageMapping(vscode.window.activeTextEditor, output, decorations, latestRun)
    )
  );
}

module.exports = { activate };
