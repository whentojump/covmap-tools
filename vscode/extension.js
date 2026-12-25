'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { devNull, tmpdir } = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const vscode = require('vscode');
const { getCoverageCommand } = require('./compilationDatabase');

const defaultColors = {
  File: { dark: '#333333', light: '#EFEFEF' },
  Decision: { dark: '#513B69', light: '#EDE0F7' },
  Branch: { dark: '#2B523F', light: '#D9F0E2' },
  Gap: { dark: '#382D1A', light: '#F9EFD9' },
  Skipped: { dark: '#39242A', light: '#F9E7EB' },
  Expansion: { dark: '#214C5C', light: '#CFEFF4' }
};
const legendOrder = ['File', 'Gap', 'Branch', 'Decision', 'Skipped', 'Expansion'];
const layerOrder = ['Expansion', 'Branch', 'Decision', 'Skipped', 'Gap', 'File'];
const preferencesKey = 'regionPreferences';

function regionName(kind) {
  return kind === 'File' ? 'Code' : kind;
}

function isColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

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
    const stderr = [];
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout.push(chunk);
      output.append(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr.push(chunk);
      output.append(chunk);
    });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, dump: stdout.join(''), diagnostics: stderr.join('') }));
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
    const run = flags => runClang(clangPath || 'bash', clangPath ? flags :
      ['-ic', 'command -v clang >/dev/null || exit 127; exec clang "$@"', 'covmap-tools', ...flags], cwd, output);
    let result = await run(args);
    const unsupportedMcdc = /^(?:[^:\n]+: )?error: (?:unknown|unsupported) (?:argument|option)[: ]+'-fcoverage-mcdc'(?=\s|$)/m;
    if (result.code === 1 && unsupportedMcdc.test(stripVTControlCharacters(result.diagnostics))) {
      output.appendLine('Clang rejected -fcoverage-mcdc; retrying once without MC/DC coverage.');
      const retryArgs = args.slice();
      retryArgs.splice(retryArgs.lastIndexOf('-fcoverage-mcdc'), 1);
      result = await run(retryArgs);
    }
    const { code, signal, dump } = result;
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

