'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { devNull, tmpdir } = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { getCoverageCommand } = require('./compilationDatabase');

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

function coverageRecords(document, dump) {
  const records = [];
  const occurrences = new Map();
  const region = /^\s*(?:(Decision|Branch|Gap|Skipped|Expansion),)?File\s+\d+,\s+(\d+):(\d+)\s+->\s+(\d+):(\d+)\s*=/;
  for (const label of dump.replace(/\r?\n$/, '').split(/\r?\n/)) {
    const match = region.exec(label);
    if (!match) {
      records.push({ label });
      continue;
    }
    const [, kind = 'File', startLine, startColumn, endLine, endColumn] = match;
    const start = coveragePosition(document, Number(startLine), Number(startColumn));
    const end = coveragePosition(document, Number(endLine), Number(endColumn));
    if (start && end && start.isBefore(end)) {
      const key = `${kind}:${startLine}:${startColumn}:${endLine}:${endColumn}`;
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      records.push({ kind, label, id: `${key}:${occurrence}`, range: new vscode.Range(start, end) });
    } else {
      records.push({ label });
    }
  }
  return records;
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
  const coverageFlags = [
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
      coverageFlags.push('-ivfsoverlay', overlay);
    }
    const { cwd, args } = await getCoverageCommand(file, coverageFlags, output);
    // Pass the filename as an argument, not as interpolated shell code.
    const bashArgs = ['-ic', 'command -v clang >/dev/null || exit 127; exec clang "$@"', 'covmap-tools', ...args];
    const { code, signal, dump } = await runClang(clangPath || 'bash', clangPath ? args : bashArgs, cwd, output);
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

function isVisible(record, filter) {
  return !filter.hiddenTypes.has(record.kind) && !filter.hiddenRecords.has(record.id);
}

function renderRecords(editor, decorations, records, filter) {
  const kinds = Object.keys(decorations);
  const document = editor.document;
  const boundaries = [];
  for (const record of records) {
    if (record.range && isVisible(record, filter)) {
      const kind = kinds.indexOf(record.kind);
      boundaries.push(
        { offset: document.offsetAt(record.range.start), kind, delta: 1 },
        { offset: document.offsetAt(record.range.end), kind, delta: -1 }
      );
    }
  }
  boundaries.sort((a, b) => a.offset - b.offset);

  // Paint only the highest-priority visible type for each span. Later types win.
  const active = kinds.map(() => 0);
  const spans = [];
  let previous = 0;
  for (const { offset, kind, delta } of boundaries) {
    if (offset > previous) {
      let top = active.length - 1;
      while (top >= 0 && active[top] === 0) top--;
      if (top !== -1) {
        const last = spans[spans.length - 1];
        if (last?.kind === top && last.end === previous) {
          last.end = offset;
        } else {
          spans.push({ kind: top, start: previous, end: offset });
        }
      }
      previous = offset;
    }
    active[kind] += delta;
  }

  const ranges = {};
  for (const { kind, start, end } of spans) {
    (ranges[kinds[kind]] ??= []).push(new vscode.Range(document.positionAt(start), document.positionAt(end)));
  }
  applyCoverage(editor, decorations, ranges);
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function selectRegions(editor, decorations, run, latestRun) {
  if (run.panel) {
    run.panel.reveal(undefined, true);
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'covmapTools.regions', 'Select regions', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true }
  );
  run.panel = panel;
  const { records, filter } = run;
  const types = Object.keys(decorations);
  const selectable = records.filter(record => record.range);
  const controls = [];
  function checkbox(label, rows, available, update) {
    const index = controls.push({ rows, available, update }) - 1;
    const checked = rows.length > 0 && rows.every(record => isVisible(record, filter));
    return `<label><input type="checkbox" data-index="${index}"${checked ? ' checked' : ''}><span>${escapeHtml(label)}</span></label>`;
  }
  function setType(kind, checked) {
    if (checked) filter.hiddenTypes.delete(kind);
    else filter.hiddenTypes.add(kind);
    for (const record of selectable) {
      if (record.kind === kind) filter.hiddenRecords.delete(record.id);
    }
  }
  const all = checkbox('All regions', selectable, () => types.every(kind => !filter.hiddenTypes.has(kind)),
    checked => types.forEach(kind => setType(kind, checked)));
  const groups = types.map(kind => {
    const name = kind === 'File' ? 'Code' : kind;
    return checkbox(`All ${name} regions`, selectable.filter(record => record.kind === kind),
      () => !filter.hiddenTypes.has(kind), checked => setType(kind, checked));
  }).join('');
  const rows = records.map(record => {
    if (!record.range) return `<div><span>${escapeHtml(record.label)}</span></div>`;
    return checkbox(record.label, [record], () => true, checked => {
      if (checked) {
        if (filter.hiddenTypes.delete(record.kind)) {
          for (const sibling of selectable) {
            if (sibling.kind === record.kind) filter.hiddenRecords.add(sibling.id);
          }
        }
        filter.hiddenRecords.delete(record.id);
      } else {
        filter.hiddenRecords.add(record.id);
      }
    });
  }).join('');
  const nonce = randomUUID();
  panel.webview.html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  label { display: block; }
  .dump { white-space: pre-wrap; font-family: var(--vscode-editor-font-family), monospace; }
  .dump > * { display: grid; grid-template-columns: 1.5rem minmax(0, 1fr); align-items: start; min-height: 1em; }
  .dump > * > span { grid-column: 2; }
  .dump input { justify-self: start; }
</style></head>
<body>
${all}${groups}<hr><div class="dump">${rows}</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const inputs = document.querySelectorAll('input[data-index]');
  for (const input of inputs) input.addEventListener('change', () => {
    vscode.postMessage({ type: 'toggle', index: Number(input.dataset.index), checked: input.checked });
  });
  window.addEventListener('message', ({ data }) => {
    data.forEach((state, index) => {
      inputs[index].checked = state.checked;
      inputs[index].indeterminate = state.mixed;
    });
  });
  vscode.postMessage({ type: 'ready' });
</script></body></html>`;
  const messages = panel.webview.onDidReceiveMessage(message => {
    if (latestRun.get(editor) !== run || editor.document.version !== run.version) return;
    if (message?.type === 'toggle' && Number.isInteger(message.index) && typeof message.checked === 'boolean') {
      const control = controls[message.index];
      if (!control) return;
      control.update(message.checked);
      renderRecords(editor, decorations, records, filter);
    } else if (message?.type !== 'ready') {
      return;
    }
    void panel.webview.postMessage(controls.map(({ rows, available }) => {
      const visible = rows.filter(record => isVisible(record, filter)).length;
      return { checked: rows.length ? visible === rows.length : available(), mixed: visible > 0 && visible < rows.length };
    }));
  });
  panel.onDidDispose(() => {
    messages.dispose();
    run.panel = undefined;
  });
}

function registerLegend(decorations) {
  const uri = vscode.Uri.parse('covmap-tools:/Coverage Legend.txt');
  const regions = [
    ['File', '<Code region>'],
    ['Gap', '<Gap region>'],
    ['Branch', '<Branch region>'],
    ['Decision', '<Decision region>'],
    ['Skipped', '<Skipped region>'],
    ['Expansion', '<Expansion region>']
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
  const previous = latestRun.get(editor);
  previous?.panel?.dispose();
  const run = {
    version,
    filter: previous?.filter ?? { hiddenTypes: new Set(), hiddenRecords: new Set() }
  };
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
      run.records = coverageRecords(document, dump);
      renderRecords(editor, decorations, run.records, run.filter);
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
  let watch;

  function updateToolbar() {
    const uri = watch?.editor.document.uri;
    // The workbench sees remote files as vscode-remote URIs and compares their URI paths.
    void vscode.commands.executeCommand('setContext', 'covmapTools.liveCoveragePaths', uri ? [uri.path, uri.fsPath] : []);
  }

  function stop() {
    if (watch) {
      clearTimeout(watch.timer);
      latestRun.get(watch.editor)?.panel?.dispose();
      latestRun.delete(watch.editor);
      applyCoverage(watch.editor, decorations);
      watch = undefined;
      updateToolbar();
    }
  }

  async function editorForCommand(resource) {
    const active = vscode.window.activeTextEditor;
    if (!(resource instanceof vscode.Uri) || active?.document.uri.toString() === resource.toString()) {
      return active;
    }
    const editor = vscode.window.visibleTextEditors.find(candidate =>
      candidate.document.uri.toString() === resource.toString()
    );
    if (isCEditor(editor)) {
      return vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn });
    }
  }

  function start(editor) {
    if (!isCEditor(editor)) {
      vscode.window.showErrorMessage('Covmap Tools: Open a C file to show live coverage mapping.');
      return;
    }
    if (watch?.editor === editor) return;
    stop();
    watch = { editor };
    updateToolbar();
    return refresh(watch);
  }

  async function refresh(state) {
    if (state.running) {
      state.queued = true;
      return state.running;
    }
    state.queued = false;
    state.running = dumpCoverageMapping(state.editor, output, decorations, latestRun, true);
    await state.running;
    state.running = undefined;
    if (watch !== state) {
      return;
    }
    if (state.queued) {
      void refresh(state);
    }
  }

  updateToolbar();
  return [
    { dispose: () => clearTimeout(watch?.timer) },
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (!editor && watch && latestRun.get(watch.editor)?.panel) return;
      if (editor !== watch?.editor) stop();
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
    vscode.commands.registerCommand('covmapTools.selectRegions', async resource => {
      const editor = await editorForCommand(resource);
      if (!isCEditor(editor)) {
        vscode.window.showErrorMessage('Covmap Tools: Open a C file to select regions.');
        return;
      }
      let run = latestRun.get(editor);
      if (!run?.records || run.version !== editor.document.version) {
        if (!watch) {
          watch = { editor };
          updateToolbar();
        }
        clearTimeout(watch.timer);
        const state = watch;
        if (state.running) await state.running;
        if (watch !== state) return;
        run = latestRun.get(editor);
        if (!run || run.version !== editor.document.version || !run.records) {
          await refresh(state);
        }
        if (vscode.window.activeTextEditor !== editor) return;
        run = latestRun.get(editor);
      }
      if (!run?.records?.some(record => record.label) || run.version !== editor.document.version) {
        vscode.window.showInformationMessage('Covmap Tools: No current regions. See the Covmap Tools output.');
        return;
      }
      selectRegions(editor, decorations, run, latestRun);
    }),
    vscode.commands.registerCommand('covmapTools.toggleLiveCoverage', () =>
      watch ? stop() : start(vscode.window.activeTextEditor)
    ),
    vscode.commands.registerCommand('covmapTools.showLiveCoverage', async resource =>
      start(await editorForCommand(resource))
    ),
    vscode.commands.registerCommand('covmapTools.hideLiveCoverage', resource => {
      if (!(resource instanceof vscode.Uri) || watch?.editor.document.uri.toString() === resource.toString()) {
        stop();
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
    }),
    Skipped: createDecoration({
      backgroundColor: '#404040',
      light: { backgroundColor: '#E7E7E7' }
    }),
    Expansion: createDecoration({
      backgroundColor: '#143743',
      light: { backgroundColor: '#CFEFF4' }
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
            latestRun.get(editor).panel?.dispose();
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
