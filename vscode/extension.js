'use strict';

const { spawn } = require('node:child_process');
const { devNull } = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

function runClang(executable, args, cwd, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => output.append(chunk));
    }
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function dumpCoverageMapping(output) {
  const document = vscode.window.activeTextEditor?.document;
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
  const args = [
    '-c', '-fprofile-instr-generate', '-fcoverage-mapping', '-fcoverage-mcdc',
    '-Xclang', '-dump-coverage-mapping', '-o', devNull, file
  ];
  // Pass the filename as an argument, not as interpolated shell code.
  const bashArgs = ['-ic', 'command -v clang >/dev/null || exit 127; exec clang "$@"', 'covmap-tools', ...args];
  output.appendLine(`\n--- Coverage mapping: ${file} ---`);
  output.show(true);

  try {
    const { code, signal } = await runClang(clangPath || 'bash', clangPath ? args : bashArgs, path.dirname(file), output);
    if (!clangPath && code === 127) {
      throw new Error('Could not run clang from the Bash PATH. Set covmapTools.clangPath to a Clang executable.');
    }
    if (code !== 0) {
      throw new Error(`Clang ${signal ? `was terminated by ${signal}` : `exited with code ${code}`}. See the Covmap Tools output.`);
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
  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('covmapTools.helloWorld', () =>
      vscode.window.showInformationMessage('Covmap Tools is running.')
    ),
    vscode.commands.registerCommand('covmapTools.dumpCoverageMapping', () => dumpCoverageMapping(output))
  );
}

module.exports = { activate };
