// build/test-reference-folders.mjs — the file/folder/conversation category search (issue #1, item 30).
//
// WHAT THIS PINS
//   1. `@文件:` / `@文件夹:` / `@对话:` (and English + the IME's full-width colon) narrow the list, and
//      the 收起 row goes back to the unfiltered menu.
//   2. The unfiltered menu groups by domain with a preview, so a folder flood cannot hide files.
//   3. Native picks are handed back UNTOUCHED — insertion, folder drill-down, quoting and any other
//      source keep working — and unload restores every original hook.
//   4. The page really loads: client.js parses, registers its ModuleLoader factory, and the category
//      region extracted FROM THAT BUNDLE is the code under test.
//
// THE SUBJECT IS THE PACKAGED BUNDLE. There is no second implementation: the region between the
// `cu-reference-folders` markers in client.js is the only copy, and it is evaluated here in this
// realm (so assertions compare plain objects, not cross-realm lookalikes).
//
// It starts no worker, opens no window and reads no page: every candidate is a literal fixture.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const root = path.resolve(import.meta.dirname, '..')
const clientSource = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

// ---- 1. the bundle parses and registers exactly one factory ------------------------------------
new vm.Script(clientSource, { filename: 'client.js' })
const registrations = []
const windowStub = {
  __ModuleLoader__: { load: entry => registrations.push(entry) },
  addEventListener () {}, removeEventListener () {}, open () {},
}
const sandbox = {
  window: windowStub,
  document: { createElement: () => ({ setAttribute () {}, remove () {} }), head: { appendChild () {} } },
  console, URL, URLSearchParams, Promise, Math, JSON,
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
new vm.Script(clientSource, { filename: 'client.js' }).runInContext(sandbox)
assert.equal(registrations.length, 1, 'client.js must register exactly one ModuleLoader factory')
assert.equal(registrations[0].id, 'dsh-codex-style-computer-use')
// The factory is invoked so a bundle that throws while materializing fails HERE, not in the page.
const bundle = registrations[0].factory(id => {
  if (id === 'react') {
    return {
      createElement: () => null, useState: v => [v, () => {}], useRef: v => ({ current: v }),
      useCallback: fn => fn, useEffect: () => {}, useSyncExternalStore: (_s, get) => get(),
    }
  }
  throw new Error(`client.js required an unexpected module: ${id}`)
})
assert.equal(typeof bundle.apply, 'function', 'the bundle must export apply()')
assert.deepEqual([...bundle.inject], ['slots', 'locale'], 'the host still sees the same declared injection')

// ---- 2. extract the region FROM the bundle and evaluate it in THIS realm ------------------------
const START = '/* <cu-reference-folders> */'
const END = '/* </cu-reference-folders> */'
const start = clientSource.indexOf(START)
const end = clientSource.indexOf(END)
assert.ok(start >= 0 && end > start, 'client.js is missing the shared region markers')
const region = clientSource.slice(start + START.length, end)
assert.ok(!/\bexport\b/.test(region), 'the region must not use export (it is an inlined module body)')
assert.ok(!/\brequire\s*\(/.test(region), 'the region must not require() anything')
assert.ok(!/^\s*import\s/m.test(region), 'the region must not import anything')

// The code under test is exactly what the page runs, evaluated here so assertions see this realm.
const factory = new Function(`${region}
return {
  REFERENCE_GROUPS, REFERENCE_TOGGLE, REFERENCE_PREVIEW, REFERENCE_ORDER, REFERENCE_MARK,
  referenceNormalize, referenceQuery, referenceValue, referenceKindOf,
  referenceToggleRow, referenceGrouped, referenceCategorized, referenceSourceList, installReferenceGroups,
}`)
const folders = factory()
const {
  referenceQuery, referenceKindOf, referenceGrouped, referenceCategorized, installReferenceGroups,
} = folders

// The browser bundle must carry the same numbers the assertions below use.
assert.equal(folders.REFERENCE_PREVIEW, 3)
assert.equal(folders.REFERENCE_TOGGLE, 'computer-use-reference-group')

// ---- 3. query parsing: Chinese, English and the full-width colon --------------------------------
// The expected `kind` comes from the PRODUCTION table's keys, not a copy of the strings: that is what
// makes the assertion true of the shipped bundle rather than of a remembered spelling.
const groupKinds = Object.keys(folders.REFERENCE_GROUPS)
assert.deepEqual(groupKinds, ['文件夹', '文件', '对话'], 'the three categories, in the declared order')
for (const kind of groupKinds) {
  for (const alias of folders.REFERENCE_GROUPS[kind].aliases) {
    assert.equal(referenceQuery(alias)?.kind, kind, `alias "${alias}" resolves to ${kind}`)
    assert.equal(referenceQuery(alias + ':')?.kind, kind, `alias "${alias}:" resolves to ${kind}`)
    assert.equal(referenceQuery(alias + '\uFF1A')?.kind, kind, `alias "${alias}：" resolves with the IME colon`)
    assert.equal(referenceQuery(alias + ': QA')?.query, 'QA', `alias "${alias}:" keeps the filter`)
  }
}
assert.deepEqual(
  ['文件', '文件:', '文件：', 'file', 'file:', 'file：', '文件: a.js'].map(query => {
    const category = referenceQuery(query)
    return category ? [category.kind, category.query] : null
  }),
  [['文件', ''], ['文件', ''], ['文件', ''], ['文件', ''], ['文件', ''], ['文件', ''], ['文件', 'a.js']],
  'both spellings and both colons must resolve to the same category and slice the alias correctly')
assert.deepEqual(
  ['文件夹', '文件夹:', 'folder:', '目录：'].map(query => referenceQuery(query)?.kind),
  ['文件夹', '文件夹', '文件夹', '文件夹'])
assert.deepEqual(['对话', '对话:', 'session:', '会话：'].map(query => referenceQuery(query)?.kind),
  ['对话', '对话', '对话', '对话'])
assert.equal(referenceQuery('文件名'), undefined, 'a plain search term is not a category')
assert.equal(referenceQuery('@文件'), undefined, 'the trigger itself is not part of the query')
// A full-width colon must not shift any slice index: the alias length is ASCII in both spellings.
assert.equal(referenceQuery('文件：abc').query, 'abc')
assert.equal(referenceQuery('文件:abc').query, 'abc')

// ---- 3b. UNKNOWN AND SIMILAR NAMES ARE ORDINARY SEARCHES ----------------------------------------
//
// THE BUGS THIS PINS, both measured on the real deployment:
//   a) slicing at `alias.length` WITHOUT checking the alias was a prefix → any ordinary query whose
//      LENGTH equalled an alias became a category (`@README` is 6 chars, the same as `folder`);
//   b) accepting only `rest === ':'` → a query WITH a filter (`file:QA`, rest `:qa`) was rejected, so
//      the category row silently disappeared as soon as the human typed the thing they were looking for.
// A category is exactly: `normalized === alias`, or `normalized.startsWith(alias + ':')`.
const allAliases = groupKinds.flatMap(kind => folders.REFERENCE_GROUPS[kind].aliases)
const isAlias = text => allAliases.includes(String(text).toLowerCase())

// 1) A near-miss is NOT a category. Some aliases are themselves near-misses of others (`file` →
//    `files`, `folder` → `folders`, `session` → `sessions`), so those exact strings are skipped:
//    they are REAL aliases and must keep resolving.
for (const alias of allAliases) {
  for (const candidate of [alias + 's', alias + 'x', alias + '-name', alias + '.']) {
    if (isAlias(candidate)) continue
    assert.equal(referenceQuery(candidate), undefined, `"${candidate}" must not resolve as a category`)
  }
}

// 2) Ordinary queries whose LENGTH equals some alias stay ordinary. This is the measured failure:
//    these strings are the same length as a real alias, so a length-based slice mis-classified them.
for (const word of ['README', 'LICENSE', 'a.js', 'notes', 'README2', 'Dockerfile', 'session']) {
  const hit = referenceQuery(word)
  // `session` IS an alias, so it legitimately resolves; every other word must not.
  if (allAliases.includes(word.toLowerCase())) continue
  assert.equal(hit, undefined, `ordinary query "${word}" must not become a category`)
}
// The specific collision that was observed: 'README' shares folder's length.
assert.equal('README'.length, 'folder'.length, 'the collision is real: same length, different text')
assert.equal(referenceQuery('README'), undefined, 'README is a file search, not the folder category')
assert.equal(referenceQuery('README.md'), undefined)
assert.equal(referenceQuery('folder'.replace('o', '0')), undefined, 'fold0r is a search, not folder')

// ---- 3c. THE EXACT SET THE HUMAN REPORTED, WITH AND WITHOUT A FILTER -----------------------------
//
// Each entry is [query, expected kind, expected filter]. The filter cases are the ones bug (b) broke:
// `file:QA` has rest `:QA`, which is not ':'; only `startsWith(alias + ':')` accepts it.
const cases = [
  // bare alias → no filter
  ['file', '文件', ''],
  ['folder', '文件夹', ''],
  ['session', '对话', ''],
  ['文件', '文件', ''],
  ['文件夹', '文件夹', ''],
  ['对话', '对话', ''],
  // a trailing colon → the category with an EMPTY filter
  ['file:', '文件', ''],
  ['folder:', '文件夹', ''],
  ['文件：', '文件', ''],
  // FILTERED — the shape that was rejected
  ['file:QA', '文件', 'QA'],
  ['file:QA-Doc', '文件', 'QA-Doc'],
  ['folder:Project', '文件夹', 'Project'],
  ['folder:Project/src', '文件夹', 'Project/src'],
  ['文件:QA-Doc', '文件', 'QA-Doc'],
  ['文件夹:Project', '文件夹', 'Project'],
  ['对话:设计评审', '对话', '设计评审'],
  // full-width colon + filter (the IME path)
  ['file：QA', '文件', 'QA'],
  ['文件夹：Project', '文件夹', 'Project'],
  // a space after the colon is a separator, not part of the filter
  ['file: QA', '文件', 'QA'],
  ['文件夹： Project', '文件夹', 'Project'],
]
for (const [query, kind, filter] of cases) {
  const hit = referenceQuery(query)
  assert.ok(hit, `"${query}" must resolve as a category`)
  assert.equal(hit.kind, kind, `"${query}" belongs to ${kind}`)
  assert.equal(hit.query, filter, `"${query}" carries the filter ${JSON.stringify(filter)}`)
}

// UNKNOWN WORDS stay ordinary — including one whose prefix IS an alias but continues past it.
const unknown = ['q', 'QA', 'qa-doc', 'notes.txt', 'some file', 'docs/readme.md',
  'files', 'folders', 'sessions', 'directories',   // near-misses that are NOT aliases
  'filex', 'folderx', 'sessionx', '我的文件夹', '文档列表']
for (const word of unknown) {
  if (isAlias(word)) continue
  assert.equal(referenceQuery(word), undefined, `unknown word "${word}" must stay an ordinary search`)
}

// ---- 3d. A WORD THAT CONTAINS AN ALIAS IS NOT A CATEGORY ----------------------------------------
assert.equal(referenceQuery('afile:'), undefined, 'a category name inside a larger word is not a category')
assert.equal(referenceQuery('myfolder'), undefined)
assert.equal(referenceQuery('Dockerfile'), undefined, 'a word CONTAINING an alias is not a category')
assert.equal(referenceQuery('README:folder'), undefined, 'a category word later in the query is not a category')
assert.equal(referenceQuery('filesx'), undefined)
assert.equal(referenceQuery('文件夹x'), undefined)
// The plurals ARE their own aliases, so their filtered forms still resolve.
assert.equal(referenceQuery('files:QA')?.kind, '文件', '"files" is its own alias')
assert.equal(referenceQuery('folders:QA')?.kind, '文件夹', '"folders" is its own alias')

// ---- 4. native candidate shapes ----------------------------------------------------------------
const files = Array.from({ length: 9 }, (_, index) => ({ name: `src/f${index}.js`, section: '文件', value: JSON.stringify({ kind: 'file', path: `src/f${index}.js` }) }))
// FOLDER ROWS AS THE PROVIDER ACTUALLY SENDS THEM. The shipped source emits
// `{ name: 'dir/', icon: 'folder', section, value: {kind:'file', fileKind:'directory', …}, drill: true }`
// (see dsh-client-ui-reference `fileCandidate`), so a folder fixture WITHOUT `drill` would be testing
// a row the product never produces — and would make "the drill flag is undefined" look like our bug.
const dirs = Array.from({ length: 9 }, (_, index) => ({
  name: `dir${index}/`, icon: 'folder', section: '文件夹', drill: true,
  value: JSON.stringify({ kind: 'file', fileKind: 'directory', path: `dir${index}` }),
}))
const sessions = Array.from({ length: 4 }, (_, index) => ({ name: `chat ${index}`, section: '对话', value: JSON.stringify({ kind: 'session', sessionId: `s${index}` }) }))
const other = { name: 'quoted-path.js', value: '' }

assert.equal(referenceKindOf(files[0]), '文件')
assert.equal(referenceKindOf(dirs[0]), '文件夹', 'a directory kind:"file" row must classify as a folder')
assert.equal(referenceKindOf(sessions[0]), '对话')
assert.equal(referenceKindOf(other), undefined)
assert.equal(referenceKindOf({ name: 'broken', value: '{' }), undefined, 'a malformed value classifies as nothing')

// ---- 5. grouping: preview per domain, 展开 rows, files before folders --------------------------
const grouped = referenceGrouped([...dirs, ...files, ...sessions], 3)
assert.deepEqual(grouped.map(item => item.name), [
  'src/f0.js', 'src/f1.js', 'src/f2.js', '展开文件（9）',
  'dir0/', 'dir1/', 'dir2/', '展开文件夹（9）',
  'chat 0', 'chat 1', 'chat 2', '展开对话（4）',
])
assert.equal(grouped[0].section, '文件', 'the file group must come first so files are never buried')
const folderRow = grouped.find(item => item.name === '展开文件夹（9）')
assert.equal(folderRow.drill, true, 'the folder 展开 row is drillable')
assert.equal(folderRow.icon, 'folder')
assert.equal(JSON.parse(folderRow.value).text, '@文件夹:', 'the 展开 row types the category prefix')
assert.equal(grouped.find(item => item.name === '展开文件（9）').drill, true)
assert.equal(JSON.parse(grouped.find(item => item.name === '展开文件（9）').value).text, '@文件:')

// A group that fits entirely inside the preview needs no toggle row — every row is already shown.
const shortGroup = referenceGrouped(sessions.slice(0, 2), 3)
assert.deepEqual(shortGroup.map(item => item.name), ['chat 0', 'chat 1'])
// A FILE-ONLY ANSWER CONTAINS NO FOLDER GROUP. The provider only reports what it has, so a list with
// files and no directories must not gain a phantom "搜索文件夹" row — there is nothing to search.
const fileOnly = referenceGrouped([...files], 3)
assert.deepEqual(fileOnly.map(item => item.name), ['src/f0.js', 'src/f1.js', 'src/f2.js', '展开文件（9）'])
assert.ok(!fileOnly.some(item => item.section === '文件夹'), 'a file-only answer has no folder group')

// ---- 5b. AN EMPTY FILE GROUP IS NOT INVENTED ---------------------------------------------------
//
// THE BUG THIS PINS (measured): asking for a list of CONVERSATIONS returned
// ["搜索文件", "chat 0", "chat 1"] — a phantom file row in a group the answer never contained. A file
// group is only worth adding when the native answer proves files were CROWDED OUT: the provider
// returned a FULL list (its cap) consisting entirely of directories. Anything else is the source
// simply not reporting files, and the menu must show what it actually has.
{
  // Only conversations: no file group at all.
  const chatsOnly = referenceGrouped(sessions, 3)
  assert.deepEqual(chatsOnly.map(item => item.name), ['chat 0', 'chat 1', 'chat 2', '展开对话（4）'])
  assert.ok(!chatsOnly.some(item => item.name.startsWith('搜索文件')), 'a conversation list has no file row')
  assert.ok(!chatsOnly.some(item => item.section === '文件'), 'and no file section')

  // Files plus conversations: still no phantom file group (one already exists).
  const mixed = referenceGrouped([...files, ...sessions], 3)
  assert.equal(mixed.filter(item => item.section === '文件').length, 4, 'the real file preview plus its toggle')

  // NO limit known → starvation cannot be proven, so nothing is invented.
  const dirsOnlyNoLimit = referenceGrouped(dirs, 3)
  assert.deepEqual(dirsOnlyNoLimit.map(item => item.name), ['dir0/', 'dir1/', 'dir2/', '展开文件夹（9）'],
    'without a known cap, a folder-only answer adds no file row')

  // STARVATION: a full cap of directories only → the file row appears, and sorts first.
  const starved = referenceGrouped(dirs.slice(0, 9), 3, { limit: 9 })
  assert.equal(starved[0].section, '文件', 'the starved file group sorts first')
  assert.equal(starved[0].name, '搜索文件')
  assert.equal(starved[0].drill, true)
  assert.equal(JSON.parse(starved[0].value).text, '@文件:')

  // A full list that DOES contain a file is not starved.
  const fullWithFile = referenceGrouped([...dirs.slice(0, 8), { name: 'README.md', value: JSON.stringify({ kind: 'file' }) }], 3, { limit: 9 })
  assert.ok(!fullWithFile.some(item => item.name.startsWith('搜索文件')), 'a list containing a file is not starved')

  // A SHORT all-directory list is not starved either: the cap was not reached.
  const shortDirs = referenceGrouped(dirs.slice(0, 2), 3, { limit: 9 })
  assert.ok(!shortDirs.some(item => item.name.startsWith('搜索文件')), 'a list below the cap is not starved')
}

// A FOLDER KEEPS ITS NATIVE `drill`. The provider marks every directory row drillable, and both the
// grouped view and the CATEGORY view must leave that flag alone: the category view passes native rows
// through, so a lost flag there would take away the only way to descend into a folder.
{
  const categoryView = referenceCategorized(dirs, referenceQuery('文件夹:'))
  const folderRows = categoryView.slice(1)
  assert.ok(folderRows.length === 9, 'the category view carries every folder')
  assert.ok(folderRows.every(row => row.drill === true), 'every folder row keeps its native drill flag')
  // The grouping pass re-creates folder rows, and must also keep them drillable.
  const groupedFolders = referenceGrouped(dirs, 3).filter(row => row.section === '文件夹' && JSON.parse(row.value).fileKind === 'directory')
  assert.ok(groupedFolders.every(row => row.drill === true), 'the grouped view keeps folders drillable too')
  assert.ok(groupedFolders.every(row => row.icon === 'folder'), 'and keeps the folder glyph')
}

// Native rows keep their identity: only section/drill are added, never a new value.
const groupedFile = grouped.find(item => item.name === 'src/f0.js')
assert.equal(groupedFile.value, files[0].value)
for (const row of grouped.filter(item => item.section === '文件夹' && item.value.includes('directory'))) {
  assert.equal(row.drill, true)
}

// ---- 6. category narrowing ---------------------------------------------------------------------
const cat = referenceQuery('文件：f0')
assert.equal(cat.query, 'f0')
const narrowed = referenceCategorized(files.filter(item => item.name.includes(cat.query || '')), cat)
assert.deepEqual(narrowed.map(row => row.name), ['收起文件', 'src/f0.js'])
assert.equal(JSON.parse(narrowed[0].value).text, '@')
assert.ok(narrowed.slice(1).every(item => JSON.parse(item.value).kind === 'file'))

// A CATEGORY VIEW IS EXCLUSIVE: it shows that domain and nothing else, even if a wider list is handed
// in. This is the assertion behind "asking for sessions returned a file row": the projection must
// never contribute a row of another domain, and it must not add a phantom group either.
{
  const everything = [...dirs, ...files, ...sessions]
  for (const [query, kind, allowed] of [
    ['文件:', '文件', (value) => value.kind === 'file' && value.fileKind !== 'directory'],
    ['文件夹:', '文件夹', (value) => value.kind === 'file' && value.fileKind === 'directory'],
    ['对话:', '对话', (value) => value.kind === 'session'],
  ]) {
    const view = referenceCategorized(everything, referenceQuery(query))
    assert.equal(view[0].name, '收起' + kind, `${query} starts with its 收起 row`)
    assert.ok(view.slice(1).every(row => referenceKindOf(row) === kind), `${query} contains only ${kind} rows`)
    assert.ok(view.slice(1).every(row => allowed(JSON.parse(row.value))), `${query} rows all belong to that domain`)
    assert.equal(view.filter(row => row.section === '文件').length, kind === '文件' ? view.length : 0,
      `${query} never mixes in a file group`)
  }
  // Asking for conversations from a conversation-only list yields conversations, and no file row.
  const chatView = referenceCategorized(sessions, referenceQuery('对话:'))
  assert.deepEqual(chatView.map(row => row.name), ['收起对话', 'chat 0', 'chat 1', 'chat 2', 'chat 3'])
  assert.ok(!chatView.some(row => row.name.startsWith('搜索文件')))
}

// A row that already carries its own section keeps it: the native source sections rows itself
// (subagents beside ordinary sessions), and a category view must not re-bucket them.
{
  const sectioned = [
    { name: 'agent chat', section: '子代理', value: JSON.stringify({ kind: 'session', mention: '@x' }) },
    { name: 'other chat', section: '对话', value: JSON.stringify({ kind: 'session', mention: '@y' }) },
  ]
  const view = referenceCategorized(sectioned, referenceQuery('对话:'))
  assert.deepEqual(view.slice(1).map(row => row.section), ['子代理', '对话'], 'native sections survive the category view')
  // …and a row with no section gets the category's own.
  const unsectioned = [{ name: 'loose', value: JSON.stringify({ kind: 'session' }) }]
  assert.equal(referenceCategorized(unsectioned, referenceQuery('对话:'))[1].section, '对话')
}

// ---- 7. the live decorator: decorate, route, and restore ---------------------------------------
function fakeService (sources = []) {
  return { live: { sources }, registerSource (source) { sources.push(source); return () => { const at = sources.indexOf(source); if (at >= 0) sources.splice(at, 1) } } }
}
const nativeCandidateCalls = []
const nativeHeader = [{ label: 'workspace', value: '' }]
function makeNative () {
  return {
    trigger: '@', name: 'reference', order: 5,
    async candidates (_session, request) {
      nativeCandidateCalls.push(request)
      // THE PROVIDER'S OWN SEMANTICS, not ours: a `quoted` token is a PATH the user opened with `@"`,
      // and the shipped source searches paths for it; a `drilled` hit carries the directory being
      // listed. Neither is a category, and neither is filtered by "does the row's name contain the
      // query" — that shortcut would make the fixture answer [] for a real query and blame the
      // decorator for it.
      if (request.quoted) {
        const needle = String(request.query || '').toLowerCase()
        return [...dirs, ...files, ...sessions].filter(item => item.name.toLowerCase().includes(needle))
      }
      if (request.drilled) return [...dirs, ...files, ...sessions]
      return request.query ? files.filter(item => item.name.includes(request.query)) : [...dirs, ...files, ...sessions]
    },
    onPick (pick) { return { insert: { source: 'reference', ref: JSON.parse(pick.candidate.value).path || pick.candidate.name } } },
    header () { return nativeHeader },
  }
}

const native = makeNative()
const service = fakeService([native])
const before = { candidates: native.candidates, onPick: native.onPick, header: native.header, order: native.order }
const restore = installReferenceGroups(service)
assert.notEqual(native.candidates, before.candidates, 'the native source must be decorated in place')
assert.equal(native.order, -100, 'the decorated source sorts above every other @ source')
assert.equal(native[folders.REFERENCE_MARK], true, 'the decorator marks the source so a second install is a no-op')
// A second install over an already decorated source changes nothing.
const second = installReferenceGroups(service)
assert.equal(native.order, -100)

// Root menu: grouped, and the native call saw the untouched (empty) query.
const rootMenuPromise = native.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: false })
assert.equal(rootMenuPromise instanceof Promise, true, 'candidates must stay async for the host controller')
const rootMenu = await rootMenuPromise
assert.equal(nativeCandidateCalls.at(-1).query, '')
assert.equal(rootMenu[0].section, '文件')
assert.ok(rootMenu.some(item => item.name === '展开文件夹（9）'))

