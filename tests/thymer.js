/**
 * In-memory Thymer for tests. Records and line items are fakes, but Markdown goes through
 * Thymer's own parser, taken from the public web client (cached in tests/.cache, not committed),
 * so tests see the same line items the app would create.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const CACHE = path.join(__dirname, '.cache', 'thymer-client.js');

async function clientSource() {
    if (!fs.existsSync(CACHE)) {
        const origin = 'https://login.thymer.com/';
        const html = await (await fetch(origin)).text();
        const src = html.match(/js\/frontend\/app-[\w-]+\.js/)[0];
        const js = await (await fetch(origin + src)).text();
        fs.mkdirSync(path.dirname(CACHE), { recursive: true });
        fs.writeFileSync(CACHE, js);
    }
    return fs.readFileSync(CACHE, 'utf8');
}

/** Real client functions: markdown -> insert operations, and segment normalization for setSegments. */
async function loadThymerParser() {
    const js = await clientSource();
    const [, parse, toOps] = js.match(/insertContentFromString\(\w,\w,\w,\w\)\{let \w=this\.workspaceGuid,\w=(\w+)\(\w,\w\),\w=(\w+)\(/);
    const [, toSegments] = js.match(/setSegments\(\w\)\{let \w=(\w+)\(this\.type/);
    const { window } = new JSDOM('', { runScripts: 'outside-only', url: 'https://thymer.invalid/', virtualConsole: new VirtualConsole() });
    window.structuredClone = structuredClone;
    window.ResizeObserver = window.IntersectionObserver = class { observe() {} disconnect() {} };
    window.matchMedia = () => ({ matches: false, addEventListener() {} });
    // The app cannot finish booting without a backend; the parser is ready before it gives up.
    const swallow = () => {};
    process.on('unhandledRejection', swallow);
    try {
        window.eval(js.replace('(()=>{', `(()=>{globalThis.__parser={parse:${parse},toOps:${toOps},toSegments:${toSegments}};`));
    } catch {}
    await new Promise(r => setTimeout(r, 50));
    process.off('unhandledRejection', swallow);
    return window.__parser;
}

const pairs = ts => {
    const out = [];
    for (let i = 0; i < ts.length; i += 2) out.push({ type: ts[i], text: ts[i + 1] });
    return out;
};

class LineItem {
    constructor(record, op) {
        Object.assign(this, { record, guid: op.guid, type: op.type, parent_guid: op.pguid, segments: [], props: {} });
    }
    async setSegments(segments) {
        this.segments = pairs(this.record.thymer.parser.toSegments(this.type, segments));
        return true;
    }
    async setBlob(blob) {
        if (this.type !== 'image' && this.type !== 'file') return false;
        this.blob = blob;
        return true;
    }
    async setMetaProperties(props) { Object.assign(this.props, props); return true; }
    async delete() {
        if (this.record.items.some(i => i.parent_guid === this.guid)) return false;
        this.record.items = this.record.items.filter(i => i !== this);
        return true;
    }
}

class Property {
    constructor(record, field) { Object.assign(this, { record, field }); }
    isMultiValue() { return !!this.field.many; }
    set(v) {
        if (this.field.type === 'datetime' && !/^\d{8}$/.test(v?.d)) throw new Error('datetime properties require DateTimeValue objects');
        this.record.values[this.field.id] = v;
    }
    setFromDate(d) { this.record.values[this.field.id] = d; }
    setChoice(label) {
        if (this.field.type !== 'choice' || !this.field.choices) return false;
        const choice = this.field.choices.find(c => c.label === label);
        if (choice) this.record.values[this.field.id] = choice.id;
        return !!choice;
    }
}

class PluginRecord {
    constructor(thymer, collection, guid, name) {
        Object.assign(this, { thymer, collection, guid, name, items: [], values: {} });
    }
    getName() { return this.name; }
    prop(id) {
        const field = this.collection.config.fields.find(f => f.label === id || f.id === id);
        return field ? new Property(this, field) : null;
    }
    text(id) { return this.values[id] ?? null; }
    setSubPageOf(guid) {
        if (!this.collection.hasSubPages() || guid === this.guid || !this.collection.records.some(r => r.guid === guid)) return false;
        this.values.parent_page = guid;
        return true;
    }
    /** Depth-first, like the SDK. */
    async getLineItems() {
        // Table cells are virtual parents: "G" + row guid + "-" + column guid, without the guids' first character.
        const isUnder = (i, parent) => i.parent_guid === parent
            || (i.parent_guid[0] === 'G' && i.parent_guid.slice(1).split('-')[0] === parent.slice(1));
        const walk = parent => this.items.filter(i => isUnder(i, parent)).flatMap(i => [i, ...walk(i.guid)]);
        return walk(this.guid);
    }
    insert(item, afterGuid) {
        const siblings = this.items.filter(i => i.parent_guid === item.parent_guid);
        const at = afterGuid ? this.items.findIndex(i => i.guid === afterGuid) + 1
            : siblings.length ? this.items.indexOf(siblings[0]) : this.items.length;
        this.items.splice(at, 0, item);
    }
    async insertFromMarkdown(markdown, parent, after) {
        const { parse, toOps } = this.thymer.parser;
        for (const op of toOps('W', parent?.guid ?? this.guid, after?.guid ?? null, parse(markdown, 'text/markdown'))) {
            if (op.name === 'L-IM') this.insert(new LineItem(this, op.data), op.data.aguid);
            else {
                const item = this.items.find(i => i.guid === op.data.guid);
                if (op.data._ts) item.segments = pairs(op.data._ts);
                if (op.data.__mp) Object.assign(item.props, op.data.__mp);
            }
        }
        return true;
    }
    async createLineItem(parent, after, type) {
        const item = new LineItem(this, { guid: this.thymer.newGuid(), pguid: parent?.guid ?? this.guid, type });
        this.insert(item, after?.guid);
        return item;
    }
}

class Collection {
    constructor(thymer, name, fields = [], journal = false) {
        Object.assign(this, { thymer, guid: thymer.newGuid(), config: { name, fields }, journal, records: [] });
    }
    getGuid() { return this.guid; }
    getName() { return this.config.name; }
    getConfiguration() { return structuredClone(this.config); }
    async saveConfiguration(config) { this.config = structuredClone(config); return true; }
    async savePlugin(config, code) { this.code = code; return this.saveConfiguration(config); }
    hasSubPages() { return this.config.fields.some(f => f.id === 'parent_page'); }
    async enableSubPages() { this.config.fields.push({ id: 'parent_page', label: 'Sub-page of', type: 'record' }); return true; }
    isJournalPlugin() { return this.journal; }
    async getAllRecords() { return [...this.records]; }
    createRecord(name) {
        const record = new PluginRecord(this.thymer, this, this.thymer.newGuid(), name);
        this.records.push(record);
        return record.guid;
    }
    async getJournalRecord(user, date) {
        const name = date.join('-');
        if (!this.records.some(r => r.name === name)) this.createRecord(name);
        return this.records.find(r => r.name === name);
    }
}

let parserPromise;

/** A workspace with the plugin loaded. `errors` collects everything the plugin logs as an error. */
async function createThymer(pluginFile = path.join(__dirname, '..', 'plugin.js')) {
    const parser = await (parserPromise ??= loadThymerParser());
    let n = 0;
    const thymer = { parser, collections: [], uploads: [], errors: [], newGuid: () => 'N' + String(++n).padStart(12, '0') };
    const { window } = new JSDOM('<body></body>');

    class AppPlugin {
        ui = { addCommandPaletteCommand() {}, addToaster() {} };
        data = {
            getAllCollections: async () => [...thymer.collections],
            createCollection: async () => thymer.addCollection('New'),
            getActiveUsers: () => [{ guid: 'U' }],
            uploadBlob: async file => {
                if (!file.size) return null;
                const blob = { guid: thymer.newGuid(), fileName: file.name, contentType: file.type };
                thymer.uploads.push(blob);
                return blob;
            },
        };
        getConfiguration() { return {}; }
    }
    const quiet = { log() {}, warn() {}, error: (...a) => thymer.errors.push(a.map(String).join(' ')) };
    const code = fs.readFileSync(pluginFile, 'utf8');
    const Plugin = new Function('AppPlugin', 'window', 'document', 'console', 'setTimeout', 'DateTime', `${code}\nreturn Plugin;`)(
        AppPlugin, window, window.document, quiet, fn => setImmediate(fn), {
            dateOnly: (y, m, d) => Object.assign([y, m, d], { value: () => ({ d: [y, m + 1, d].map(n => String(n).padStart(2, '0')).join('') }) }),
        });

    thymer.addCollection = (...args) => {
        const c = new Collection(thymer, ...args);
        thymer.collections.push(c);
        return c;
    };
    thymer.window = window;
    thymer.plugin = new Plugin();

    /** Drive the import dialog the way a user does. Returns the final status text. */
    thymer.import = async ({ source, folder, into, journal = false }) => {
        const doc = window.document;
        doc.body.innerHTML = '';
        thymer.plugin.pickFolder = async () => folder;
        thymer.plugin.showMarkdownImportDialog();
        await new Promise(setImmediate);
        const $ = sel => doc.querySelector(sel);
        $('#md-source-select').value = source;
        if ($('#md-source-select').value !== source) throw new Error(`Source "${source}" is not offered`);
        const target = $('#md-collection-select');
        target.value = typeof into === 'string' ? '__CREATE_NEW__' : into.getGuid();
        target.dispatchEvent(new window.Event('change'));
        if (typeof into === 'string') $('#new-collection-name').value = into;
        $('#import-journals-checkbox').checked = journal;
        await $('#select-folder-btn').onclick();
        if ($('#md-import-btn').disabled) throw new Error('Import button is disabled');
        const status = $('#md-status');
        thymer.plugin.performMarkdownImport(doc.body.firstChild.firstElementChild, doc.body.firstChild, folder);
        while (!/^(Complete|Error|No )/.test(status.textContent)) await new Promise(setImmediate);
        await new Promise(setImmediate);
        thymer.dialogOpen = doc.body.children.length > 0;
        return status.textContent;
    };
    return thymer;
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf' };

function file(name, content) {
    return new File([content], name, { type: MIME[path.extname(name).toLowerCase()] || '' });
}

/** FileSystemDirectoryHandle from a nested object: { 'a.md': 'text', dir: { ... } } */
function folder(tree, name = 'root') {
    return {
        kind: 'directory', name,
        async *values() {
            for (const [key, value] of Object.entries(tree)) {
                yield typeof value === 'string' || Buffer.isBuffer(value)
                    ? { kind: 'file', name: key, getFile: async () => file(key, value) }
                    : folder(value, key);
            }
        },
    };
}

/** The <input webkitdirectory> fallback result for the same tree. */
function fileList(tree, name = 'root') {
    const files = [];
    const walk = (node, dir) => {
        for (const [key, value] of Object.entries(node)) {
            if (typeof value === 'string' || Buffer.isBuffer(value)) {
                files.push(Object.defineProperty(file(key, value), 'webkitRelativePath', { value: `${dir}/${key}` }));
            } else walk(value, `${dir}/${key}`);
        }
    };
    walk(tree, name);
    return { kind: 'filelist', files };
}

function readTree(dir) {
    return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => !e.name.startsWith('.'))
        .map(e => [e.name, e.isDirectory() ? readTree(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name))]));
}

/** Readable outline of a record's lines, one string per line item. */
async function outline(record) {
    const items = await record.getLineItems();
    const depth = i => {
        const parent = items.find(p => p.guid === i.parent_guid);
        return parent ? depth(parent) + 1 : 0;
    };
    const mark = { bold: '**', italic: '_', code: '`' };
    const seg = ({ type, text }) => type === 'linkobj' ? `<${text.title}|${text.link}>`
        : type === 'ref' ? `ref(${record.thymer.collections.flatMap(c => c.records).find(r => r.guid === (text.guid ?? text))?.name}${text.title ? '|' + text.title : ''})`
        : type === 'hashtag' ? `{${text}}`
        : (mark[type] || '') + text + (mark[type] || '');
    return items.map(i => `${'  '.repeat(depth(i))}${i.type}: ${i.blob ? i.blob.fileName : i.segments.map(seg).join('')}`.trimEnd());
}

module.exports = { createThymer, folder, fileList, readTree, outline };
