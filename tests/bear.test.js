const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createThymer, folder, fileList, readTree, outline } = require('./thymer.js');

/** Import one Bear note into a new collection and return what Thymer shows. */
async function importNote(markdown, name = 'Note', extra = {}) {
    const thymer = await createThymer();
    const status = await thymer.import({ source: 'bear', folder: folder({ [`${name}.md`]: markdown, ...extra }), into: 'Bear' });
    assert.deepEqual(thymer.errors, []);
    const [record] = thymer.collections[0].records;
    return { thymer, status, record, lines: await outline(record) };
}
const lines = async markdown => (await importNote(`# Note\n${markdown}`)).lines;

/** What Bear writes: a zipped TextBundle. */
function bearArchive(name, text, assets = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bear-'));
    const bundle = path.join(dir, `${name}.textbundle`);
    fs.mkdirSync(path.join(bundle, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'text.md'), text);
    for (const [file, content] of Object.entries(assets)) fs.writeFileSync(path.join(bundle, 'assets', file), content);
    execFileSync('zip', ['-qr', 'out.zip', `${name}.textbundle`], { cwd: dir });
    const zip = fs.readFileSync(path.join(dir, 'out.zip'));
    fs.rmSync(dir, { recursive: true });
    return zip;
}

describe('note text', () => {
    test('title comes from the H1, which leaves the body', async () => {
        const { record, lines } = await importNote('# What if:\u00a0really? \nBody\n# Second', 'What if really');
        assert.equal(record.getName(), 'What if: really?');
        assert.deepEqual(lines, ['text: Body', 'text:', 'heading: Second']);
    });

    test('without an H1 the file name is the title and nothing is dropped', async () => {
        const { record, lines } = await importNote('## Sub\nBody', 'File name');
        assert.equal(record.getName(), 'File name');
        assert.deepEqual(lines, ['heading: Sub', 'text: Body']);
    });

    test('empty and title-only notes still become pages', async () => {
        assert.equal((await importNote('', 'Empty')).record.getName(), 'Empty');
        const { record, lines } = await importNote('# Only title');
        assert.equal(record.getName(), 'Only title');
        assert.deepEqual(lines.filter(l => l !== 'text:'), []);
    });

    test('highlights become bold', async () => {
        assert.deepEqual(await lines('a ==b c== d ==**e**=='), ['text: a **b c** d **e**']);
        assert.deepEqual(await lines('a == b == c'), ['text: a == b == c']);
    });

    test('metadata comments and braille blanks disappear', async () => {
        assert.deepEqual(await lines('1. a\n⠀\n[x](https://a.co)<!-- {"preview":"true"} -->'),
            ['olist: a', 'text:', 'text: <x|https://a.co>']);
    });

    test('code is left alone', async () => {
        assert.deepEqual(await lines('`#no ==x==`\n```\n# c ==x== #no\n![](a.png)\n```'),
            ['text: `#no ==x==`', 'block:', '  text: # c ==x== #no', '  text: ![](a.png)']);
    });

    test('tasks keep their state', async () => {
        const { record, lines } = await importNote('# Note\n- [ ] a\n- [x] b');
        assert.deepEqual(lines, ['task: a', 'task: b']);
        const [a, b] = await record.getLineItems();
        assert.notEqual(a.props.done, b.props.done);
    });

    test('<br> in table cells becomes separate lines', async () => {
        const out = await lines('| Ключ | B |\n|---|---|\n| **раз** <br> • два 👨‍👩‍👧 | x \\| y |\nafter');
        assert.deepEqual(out.map(l => l.trim()).filter(l => /^text/.test(l)),
            ['text: Ключ', 'text: B', 'text: **раз**', 'text: • два 👨‍👩‍👧', 'text: x | y', 'text: after']);
        assert.equal(out.filter(l => l.startsWith('table:')).length, 1);
    });
});

describe('tags', () => {
    const tagsOf = async markdown => {
        const { record, lines } = await importNote(`# Note\n${markdown}`);
        return [record.values.tags, lines];
    };

    test('land in the tags property and stay live in the text', async () => {
        const [tags, lines] = await tagsOf('#inbox #areas/ai/prompt\nпро #идеи, и #inbox');
        assert.deepEqual(tags, ['inbox', 'areas/ai/prompt', 'идеи']);
        assert.deepEqual(lines, ['text: {#inbox} {#areas/ai/prompt}', 'text: про {#идеи}, и {#inbox}']);
    });

    test('spelling Thymer cannot hold is adapted', async () => {
        const [tags, lines] = await tagsOf('#two words# #a_b #2024/план #aabbcc');
        assert.deepEqual(tags, ['two-words', 'a-b', '2024/план', 'aabbcc']);
        assert.deepEqual(lines, ['text: {#two-words} {#a-b} {#2024/план} {#aabbcc}']);
    });

    test('URLs, issue numbers, code and headings are not tags', async () => {
        const [tags] = await tagsOf('https://a.co/#frag [x](https://a.co/#y) #123 `#code` C#\n## Head');
        assert.equal(tags, undefined);
    });
});