// Category menu: the native source is queried with the narrowed text.
const categoryMenu = await native.candidates({ sessionId: 's' }, { query: '文件：f1', drilled: false, quoted: false })
assert.equal(nativeCandidateCalls.at(-1).query, 'f1', 'the category prefix is stripped before the native search')
assert.equal(categoryMenu[0].name, '收起文件')
assert.ok(categoryMenu.length > 1)

// Quoted and drilled requests belong to the native source and must pass through UNTOUCHED: no
// grouping, no category, no reordering. The assertion compares against what the native source itself
// answered for the same request, so it stays true whatever the provider chooses to return.
{
  // Record the native answer by calling the (undecorated) original directly.
  const probe = makeNative()
  const nativeQuoted = await probe.candidates({ sessionId: 's' }, { query: 'f1', drilled: false, quoted: true })
  const quotedMenu = await native.candidates({ sessionId: 's' }, { query: 'f1', drilled: false, quoted: true })
  assert.equal(nativeCandidateCalls.at(-1).query, 'f1', 'a quoted path reaches the native source unchanged')
  assert.equal(nativeCandidateCalls.at(-1).quoted, true, 'and is still marked quoted')
  assert.deepEqual(quotedMenu, nativeQuoted, 'a quoted request returns exactly what the native source answered')
  assert.ok(quotedMenu.length > 0, 'a quoted request with a matching path is not emptied')
  // The toggle rows and grouping must not appear in a quoted answer.
  assert.ok(!quotedMenu.some(row => row.name.startsWith('展开') || row.name.startsWith('收起') || row.name.startsWith('搜索')),
    'a quoted answer carries no group rows')

  const nativeDrilled = await makeNative().candidates({ sessionId: 's' }, { query: '', drilled: true, quoted: false })
  const drilledMenu = await native.candidates({ sessionId: 's' }, { query: '', drilled: true, quoted: false })
  assert.deepEqual(drilledMenu, nativeDrilled, 'a drilled request is answered by the native source')
  assert.ok(!drilledMenu.some(row => row.name.startsWith('展开') || row.name.startsWith('搜索')),
    'a drilled answer carries no group rows')
}

