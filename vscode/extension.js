'use strict';

const vscode = require('vscode');

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('covmapTools.helloWorld', () =>
      vscode.window.showInformationMessage('Covmap Tools is running.')
    )
  );
}

module.exports = { activate };