describe('underscores', () => {
    test('stay inside words and around URLs; _italic_ still works', async () => {
        const { record } = await importNote('# N\nwait_for_iface() "$AWG_IF" "$AWG_MTU" _да_ `a_b_c`\nкарта _https://a.co/x?g_st=copy_ , тут');
        const segments = (await record.getLineItems()).map(i => i.segments.map(s => [s.type, typeof s.text === 'string' ? s.text : s.text.link]));
        assert.deepEqual(segments, [
            [['text', 'wait_for_iface() "$AWG_IF" "$AWG_MTU" '], ['italic', 'да'], ['text', ' '], ['code', 'a_b_c']],
            [['text', 'карта '], ['linkobj', 'https://a.co/x?g_st=copy'], ['text', ' , тут']],
        ]);
    });
});

describe('links', () => {
    test('[[title]], heading and alias forms resolve; unknown titles stay as text', async () => {
        const thymer = await createThymer();
        await thymer.import({
            source: 'bear', into: 'Bear', folder: folder({
                'a.md': '# A\n[[Цель?]] [[Цель?/Раздел]] [[Цель?|моя]] [[Цель?/Раздел|тут]] [[Нет]]',
                'Цель.md': '# Цель?\n',
            }),
        });
        assert.deepEqual(await outline(thymer.collections[0].records[0]),
            ['text: ref(Цель?) ref(Цель?) ref(Цель?|моя) ref(Цель?|тут) [[Нет]]']);
    });

    test('a slash inside a title, and bold around a title', async () => {
        const thymer = await createThymer();
        await thymer.import({
            source: 'bear', into: 'Bear', folder: folder({
                'a.md': '# A\n[[Кофе\\/Coffee]] [[Кофе\\/Coffee/Раздел|тут]] [[Жирный]]',
                'b.md': '# Кофе/Coffee\n',
                'c.md': '# **Жирный**\n',
            }),
        });
        assert.deepEqual(await outline(thymer.collections[0].records[0]),
            ['text: ref(Кофе/Coffee) ref(Кофе/Coffee|тут) ref(Жирный)']);
    });

    test('"Fix broken [[wikilinks]]" links other collections, aliases included', async () => {
        const thymer = await createThymer();
        const text = '[[Цель]] и [[Цель|целью]], [[Цель/Раздел|тут]] [[Кофе\\/Coffee]] [[Нет|нет]]';
        await thymer.import({ source: 'bear', into: 'One', folder: folder({ 'a.md': `# A\n${text}` }) });
        await thymer.import({ source: 'bear', into: 'Two', folder: folder({ 'b.md': '# Цель\n', 'c.md': '# Кофе/Coffee\n' }) });
        await thymer.plugin.fixBrokenWikiLinks();
        assert.deepEqual(await outline(thymer.collections[0].records[0]),
            ['text: ref(Цель) и ref(Цель|целью), ref(Цель|тут) ref(Кофе/Coffee) [[Нет|нет]]']);
        assert.deepEqual(thymer.errors, []);
    });
});