// Picks: a toggle row continues the menu with text; a native row is handed back untouched.
const togglePick = native.onPick({ candidate: { value: folderRow.value }, session: { sessionId: 's' }, action: 'pick' })
assert.deepEqual(togglePick, { text: '@文件夹:', continue: true })
const nativePick = native.onPick({ candidate: files[0], session: { sessionId: 's' }, action: 'pick' })
assert.deepEqual(nativePick, { insert: { source: 'reference', ref: 'src/f0.js' } }, 'a native file pick keeps its native insertion')
// A FOLDER PICK MUST BE COMPARED AGAINST WHAT THE NATIVE HANDLER ITSELF RETURNS. The row's DISPLAY name
// is `dir0/` while its `value.path` is `dir0`; the trailing slash belongs to the label, not the path, so
// hard-coding either would encode a guess. The decorator must pass the pick through byte-for-byte.
const nativeFolderPick = native.onPick({ candidate: dirs[0], session: { sessionId: 's' }, action: 'drill' })
assert.deepEqual(nativeFolderPick, { insert: { source: 'reference', ref: 'dir0' } })
assert.equal(JSON.parse(dirs[0].value).path, 'dir0', 'the native value carries the path without a trailing slash')
assert.equal(dirs[0].name, 'dir0/', 'while the display name carries one')
assert.equal(JSON.stringify(nativeFolderPick), JSON.stringify({ insert: { source: 'reference', ref: JSON.parse(dirs[0].value).path } }),
  'the folder pick is exactly the native path')

