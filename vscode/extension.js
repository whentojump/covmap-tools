'use strict';

const { spawn } = require('node:child_process');
const { devNull } = require('node:os');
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

async function dumpCoverageMapping(output, decorations, latestRun) {
  const editor = vscode.window.activeTextEditor;
  const document = editor?.document;
  if (!document || document.languageId !== 'c' || document.uri.scheme !== 'file') {
    vscode.window.showErrorMessage('Covmap Tools: Open a C file to dump its coverage mapping.');
    return;
  }
  if (document.isDirty) {
    vscode.window.showErrorMessage('Covmap Tools: Save the C file before dumping its coverage mapping.');
    return;
  }

  const clangPath = vscode.workspace.getConfiguration('covmapTools').get('clangPath');
  if (clangPath && !path.isAbsolute(clangPath)) {
    vscode.window.showErrorMessage('Covmap Tools: covmapTools.clangPath must be an absolute path.');
    return;
  }

  const file = document.uri.fsPath;
  const version = document.version;
  const run = Symbol();
  latestRun.set(editor, run);
  applyCoverage(editor, decorations);
  const args = [
    '-c', '-fprofile-instr-generate', '-fcoverage-mapping', '-fcoverage-mcdc',
    '-Xclang', '-dump-coverage-mapping', '-o', devNull, file
  ];
  // Pass the filename as an argument, not as interpolated shell code.
  const bashArgs = ['-ic', 'command -v clang >/dev/null || exit 127; exec clang "$@"', 'covmap-tools', ...args];
  output.appendLine(`\n--- Coverage mapping: ${file} ---`);
  output.show(true);

  try {
    const { code, signal, dump } = await runClang(clangPath || 'bash', clangPath ? args : bashArgs, path.dirname(file), output);
    if (!clangPath && code === 127) {
      throw new Error('Could not run clang from the Bash PATH. Set covmapTools.clangPath to a Clang executable.');
    }
    if (code !== 0) {
      throw new Error(`Clang ${signal ? `was terminated by ${signal}` : `exited with code ${code}`}. See the Covmap Tools output.`);
    }
    if (latestRun.get(editor) === run && document.version === version && !document.isClosed) {
      applyCoverage(editor, decorations, coverageRanges(document, dump));
    }
  } catch (error) {
    const message = error.code === 'ENOENT' && clangPath
      ? `Clang executable not found: ${clangPath}.`
      : `Could not dump coverage mapping: ${error.message}`;
    output.appendLine(`\n${message}`);
    vscode.window.showErrorMessage(`Covmap Tools: ${message}`);
  }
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
      dumpCoverageMapping(output, decorations, latestRun)
    )
  );
}

module.exports = { activate };