describe('attachments', () => {
    const assets = { 'IMG 1.png': 'png', 'doc_a_b.pdf': 'pdf', 'x.heic': 'heic' };
    const body = dir => `# Песни?\nтекст ![](${dir}/IMG%201.png)<!-- {"width":5} --> подпись\n- ![](${dir}/x.heic)\n- пункт\n[doc_a_b.pdf](${dir}/doc_a_b.pdf)<!-- {"embed":"true"} -->\nконец`;
    const expected = ['text: текст', 'image: IMG 1.png', 'text: подпись', 'file: x.heic', 'ulist: пункт', 'file: doc_a_b.pdf', 'text: конец'];
    const encoded = encodeURIComponent('Песни');

    test('Markdown export: files next to the note', async () => {
        // macOS may hand out decomposed names (й = и + U+0306)
        const { lines, status, thymer } = await importNote(body(encodeURIComponent('Мой')), 'Мой', { ['Мой'.normalize('NFD')]: assets });
        assert.deepEqual(lines, expected);
        assert.equal(status, 'Complete! Collection: 1 imported, 0 updated');
        assert.ok(!thymer.collections[0].config.fields.some(f => f.id === 'folder'), 'attachment folders are not note folders');
    });

    test('a no-break space in the file name', async () => {
        const { lines } = await importNote('# N\n[a](Мой/a%C2%A0b.pdf)', 'Мой', { 'Мой': { 'a\u00a0b.pdf': 'pdf' } });
        assert.deepEqual(lines, ['file: a\u00a0b.pdf']);
    });

    test('indented text under an image leaves no marker', async () => {
        const { lines } = await importNote('# N\n![](Мой/a.png)\n  текст', 'Мой', { 'Мой': { 'a.png': 'png' } });
        assert.deepEqual(lines, ['text:', '  text: текст', 'image: a.png']);
    });

    test('.bear export: files inside the archive', async () => {
        const thymer = await createThymer();
        const note = text => bearArchive('Песни', text, assets);
        await thymer.import({ source: 'bear', into: 'Bear', folder: folder({ 'Песни.bear': note(body('assets')), 'Другая.bear': bearArchive('Другая', '# Другая\n![](assets/IMG%201.png)', { 'IMG 1.png': 'other' }) }) });
        assert.deepEqual(thymer.errors, []);
        const [first, second] = thymer.collections[0].records;
        assert.deepEqual(await outline(first), expected);
        assert.deepEqual(await outline(second), ['image: IMG 1.png']);
        assert.deepEqual(thymer.uploads.map(u => u.contentType), ['image/png', 'image/heic', 'application/pdf', 'image/png']);
    });

    test('the desktop app, which denies showDirectoryPicker, uses the file input', async () => {
        const { window, plugin } = await createThymer();
        window.thymerDesktopAPI = {};
        window.showDirectoryPicker = async () => { throw new window.DOMException('denied', 'AbortError'); };
        const picked = plugin.pickFolder();
        const input = window.document.querySelector('input[type=file]');
        assert.ok(input?.webkitdirectory);
        const { files } = fileList({ 'a.md': 'text' });
        Object.defineProperty(input, 'files', { value: files });
        input.dispatchEvent(new window.Event('change'));
        assert.deepEqual(await picked, { kind: 'filelist', files });
    });

    test('folder picker fallback (Safari)', async () => {
        const thymer = await createThymer();
        await thymer.import({ source: 'bear', into: 'Bear', folder: fileList({ 'Песни.md': body(encoded), 'Песни': assets }) });
        assert.deepEqual(await outline(thymer.collections[0].records[0]), expected);
    });

    test('missing files leave a readable marker and are reported', async () => {
        const { lines, status, thymer } = await importNote('# Note\na\n![](Note/IMG_7101_x.png)\nb');
        assert.deepEqual(lines, ['text: a', 'text: 📎 `IMG_7101_x.png`', 'text: b']);
        assert.match(status, /1 attachments not imported/);
        assert.equal(thymer.dialogOpen, true);
    });

    test('one failed upload does not affect the rest', async () => {
        const { lines, status } = await importNote('# Note\n![](Note/a.png)\n![](Note/b.png)', 'Note', { Note: { 'a.png': '', 'b.png': 'ok' } });
        assert.deepEqual(lines, ['text: 📎 `a.png`', 'image: b.png']);
        assert.match(status, /1 attachments not imported/);
    });

    test('nested images keep their level', async () => {
        const { lines } = await importNote('# Note\n- a\n  - b\n    ![](Note/a.png)\n- c', 'Note', { Note: { 'a.png': 'x' } });
        assert.deepEqual(lines, ['ulist: a', '  ulist: b', '    image: a.png', 'ulist: c']);
    });

    test('remote images become links; images in table cells stay as counted text', async () => {
        const { lines, status } = await importNote('# Note\n![](https://a.co/i.png)\n| ![](Note/a.png) | b |\n|---|---|\n| c | d |', 'Note', { Note: { 'a.png': 'x' } });
        assert.equal(lines[0], 'text: <https://a.co/i.png|https://a.co/i.png>');
        assert.ok(lines.some(l => l.includes('📎 `a.png`')));
        assert.match(status, /1 attachments not imported/);
    });

    test('a damaged archive is reported and the rest is imported', async () => {
        const thymer = await createThymer();
        const status = await thymer.import({ source: 'bear', into: 'Bear', folder: folder({ 'bad.bear': 'not a zip', 'ok.md': '# OK\nx' }) });
        assert.match(status, /1 imported, 0 updated \| 1 failed/);
    });
});