function renderRecords(document, decorations, records, filter) {
  const boundaries = [];
  for (const record of records) {
    if (record.range && isVisible(record, filter)) {
      const kind = layerOrder.indexOf(record.kind);
      boundaries.push(
        { offset: document.offsetAt(record.range.start), kind, delta: 1 },
        { offset: document.offsetAt(record.range.end), kind, delta: -1 }
      );
    }
  }
  boundaries.sort((a, b) => a.offset - b.offset);

  // Paint only the highest-priority visible type for each span.
  const active = layerOrder.map(() => 0);
  const spans = [];
  let previous = 0;
  for (const { offset, kind, delta } of boundaries) {
    if (offset > previous) {
      const top = active.findIndex(count => count > 0);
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
    (ranges[layerOrder[kind]] ??= []).push(new vscode.Range(document.positionAt(start), document.positionAt(end)));
  }
  for (const editor of vscode.window.visibleTextEditors) {
    if (editor.document === document) applyCoverage(editor, decorations, ranges);
  }
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function selectRegions(document, decorations, run, latestRun) {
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
  const all = checkbox('All regions', selectable, () => layerOrder.every(kind => !filter.hiddenTypes.has(kind)),
    checked => layerOrder.forEach(kind => setType(kind, checked)));
  const groups = layerOrder.map(kind => {
    return checkbox(`All ${regionName(kind)} regions`, selectable.filter(record => record.kind === kind),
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
    if (latestRun.get(document) !== run || document.version !== run.version) return;
    if (message?.type === 'toggle' && Number.isInteger(message.index) && typeof message.checked === 'boolean') {
      const control = controls[message.index];
      if (!control) return;
      control.update(message.checked);
      renderRecords(document, decorations, records, filter);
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

function paintLegend(editor, decorations) {
  const ranges = Object.fromEntries(
    legendOrder.map((kind, index) => [kind, [editor.document.lineAt(index * 2).range]])
  );
  applyCoverage(editor, decorations, ranges);
}

function registerLegend(decorations, uri) {
  return [
    vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
      provideTextDocumentContent: () => legendOrder.map(kind => `<${regionName(kind)} region>`).join('\n\n')
    }),
    vscode.commands.registerCommand('covmapTools.showLegend', async () => {
      const document = await vscode.workspace.openTextDocument(uri);
      paintLegend(await vscode.window.showTextDocument(document), decorations);
    })
  ];
}

function registerRegionConfiguration(storage, preferences, repaintColors) {
  let panel;
  return [
    { dispose: () => panel?.dispose() },
    vscode.commands.registerCommand('covmapTools.configure', () => {
      if (panel) {
        panel.reveal();
        return;
      }
      panel = vscode.window.createWebviewPanel('covmapTools.configure', 'Configure Coverage Mapping',
        vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [] });
      const rows = layerOrder.map(kind => {
        const { visible, light, dark } = preferences[kind];
        const name = regionName(kind);
        return `<tr data-kind="${kind}"><th scope="row">${name}</th>
          <td><input type="checkbox" data-setting="visible" aria-label="Show ${name} by default"${visible ? ' checked' : ''}></td>
          <td><input type="color" data-setting="light" aria-label="${name} light theme color" value="${light}"></td>
          <td><input type="color" data-setting="dark" aria-label="${name} dark theme color" value="${dark}"></td></tr>`;
      }).join('');
      const nonce = randomUUID();
      const messages = panel.webview.onDidReceiveMessage(async message => {
        const restore = message?.type === 'restoreDefaults';
        if (restore) {
          const changed = [];
          for (const [kind, colors] of Object.entries(defaultColors)) {
            const { light, dark } = preferences[kind];
            if (light !== colors.light || dark !== colors.dark) changed.push(kind);
            preferences[kind] = { ...colors, visible: true };
          }
          repaintColors(changed);
          void panel.webview.postMessage(preferences);
        } else {
          if (!message || !Object.keys(defaultColors).includes(message.kind)) return;
          const { kind, setting, value } = message;
          if (setting === 'visible' ? typeof value !== 'boolean'
            : (setting !== 'light' && setting !== 'dark') || !isColor(value)) return;
          if (preferences[kind][setting] === value) return;
          preferences[kind][setting] = value;
          if (setting !== 'visible') repaintColors([kind]);
        }
        try {
          await storage.update(preferencesKey, restore ? undefined : preferences);
        } catch (error) {
          vscode.window.showErrorMessage(`Covmap Tools: Changes apply for this session, but could not be saved: ${error.message}`);
        }
      });
      panel.onDidDispose(() => {
        messages.dispose();
        panel = undefined;
      });
      panel.webview.html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  th, td { padding: 4px 10px; text-align: left; }
  td { text-align: center; }
  dialog { color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 5px 10px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
</style></head>
<body><h1>Configure Coverage Mapping</h1>
<p>Visibility defaults apply to newly opened files. Colors update immediately.</p>
<table><thead><tr><th scope="col">Region</th><th scope="col">Visible by default</th>
<th scope="col">Light theme</th><th scope="col">Dark theme</th></tr></thead><tbody>${rows}</tbody></table>
<p><button type="button" id="restore">Restore defaults</button></p>
<dialog aria-labelledby="restore-title"><form method="dialog">
  <h2 id="restore-title">Restore defaults?</h2>
  <p>This resets all colors and makes all region types visible by default in newly opened files.</p>
  <button value="cancel" autofocus>Cancel</button>
  <button value="restore" id="confirm-restore">Restore defaults</button>
</form></dialog>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.getElementById('restore').addEventListener('click', () => document.querySelector('dialog').showModal());
  document.getElementById('confirm-restore').addEventListener('click', () => vscode.postMessage({ type: 'restoreDefaults' }));
  window.addEventListener('message', ({ data }) => {
    for (const input of document.querySelectorAll('input[data-setting]')) {
      const value = data[input.closest('tr').dataset.kind][input.dataset.setting];
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
    }
  });
  document.querySelector('table').addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement)) return;
    vscode.postMessage({
      kind: target.closest('tr').dataset.kind, setting: target.dataset.setting,
      value: target.type === 'checkbox' ? target.checked : target.value
    });
  });
</script></body></html>`;
    })
  ];
}

function isCFile(document) {
  return document?.languageId === 'c' && document.uri.scheme === 'file';
}

async function readCoverageRecords(document, output, version, snapshot) {
  const file = document.uri.fsPath;
  output.appendLine(`\n--- Coverage mapping: ${file} ---`);
  if (snapshot === undefined) output.show(true);
  try {
    const dump = await compileCoverage(file, snapshot, output);
    if (document.version === version && !document.isClosed) return coverageRecords(document, dump);
  } catch (error) {
    const message = `Could not dump coverage mapping: ${error.message}`;
    output.appendLine(`\n${message}`);
    if (snapshot === undefined) vscode.window.showErrorMessage(`Covmap Tools: ${message}`);
  }
}

function createSnapshotLoader(output) {
  const snapshots = new WeakMap();
  return (document, refresh = false) => {
    const version = document.version;
    const cached = snapshots.get(document);
    if (cached?.version === version && (!refresh || !cached.settled)) return cached.records;
    const snapshot = { version, settled: false };
    snapshot.records = readCoverageRecords(document, output, version, document.getText())
      .finally(() => { snapshot.settled = true; });
    snapshots.set(document, snapshot);
    return snapshot.records;
  };
}

function registerCoverageHover(loadSnapshot) {
  return vscode.languages.registerHoverProvider({ language: 'c', scheme: 'file' }, {
    async provideHover(document, position, token) {
      if (token.isCancellationRequested) return;
      const version = document.version;
      const records = await loadSnapshot(document);
      if (!records || token.isCancellationRequested || document.version !== version || document.isClosed) return;
      const labels = records.filter(({ range }) =>
        range && !position.isBefore(range.start) && position.isBefore(range.end)
      ).map(({ label }) => label);
      if (!labels.length) return;
      const contents = new vscode.MarkdownString('**Coverage mapping region(s)**\n\n');
      contents.appendCodeblock(labels.join('\n'));
      return new vscode.Hover(contents, new vscode.Range(position, position));
    }
  });
}

async function dumpCoverageMapping(document, output, decorations, latestRun, defaultVisibility, loadSnapshot, live) {
  if (!isCFile(document)) {
    vscode.window.showErrorMessage('Covmap Tools: Open a C file to dump its coverage mapping.');
    return;
  }
  if (!live && document.isDirty) {
    vscode.window.showErrorMessage('Covmap Tools: Save the C file before dumping its coverage mapping.');
    return;
  }

  const version = document.version;
  const previous = latestRun.get(document);
  previous?.panel?.dispose();
  const run = {
    version,
    filter: previous?.filter ?? { hiddenTypes: new Set(defaultVisibility.get(document)), hiddenRecords: new Set() }
  };
  latestRun.set(document, run);
  renderRecords(document, decorations, [], run.filter);
  const records = await (live ? loadSnapshot(document, true) : readCoverageRecords(document, output, version));
  if (records && latestRun.get(document) === run && document.version === version && !document.isClosed) {
    run.records = records;
    renderRecords(document, decorations, records, run.filter);
  }
}

function registerLiveCoverage(decorations, latestRun, dump) {
  const watches = new Map();

  function updateToolbar() {
    // The workbench sees remote files as vscode-remote URIs and compares their URI paths.
    const paths = [...watches.keys()].flatMap(({ uri }) => [uri.path, uri.fsPath]);
    void vscode.commands.executeCommand('setContext', 'covmapTools.liveCoveragePaths', paths);
  }

  function stop(document) {
    const state = watches.get(document);
    if (state) {
      clearTimeout(state.timer);
      watches.delete(document);
      updateToolbar();
    }
    const run = latestRun.get(document);
    if (!run) return;
    latestRun.delete(document);
    run.panel?.dispose();
    renderRecords(document, decorations, [], run.filter);
  }

  function documentForCommand(resource) {
    const active = vscode.window.activeTextEditor?.document;
    if (!(resource instanceof vscode.Uri) || active?.uri.toString() === resource.toString()) {
      return active;
    }
    return vscode.workspace.textDocuments.find(document =>
      document.uri.toString() === resource.toString()
    );
  }

  function watchDocument(document) {
    let state = watches.get(document);
    if (!state) {
      state = { document };
      watches.set(document, state);
      updateToolbar();
    }
    return state;
  }

  function start(document) {
    if (!isCFile(document)) {
      vscode.window.showErrorMessage('Covmap Tools: Open a C file to show live coverage mapping.');
      return;
    }
    if (!watches.has(document)) return refresh(watchDocument(document));
  }

  async function refresh(state) {
    if (state.running) {
      state.queued = true;
      return state.running;
    }
    state.queued = false;
    state.running = dump(state.document, true);
    await state.running;
    state.running = undefined;
    if (watches.get(state.document) !== state) {
      return;
    }
    if (state.queued) {
      void refresh(state);
    }
  }

  updateToolbar();
  return [
    { dispose: () => {
      for (const { timer } of watches.values()) clearTimeout(timer);
      watches.clear();
    } },
    vscode.workspace.onDidCloseTextDocument(stop),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (!contentChanges.length) return;
      const run = latestRun.get(document);
      if (run) {
        run.panel?.dispose();
        renderRecords(document, decorations, [], run.filter);
      }
      const state = watches.get(document);
      if (!state) return;
      clearTimeout(state.timer);
      state.queued = false;
      state.timer = setTimeout(() => { void refresh(state); }, 500);
    }),
    vscode.commands.registerCommand('covmapTools.selectRegions', async resource => {
      const document = documentForCommand(resource);
      if (!isCFile(document)) {
        vscode.window.showErrorMessage('Covmap Tools: Open a C file to select regions.');
        return;
      }
      let run = latestRun.get(document);
      if (!run?.records || run.version !== document.version) {
        const state = watchDocument(document);
        clearTimeout(state.timer);
        if (state.running) await state.running;
        if (watches.get(document) !== state) return;
        run = latestRun.get(document);
        if (!run || run.version !== document.version || !run.records) {
          await refresh(state);
        }
        if (watches.get(document) !== state) return;
        run = latestRun.get(document);
      }
      if (!run?.records?.some(record => record.label) || run.version !== document.version) {
        vscode.window.showInformationMessage('Covmap Tools: No current regions. See the Covmap Tools output.');
        return;
      }
      selectRegions(document, decorations, run, latestRun);
    }),
    vscode.commands.registerCommand('covmapTools.toggleLiveCoverage', () => {
      const document = documentForCommand();
      return watches.has(document) ? stop(document) : start(document);
    }),
    vscode.commands.registerCommand('covmapTools.showLiveCoverage', resource =>
      start(documentForCommand(resource))
    ),
    vscode.commands.registerCommand('covmapTools.hideLiveCoverage', resource =>
      stop(documentForCommand(resource))
    )
  ];
}

function activate(context) {
  const output = vscode.window.createOutputChannel('Covmap Tools');
  const loadSnapshot = createSnapshotLoader(output);
  const latestRun = new WeakMap();
  const defaultVisibility = new WeakMap();
  const legend = vscode.Uri.parse('covmap-tools:/Coverage Legend.txt');
  const stored = context.globalState.get(preferencesKey);
  const preferences = Object.fromEntries(Object.entries(defaultColors).map(([kind, colors]) => {
    const saved = stored?.[kind];
    return [kind, {
      visible: saved?.visible !== false,
      dark: isColor(saved?.dark) ? saved.dark : colors.dark,
      light: isColor(saved?.light) ? saved.light : colors.light
    }];
  }));
  function rememberVisibility(document) {
    if (isCFile(document) && !defaultVisibility.has(document)) {
      defaultVisibility.set(document, Object.keys(preferences).filter(kind => !preferences[kind].visible));
    }
  }
  vscode.workspace.textDocuments.forEach(rememberVisibility);

  function createDecoration(kind) {
    const { dark, light } = preferences[kind];
    return vscode.window.createTextEditorDecorationType({ backgroundColor: dark, light: { backgroundColor: light } });
  }
  const decorations = Object.fromEntries(Object.keys(preferences).map(kind => [kind, createDecoration(kind)]));
  function repaint(editors) {
    for (const editor of editors) {
      if (editor.document.uri.toString() === legend.toString()) paintLegend(editor, decorations);
    }
    for (const document of new Set(editors.map(editor => editor.document))) {
      const run = latestRun.get(document);
      if (run?.records && document.version === run.version) {
        renderRecords(document, decorations, run.records, run.filter);
      }
    }
  }
  const dump = (document, live) => {
    rememberVisibility(document);
    return dumpCoverageMapping(document, output, decorations, latestRun, defaultVisibility, loadSnapshot, live);
  };
  context.subscriptions.push(
    output,
    { dispose: () => Object.values(decorations).forEach(decoration => decoration.dispose()) },
    vscode.workspace.onDidOpenTextDocument(rememberVisibility),
    vscode.window.onDidChangeVisibleTextEditors(repaint),
    ...registerLegend(decorations, legend),
    ...registerRegionConfiguration(context.globalState, preferences, kinds => {
      for (const kind of kinds) {
        const old = decorations[kind];
        decorations[kind] = createDecoration(kind);
        old.dispose();
      }
      if (kinds.length) repaint(vscode.window.visibleTextEditors);
    }),
    ...registerLiveCoverage(decorations, latestRun, dump),
    registerCoverageHover(loadSnapshot),
    vscode.commands.registerCommand('covmapTools.helloWorld', () =>
      vscode.window.showInformationMessage('Covmap Tools is running.')
    ),
    vscode.commands.registerCommand('covmapTools.dumpCoverageMapping', () =>
      dump(vscode.window.activeTextEditor?.document)
    )
  );
}

module.exports = { activate };
