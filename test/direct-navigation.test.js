const { test } = require('node:test');
const assert = require('node:assert/strict');
const { uri, createVscode, loadWithVscode } = require('./helpers/vscode');

function fixture(text = '[LANG:screen.title]', targets = 1, sourceUri = uri('/repo/example.feature')) {
  let hover, command;
  const settings = {};
  const files = new Map();
  const definitions = [], opened = [], messages = [];
  let searches = 0;
  const document = { uri: sourceUri, version: 1, lineCount: 1,
    languageId: 'gherkin', lineAt: () => ({ text }) };
  const vscode = createVscode({
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    MarkdownString: class {
      constructor(value = '') { this.value = value; }
      appendText(text) { this.value += text; }
    },
    Hover: class { constructor(contents, range) { Object.assign(this, { contents, range }); } },
    ProgressLocation: { Notification: 15 },
    commands: { registerCommand: (id, handler) => { assert.equal(id, 'tooliumResources.openResource'); command = handler; return {}; } },
    languages: {
      registerDefinitionProvider: (selector, provider) => { definitions.push({ selector, provider }); return {}; },
      registerHoverProvider: (_, provider) => { hover = provider; return {}; }
    },
    workspace: {
      getWorkspaceFolder: () => ({ uri: uri('/repo') }),
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
      asRelativePath: target => target.path,
      findFiles: async pattern => {
        searches++;
        if (pattern.pattern === '**/*.json') {
          return [...files.keys()].filter(path => path.endsWith('.json')).map(uri);
        }
        return Array.from({ length: targets }, (_, i) => uri(`/repo/${i}.yml`));
      },
      openTextDocument: async target => {
        const text = files.get(target.path) ?? (target.path.endsWith('.yml') ? 'screen:\n  title: Value' : undefined);
        if (text === undefined) throw Error('File not found');
        return { getText: () => text,
          positionAt: character => ({ line: 1, character }), getWordRangeAtPosition: () => undefined };
      }
    },
    window: {
      activeTextEditor: { document, selection: { active: { line: 0, character: 3 } } },
      withProgress: async (_, work) => work({}, { isCancellationRequested: false }),
      showQuickPick: async items => items[1],
      showTextDocument: async (target, options) => opened.push({ target, options }),
      showInformationMessage: message => messages.push(message),
      showErrorMessage: message => { throw Error(message); }
    }
  });
  loadWithVscode('extension', vscode).activate({ subscriptions: [] });
  return { hover, command, definitions, settings, files, opened, messages, document, searches: () => searches };
}

test('hover keeps the direct link without lookup for dynamic paths and unsupported preview kinds', () => {
  for (const text of ['[LANG:screen.<name>]', '[CONF:screen.<name>]', '[POE:screen:<name>]',
    '[FILE:a.txt]', '[FILE_UTF8:a.txt]', '[BASE64:a.txt]', '[TOOLIUM:Section_<name>]']) {
    const f = fixture(text);
    const result = f.hover.provideHover(f.document, { line: 0, character: 3 });
    assert.match(result.contents.value, /command:tooliumResources.openResource/);
    assert.deepEqual(result.contents.isTrusted, { enabledCommands: ['tooliumResources.openResource'] });
    assert.equal(f.searches(), 0);
  }
  const f = fixture('[LANG:screen.title');
  assert.equal(f.hover.provideHover(f.document, { line: 0, character: 3 }), undefined);
});

test('POE hover previews definitions from the winning prefix across files', async () => {
  const f = fixture('[POE:screen:title]');
  f.settings.poeditorKeyField = 'id';
  f.settings.poeditorSearchType = 'contains';
  f.settings.poeditorPrefixes = ['mobile.'];
  f.files.set('/repo/a.json', '[{"id":"screen:title","definition":"Default"}]');
  f.files.set('/repo/b.json', '[{"id":"screen:mobile.title.extra","definition":"Mobile"}]');
  const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, { isCancellationRequested: false });
  assert.equal(result.contents[0].value, '/repo/b.json · Mobile');
  assert.match(result.contents[1].value, /\[Open resource\]/);
});

test('TOOLIUM hover previews explicit values in both files using the navigation syntax', async () => {
  const f = fixture('[TOOLIUM:Capabilities_selenoid:options]');
  f.files.set('/repo/acceptance/settings/toolium.cfg', '[Capabilities]\r\nselenoid___options = browser:chrome\r\n');
  f.files.set('/repo/acceptance/settings/local-toolium.cfg', '[Capabilities]\nselenoid___options: browser=edge');
  const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, { isCancellationRequested: false });
  assert.equal(result.contents[0].value, [
    '/repo/acceptance/settings/local-toolium.cfg · browser=edge',
    '/repo/acceptance/settings/toolium.cfg · browser:chrome'
  ].join('\n\n'));
  assert.match(result.contents[1].value, /\[Open resource\]/);
});