describe('importing again', () => {
    test('replaces the body, and .bear matches an earlier .md import', async () => {
        const thymer = await createThymer();
        await thymer.import({ source: 'bear', into: 'Bear', folder: folder({ 'N.md': '# N\n- a\n  - b\n![](N/i.png)' }) });
        const [collection] = thymer.collections;
        const status = await thymer.import({
            source: 'bear', into: collection,
            folder: folder({ 'N.bear': bearArchive('N', '# N\n- a2\n![](assets/i.png)', { 'i.png': 'x' }) }),
        });
        assert.equal(status, 'Complete! Collection: 0 imported, 1 updated');
        assert.equal(collection.records.length, 1);
        assert.deepEqual(await outline(collection.records[0]), ['ulist: a2', 'image: i.png']);
    });

    test('notes with the same title stay separate', async () => {
        const thymer = await createThymer();
        const run = into => thymer.import({ source: 'bear', into, folder: folder({ 'T.md': '# T\none', 'T 2.md': '# T\ntwo' }) });
        await run('Bear');
        await run(thymer.collections[0]);
        const bodies = await Promise.all(thymer.collections[0].records.map(outline));
        assert.deepEqual(bodies, [['text: one'], ['text: two']]);
    });

    test('never touches a page the user wrote under the same title', async () => {
        const thymer = await createThymer();
        const mine = thymer.addCollection('Mine', [{ id: 'source_path', label: 'Source Path', type: 'text' }]);
        mine.createRecord('T');
        await mine.records[0].insertFromMarkdown('my text', null, null);
        await thymer.import({ source: 'bear', into: mine, folder: folder({ 'T.md': '# T\nfrom bear' }) });
        assert.deepEqual(await outline(mine.records[0]), ['text: my text']);
        assert.deepEqual(await outline(mine.records[1]), ['text: from bear']);
    });
});

describe('folders and dates', () => {
    const diary = () => ({
        '2025': { '2025-01-26 Paris.md': '# 2025-01-26 Paris\nday', '2025-02-31 Typo.md': 'x' },
        Trips: { Me: { '2024-12-20 S1.bear': bearArchive('S', '# 2024-12-20 S1\n![](assets/i.png)', { 'i.png': 'x' }) } },
        '2025-06 Trip.md': 'no full date', '2025-03-01 Top.md': 'top',
    });
    const tree = c => Object.fromEntries(c.records.map(r => [r.name, c.records.find(p => p.guid === r.values.parent_page)?.name ?? null]));

    for (const pick of [folder, fileList]) {
        test(`folders become sub-pages, once (${pick.name})`, async () => {
            const thymer = await createThymer();
            assert.match(await thymer.import({ source: 'bear', into: 'Diary', folder: pick(diary(), 'Diary') }), /5 imported/);
            const [c] = thymer.collections;
            const expected = {
                '2025': null, '2025-01-26 Paris': '2025', '2025-02-31 Typo': '2025', Trips: null, Me: 'Trips',
                '2024-12-20 S1': 'Me', '2025-06 Trip': null, '2025-03-01 Top': null,
            };
            assert.deepEqual(tree(c), expected);
            assert.match(await thymer.import({ source: 'bear', into: c, folder: pick(diary(), 'Diary') }), /0 imported, 5 updated/);
            assert.deepEqual(tree(c), expected);
            assert.equal(c.records.length, 8);
            assert.deepEqual(thymer.errors, []);
            assert.deepEqual(await outline(c.records.find(r => r.name === '2024-12-20 S1')), ['image: i.png']);
        });
    }

    test('dated titles fill Date and add a calendar', async () => {
        const thymer = await createThymer();
        await thymer.import({ source: 'bear', into: 'Diary', folder: folder(diary()) });
        const [c] = thymer.collections;
        const dates = Object.fromEntries(c.records.filter(r => r.values.date).map(r => [r.name, r.values.date.d]));
        assert.deepEqual(dates, { '2025-01-26 Paris': '20250126', '2024-12-20 S1': '20241220', '2025-03-01 Top': '20250301' });
        assert.equal(c.config.views.find(v => v.type === 'calendar').sort_field_id, 'date');

        // Run the collection's own code the way Thymer does
        let show;
        const Plugin = new Function('CollectionPlugin', 'document', `${c.code}\nreturn Plugin;`)(
            class { properties = { render: (name, fn) => { if (name === 'Date') show = fn; } }; }, thymer.window.document);
        new Plugin().onLoad();
        assert.equal(show({ prop: { date: () => new Date(2025, 0, 26) } }).textContent, '2025-01-26');
        assert.equal(show({ prop: { date: () => null } }), null);
    });

    test('mostly undated notes get neither', async () => {
        const thymer = await createThymer();
        await thymer.import({ source: 'bear', into: 'C', folder: folder({ 'a.md': 'a', 'b.md': 'b', '2025-01-01 c.md': 'c' }) });
        const { fields, views } = thymer.collections[0].config;
        assert.ok(!fields.some(f => f.id === 'date') && !views.some(v => v.type === 'calendar'));
    });
});

