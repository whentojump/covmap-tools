'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

let cached;

async function findDatabase(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    for (const name of ['compile_commands.json', 'build/compile_commands.json', 'compile_flags.txt']) {
      const database = path.join(dir, name);
      let stat;
      try {
        stat = await fs.stat(database);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        throw error;
      }
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (cached?.database === database && cached.stamp === stamp) return cached;
      try {
        const contents = (await fs.readFile(database, 'utf8')).replace(/^\uFEFF/, '');
        const base = path.dirname(database);
        if (name === 'compile_flags.txt') {
          const flags = contents.split('\n').map(line => line.trim()).filter(Boolean);
          cached = { database, stamp, cwd: base, flags };
          return cached;
        }
        const entries = JSON.parse(contents);
        if (!Array.isArray(entries) || entries.some(entry =>
          typeof entry?.file !== 'string' || typeof entry.directory !== 'string' ||
          !(Array.isArray(entry.arguments)
            ? entry.arguments.length > 0 && entry.arguments.every(arg => typeof arg === 'string')
            : typeof entry.command === 'string')
        )) {
          throw new Error('Expected an array of compile command entries.');
        }
        const commands = new Map();
        for (const entry of entries) {
          const cwd = path.resolve(base, entry.directory);
          const source = path.resolve(cwd, entry.file);
          if (!commands.has(source)) commands.set(source, { entry, cwd });
        }
        cached = { database, stamp, commands };
        return cached;
      } catch (error) {
        throw new Error(`Cannot read ${database}: ${error.message}`);
      }
    }
    if (dir === path.dirname(dir)) return;
  }
}

// Parse Unix command strings as arguments only; never evaluate them in a shell.
function splitCommand(text, responseFile = false) {
  const args = [];
  let quote = '', word = '', started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!quote && /\s/.test(char)) {
      if (started) args.push(word);
      word = '';
      started = false;
    } else if (char === '\\' && (quote !== "'" || responseFile)) {
      const next = text[i + 1];
      if (next === undefined) throw new Error('Incomplete escape in compile command.');
      if (quote !== '"' || responseFile || ['"', '\\', '$', '`', '\n'].includes(next)) {
        i++;
        if (next !== '\n' || responseFile) {
          word += next;
          started = true;
        }
      } else {
        word += char;
      }
    } else if (char === quote) {
      quote = '';
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
      started = true;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error('Unterminated quote in compile command.');
  if (started) args.push(word);
  return args;
}

async function expandResponses(args, cwd, stack = []) {
  const expanded = [];
  for (const arg of args) {
    if (arg.startsWith('@') && arg.length > 1) {
      const filename = path.resolve(cwd, arg.slice(1));
      if (stack.includes(filename) || stack.length >= 32) {
        throw new Error(`Recursive or deeply nested response file: ${filename}`);
      }
      const contents = await fs.readFile(filename, 'utf8');
      expanded.push(...await expandResponses(splitCommand(contents.replace(/^\uFEFF/, ''), true),
        cwd, [...stack, filename]));
    } else {
      expanded.push(arg);
    }
  }
  return expanded;
}

const actions = new Set(['-c', '-S', '-E', '-fsyntax-only', '--analyze', '-emit-ast', '-emit-llvm']);
const outputs = new Set(['-o', '--output', '-MF', '-MT', '-MQ', '-MJ', '-dependency-file',
  '-serialize-diagnostics', '--serialize-diagnostics', '-fdiagnostics-serialization-file',
  '-dumpdir', '-dumpbase', '-dumpbase-ext']);
const outputMode = /^(?:-M(?:M|D|MD|G|P)?|-save-temps(?:=.*)?|-ftime-trace(?:=.*)?|-fsave-optimization-record(?:=.*)?|-foptimization-record-(?:file|passes|format)=.*|--coverage|-ftest-coverage|-fprofile-arcs|-fprofile-generate(?:=.*)?|-fprofile-instr-generate(?:=.*)?|-f(?:no-)?coverage-(?:mapping|mcdc))$/;

function coverageArguments(args, cwd, file, coverageFlags) {
  const result = [];
  let foundSource = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (!foundSource && i === args.length - 2 && path.resolve(cwd, args[i + 1]) === file) {
        foundSource = true;
      } else if (i !== args.length - 1) {
        throw new Error('Expected only the selected C file after --.');
      }
      break;
    }
    if (outputs.has(arg)) {
      if (++i === args.length) throw new Error(`Missing value for ${arg}.`);
    } else if (arg === '-Wp,-MD' || arg === '-Wp,-MMD') {
      throw new Error(`Cannot safely reuse ${arg}; use a driver dependency flag instead.`);
    } else if (/^-Wp,-M(?:D|MD),[^,]+$/.test(arg) || actions.has(arg) || outputMode.test(arg) ||
      /^(?:-M[FTQJ].+|(?:--output|--?serialize-diagnostics|-dependency-file|-fdiagnostics-serialization-file)=.*|-o(?!bjc|bject|ffload|penmp|pt-record).+)$/.test(arg)) {
      continue;
    } else if (arg === '-Xclang' || arg === '-Xpreprocessor' || arg === '-mllvm') {
      if (++i === args.length) throw new Error(`Missing value for ${arg}.`);
      const value = args[i];
      if (arg === '-Xclang' && value === '-dump-coverage-mapping') continue;
      result.push(arg, value);
    } else if (!arg.startsWith('-') && path.resolve(cwd, arg) === file) {
      if (foundSource) throw new Error('The compile command lists the selected C file more than once.');
      foundSource = true;
      result.push(file);
    } else {
      result.push(arg);
    }
  }
  if (!foundSource) throw new Error('The compile command does not name the selected C file as an input.');
  return [...result, ...coverageFlags, ...(result.includes(file) ? [] : ['--', file])];
}

async function getCoverageCommand(file, coverageFlags, output) {
  file = path.resolve(file);
  const found = await findDatabase(file);
  if (!found) return { cwd: path.dirname(file), args: [...coverageFlags, file] };
  const { database, commands } = found;
  try {
    let cwd, args;
    if (found.flags) {
      cwd = found.cwd;
      args = [...await expandResponses(found.flags, cwd), file];
    } else {
      const command = commands.get(file);
      if (!command) {
        output.appendLine(`No entry for ${file} in ${database}; using default flags.`);
        return { cwd: path.dirname(file), args: [...coverageFlags, file] };
      }
      cwd = command.cwd;
      const { entry } = command;
      args = entry.arguments ?? splitCommand(entry.command);
      let compiler = 0;
      while (/^(?:ccache|sccache|distcc)(?:\.exe)?$/.test(path.basename(args[compiler] ?? ''))) {
        if (!args[compiler + 1] || args[compiler + 1].startsWith('-') ||
          path.resolve(cwd, args[compiler + 1]) === file) break;
        compiler++;
      }
      if (!args[compiler] || args[compiler].startsWith('-') || args[compiler].includes('=') ||
        /^(?:sh|bash|dash|zsh|env|cmd(?:\.exe)?)$/.test(path.basename(args[compiler]))) {
        throw new Error('Expected a compiler invocation, not a shell command.');
      }
      args = await expandResponses(args.slice(compiler + 1), cwd);
    }
    const flags = coverageArguments(args, cwd, file, coverageFlags);
    output.appendLine(`Using compile flags from ${database} (working directory: ${cwd}).`);
    return { cwd, args: flags };
  } catch (error) {
    throw new Error(`Cannot use the compile command in ${database}: ${error.message}`);
  }
}

module.exports = { getCoverageCommand };