test('CONF hover previews full scalar paths from eligible files and keeps Open resource', async () => {
  const position = { line: 0, character: 3 };
  const token = { isCancellationRequested: false };
  for (const [path, expected] of [
    ['screen.items.-1', '/repo/global-properties.json · false\n\n/repo/qa-properties.json · null'],
    ['screen.items', undefined],
    ['screen.missing', undefined]
  ]) {
    const f = fixture(`[CONF:${path}]`);
    f.files.set('/repo/global-properties.json', '{"screen":{"items":[true,false]}}');
    f.files.set('/repo/qa-properties.json', '{"screen":{"items":[null]}}');
    f.files.set('/repo/qa-private-properties.json', '{"screen":{"items":["excluded"]}}');
    const result = await f.hover.provideHover(f.document, position, token);
    const [preview, link] = Array.isArray(result.contents) ? result.contents : [undefined, result.contents];
    assert.equal(preview?.value, expected);
    assert.match(link.value, /\[Open resource\]/);
  }
});

test('LANG hover uses the local language, honors an explicit language, and lists available translations', async () => {
  const position = { line: 0, character: 3 };
  for (const [suffix, local, expected] of [
    ['', 'es', 'es · Enviar'],
    ['::en', 'es', 'en · Send'],
    ['', '', 'en · Send\n\nes · Enviar'],
    ['::fr', 'es', undefined]
  ]) {
    const f = fixture(`[LANG:screen.title${suffix}]`);
    f.files.set('/repo/0.yml', 'screen:\n  title:\n    en: Send\n    es: Enviar');
    f.files.set('/repo/acceptance/settings/toolium.cfg', '[TestExecution]\nlanguage = en');
    f.files.set('/repo/acceptance/settings/local-toolium.cfg', `[TestExecution]\nlanguage: ${local}`);
    const result = await f.hover.provideHover(f.document, position, { isCancellationRequested: false });
    const [preview, link] = Array.isArray(result.contents) ? result.contents : [undefined, result.contents];
    assert.equal(preview?.value, expected);
    assert.match(link.value, /\[Open resource\]/);
    assert.deepEqual(link.isTrusted, { enabledCommands: ['tooliumResources.openResource'] });
  }
});

test('placeholder Go to Definition requires opt-in and uses the resource resolver', async () => {
  const f = fixture();
  const { provider } = f.definitions.find(({ selector }) =>
    selector.some(item => item.pattern === '**/*.feature'));
  const position = { line: 0, character: 3 };
  const token = { isCancellationRequested: false };
  assert.equal(await provider.provideDefinition(f.document, position, token), undefined);
  assert.equal(f.searches(), 0);

  f.settings.enablePlaceholderDefinitionNavigation = true;
  const links = await provider.provideDefinition(f.document, position, token);
  assert.equal(links[0].targetUri.path, '/repo/0.yml');
});

test('direct command opens a single result and selects among multiple results', async () => {
  const single = fixture('LANG:screen.title');
  await single.command();
  assert.equal(single.opened[0].target.path, '/repo/0.yml');
  const multiple = fixture(undefined, 2);
  await multiple.command();
  assert.equal(multiple.opened[0].target.path, '/repo/1.yml');
});

test('hover command validates source version and placeholder before resolving', async () => {
  const f = fixture();
  const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, { isCancellationRequested: false });
  const encoded = result.contents[1].value.match(/\?([^)]*)\)/)[1];
  const searches = f.searches();
  const [request] = JSON.parse(decodeURIComponent(encoded));
  f.document.version++;
  await f.command(request);
  assert.equal(f.searches(), searches);
  f.document.version--;
  await f.command({ ...request, text: '[LANG:other]' });
  assert.equal(f.searches(), searches);
  await f.command(request);
  assert.equal(f.opened.length, 1);
});

test('hover command preserves the source URI and placeholder through both query decodes', async () => {
  const placeholder = '[LANG:screen.title%20]';
  for (const [path, serialized] of [
    ['/c:/My Project/example#100%.feature', 'file:///c%3A/My%20Project/example%23100%25.feature'],
    ['/repo/My Project/example#100%.feature', 'file:///repo/My%20Project/example%23100%25.feature']
  ]) {
    const f = fixture(placeholder, 1, { ...uri(path), toString: () => serialized });
    const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, { isCancellationRequested: false });
    const encoded = result.contents.value.match(/\?([^)]*)\)/)[1];
    const [request] = JSON.parse(decodeURIComponent(decodeURIComponent(encoded)));
    assert.equal(request.uri, serialized);
    assert.equal(request.text, placeholder);
    await f.command(request);
    assert.equal(f.opened[0].target.path, '/repo/0.yml');
  }
});

test('direct command explains missing references and missing targets', async () => {
  const noReference = fixture('plain text');
  await noReference.command();
  assert.equal(noReference.searches(), 0);
  assert.equal(noReference.messages.length, 1);
  const noTarget = fixture(undefined, 0);
  await noTarget.command();
  assert.equal(noTarget.opened.length, 0);
  assert.equal(noTarget.messages.length, 1);
});