describe('other sources behave exactly as before', () => {
    const original = path.join(os.tmpdir(), `thymer-importer-upstream-${process.pid}.js`);
    const vault = {
        'A.md': '---\ntitle: Alpha\ntags: [x, y]\ncreated: 2024-01-02\n---\n# Alpha\n[[B]] ==h== issue #123 #tag ![](i.png)\n| a<br>b | c |\n|---|---|\n| 1 | 2 |',
        'i.png': 'x',
        sub: { 'B.md': 'status:: open\n- [x] done\n- text [[Alpha]]' },
        pages: { 'P.md': 'type:: note\n- [ ] todo\n- [[Q]]', 'Q.md': '- id:: 123\n- q' },
        journals: { '2024_01_05.md': '- day' },
    };
    for (const source of ['obsidian', 'joplin', 'logseq']) {
        test(source, async () => {
            fs.writeFileSync(original, execFileSync('git', ['show', '963ef43:plugin.js'], { cwd: path.join(__dirname, '..'), maxBuffer: 1e8 }));
            const run = async plugin => {
                const thymer = await createThymer(plugin);
                const statuses = [await thymer.import({ source, into: 'C', folder: folder(vault) })];
                statuses.push(await thymer.import({ source, into: thymer.collections[0], folder: folder(vault) }));
                const [c] = thymer.collections;
                return { statuses, fields: c.config.fields, records: await Promise.all(c.records.map(async r => [r.name, r.values, await outline(r)])) };
            };
            const before = await run(original);
            fs.rmSync(original);
            assert.ok(before.records.length > 0);
            assert.deepEqual(await run(), before);
        });
    }
});

/** BEAR_EXPORTS=dir1:dir2 npm test  - checks real exports note by note. */
for (const dir of (process.env.BEAR_EXPORTS || '').split(':').filter(Boolean)) for (const pick of [folder, fileList]) {
    test(`real export: ${path.basename(dir)} (${pick.name})`, async () => {
        const tree = readTree(dir);
        const names = Object.keys(tree).filter(n => /\.(md|bear)$/.test(n));
        const sources = names.map(n => n.endsWith('.md') ? tree[n].toString()
            : execFileSync('unzip', ['-p', path.join(dir, n), '*/text.md'], { maxBuffer: 1e8 }).toString());
        const thymer = await createThymer();

        for (const [round, into] of [[1, 'Bear'], [2, null], [3, null]]) {
            const status = await thymer.import({ source: 'bear', into: into || thymer.collections[0], folder: pick(tree) });
            assert.equal(status, `Complete! Collection: ${round === 1 ? names.length : 0} imported, ${round === 1 ? 0 : names.length} updated`);
            assert.deepEqual(thymer.errors, []);

            const { records } = thymer.collections[0];
            assert.equal(records.length, names.length);
            for (const [i, record] of records.entries()) {
                const shown = (await outline(record)).join('\n');
                assert.doesNotMatch(shown, /<!--|<br|⠀|📎|!</, record.name);

                const images = sources[i].match(/!\[[^\]]*\]\((?!https?:)[^)]+\)/g) || [];
                assert.equal((shown.match(/^\s*(image|file): /gm) || []).length, images.length, `${record.name}: attachments`);

                // No word of the note may be lost.
                const words = text => text.match(/[\p{L}\p{N}]+/gu) || [];
                const have = new Map();
                for (const w of words(`${record.name} ${shown}`)) have.set(w, (have.get(w) || 0) + 1);
                const text = sources[i].replace(/!\[[^\]]*\]\([^)]+\)(\s*<!--.*?-->)?/g, ' ').replace(/<br>|<!--.*?-->/g, ' ')
                    .replace(/^\s*\d+[.)]\s/gm, ''); // list numbers are kept as the line's type
                for (const w of words(text)) {
                    assert.ok(have.get(w) > 0, `${record.name}: lost "${w}"`);
                    have.set(w, have.get(w) - 1);
                }
            }
        }
    });
}