// Header: a category publishes its own crumb; anything else defers to the native header.
assert.deepEqual(native.header({ sessionId: 's' }, { query: '文件：x' }), [{ label: '文件', current: true, value: '' }])
assert.equal(native.header({ sessionId: 's' }, { query: '' }), nativeHeader, 'the native header is preserved')

// Other sources are never touched.
const otherSource = { trigger: '@', name: 'other', async candidates () { return [] }, onPick: () => ({ text: '' }) }
const otherService = fakeService([otherSource])
const otherRestore = installReferenceGroups(otherService)
assert.equal(Object.getOwnPropertyDescriptor(otherSource, 'order'), undefined, 'an unrelated source keeps no injected order')
assert.equal(otherSource[folders.REFERENCE_MARK], undefined)

// ---- 8. restore ---------------------------------------------------------------------------------
otherRestore()
second()
restore()
assert.equal(native[folders.REFERENCE_MARK], undefined, 'unload clears the decoration mark')
assert.equal(native.candidates, before.candidates, 'unload restores the original candidates function')
assert.equal(native.onPick, before.onPick, 'unload restores the original pick handler')
assert.equal(native.header, before.header)
assert.equal(native.order, before.order, 'unload restores the original order')
assert.equal(service.live.sources[0], native, 'the source itself stays registered')

// A service that keeps its roster private still gets LATER sources decorated.
{
  const hot = { trigger: '@', name: 'reference', async candidates () { return [] }, onPick () { return { text: '' } } }
  const registered = []
  const frozen = { registerSource (source) { registered.push(source); return () => {} } }
  const dispose = installReferenceGroups(frozen)
  frozen.registerSource(hot)
  assert.equal(hot[folders.REFERENCE_MARK], true, 'a source registered after install is decorated through the wrapper')
  dispose()
  assert.equal(hot[folders.REFERENCE_MARK], undefined)
  assert.equal(registered.length, 1)
}

// An unusable service degrades to a no-op disposer instead of throwing into the plugin.
for (const value of [undefined, null, {}, { live: {} }, { live: { sources: 'nope' } }]) {
  const dispose = installReferenceGroups(value)
  assert.equal(typeof dispose, 'function')
  dispose()
}

console.log('ok test-reference-folders — the packaged client bundle parses, and its own category region handles 中/英/全角冒号, grouping previews, native picks/drill/header, roster degradation and unload restore')
