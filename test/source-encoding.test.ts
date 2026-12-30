import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import iconv from 'iconv-lite';
import { generateArtifacts, generationMetadata, selectCode } from '../src/application/generation/artifacts.ts';
import { captureSnapshot, sha256 } from '../src/infrastructure/git/snapshot.ts';
import { decodeFile } from '../src/infrastructure/filesystem/source-file.ts';
import { sourceBytes } from '../src/infrastructure/filesystem/source-encoding.ts';

test('mixed EJB sources are normalized before analysis, with original digests and physical lines', async (t) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-encoding-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const repoPath = path.join(baseDir, 'repo');
    const root = path.join(baseDir, 'snapshot');
    const directory = path.join(baseDir, 'output');
    for (const dir of [repoPath, root, directory]) fs.mkdirSync(dir);
    const java = '@Stateless\r\npublic class ClienteEJB {\r\n    String aviso = "Ação não permitida";\r\n}\r\n';
    const latin = Buffer.from(java, 'latin1');
    const properties = 'preço=“ação” em €\n';
    const utf8 = 'class Café { /* 漢字 */ }\n';
    fs.writeFileSync(path.join(repoPath, 'ClienteEJB.java'), latin);
    fs.writeFileSync(path.join(repoPath, 'i18n.properties'), iconv.encode(properties, 'windows-1252'));
    fs.writeFileSync(path.join(repoPath, 'Café.java'), utf8);
    const binary = Buffer.from([0x80, 0, 0xff, 0xdf]);
    fs.writeFileSync(path.join(repoPath, 'data.bin'), binary);
    const task = {
        url: 'https://example.invalid/legacy.git',
        branch: 'develop',
        sourceName: 'legacy',
        profile: 'fixture',
        enableRepomix: true,
        enableCodegraph: false,
        moduleRoots: [],
        limits: { rmMaxBytes: 20000, rmMaxWords: 4000 },
    };
    const snapshot = await captureSnapshot({ task, baseDir, repoPath, root, local: true });
    assert.deepEqual(fs.readFileSync(path.join(repoPath, 'ClienteEJB.java')), latin);
    assert.deepEqual(fs.readFileSync(path.join(root, 'data.bin')), binary);
    assert.equal(fs.readFileSync(path.join(root, 'ClienteEJB.java'), 'utf8'), java);
    assert.equal(fs.readFileSync(path.join(root, 'i18n.properties'), 'utf8'), properties);
    const files = { 'ClienteEJB.java': java.trim(), 'Café.java': utf8.trim(), 'i18n.properties': properties.trim() };
    const selected = selectCode(snapshot, { files });
    assert.equal(selected.get('Café.java')?.encoding, 'utf-8');
    assert.equal(selected.get('i18n.properties')?.encoding, 'windows-1252');
    const entry = snapshot.inventory.get('ClienteEJB.java');
    assert(entry);
    assert.equal(decodeFile(snapshot, entry).lines[2], '    String aviso = "Ação não permitida";');
    const meta = generationMetadata(snapshot, task, {}, { repomix: 'fixture' }, 'generator');
    const manifest = generateArtifacts({ task, directory, snapshot, meta, selected });
    assert.partialDeepStrictEqual(
        manifest.inventory.find((item) => item.path === entry.path),
        {
            encoding: 'iso-8859-1',
            raw_sha256: sha256(latin),
            newline: 'CRLF',
            terminal_newline: true,
            line_count: 4,
            bom: false,
        },
    );
    const markdown = manifest.artifacts
        .map((item) => fs.readFileSync(path.join(directory, item.localPath), 'utf8'))
        .join('');
    assert(markdown.includes('L000003 |     String aviso = "Ação não permitida";'));
    assert.throws(() => selectCode(snapshot, { files: { 'data.bin': 'anything' } }), /Encoding.*data.bin/);
    assert.throws(() => selectCode(snapshot, { files: { 'ClienteEJB.java': 'changed' } }), /Divergência/);
    fs.writeFileSync(path.join(root, 'ClienteEJB.java'), java.replace('não', 'sim'));
    assert.throws(() => selectCode(snapshot, { files }), /Bytes do snapshot alterados/);
});

test('auto:<codec> keeps UTF-8 and BOMs and bypasses guesses on short legacy text', () => {
    const configured = 'auto: iso-8859-1';
    const short = Buffer.from('// mês', 'latin1');
    assert.equal(sourceBytes(short), null);
    for (const comment of ['// mês', '// é']) {
        const bytes = Buffer.from(comment, 'latin1');
        assert.deepEqual(sourceBytes(bytes, configured), { encoding: 'iso-8859-1', utf8: Buffer.from(comment) });
    }
    const utf8 = Buffer.from('Ação 漢字');
    assert.deepEqual(sourceBytes(utf8, configured), { encoding: 'utf-8', utf8 });
    for (const encoding of ['utf-8', 'utf-16le', 'utf-16be', 'utf-32le', 'utf-32be']) {
        const text = '\uFEFFmês';
        assert.deepEqual(sourceBytes(iconv.encode(text, encoding), configured), { encoding, utf8: Buffer.from(text) });
    }
    assert.equal(sourceBytes(Buffer.from([0x80]), 'auto:windows-1252')?.utf8.toString(), '€');
    assert.equal(sourceBytes(Buffer.from('ABC', 'utf16le'), 'auto:utf-16le')?.utf8.toString(), 'ABC');
    assert.equal(sourceBytes(Buffer.from([0xef, 0xbb, 0xbf, 0xe9]), configured), null);
    assert.equal(sourceBytes(Buffer.from([0x82]), 'auto:shift_jis'), null);
    assert.equal(sourceBytes(Buffer.from([0, 0xe9]), configured), null);
});

test('explicit encodings preserve nested UTF-8 exclusions and undecodable controls stop the snapshot', async (t) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-ignore-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const repoPath = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    const controls = ['.gitignore', 'src/.gitignore', 'src/.ignore', 'src/.repomixignore'];
    for (const name of controls) fs.writeFileSync(path.join(repoPath, name), 'Ação.java\n');
    const capture = (sourceEncoding: string) => {
        const root = fs.mkdtempSync(path.join(baseDir, 'snapshot-'));
        const task = { url: 'https://example.invalid/project.git', branch: 'develop', sourceEncoding };
        return captureSnapshot({ task, baseDir, repoPath, root, local: true });
    };
    for (const codec of ['iso-8859-1', 'utf-16le']) {
        const snapshot = await capture(codec);
        for (const name of controls)
            assert.equal(fs.readFileSync(path.join(snapshot.root, name), 'utf8'), 'Ação.java\n');
    }
    fs.writeFileSync(path.join(repoPath, '.gitignore'), Buffer.from('Ação.java\n', 'latin1'));
    await assert.rejects(capture('auto'), /exclusão.*\.gitignore/);
    for (const codec of ['iso-8859-1', 'auto:iso-8859-1']) {
        const snapshot = await capture(codec);
        assert.equal(fs.readFileSync(path.join(snapshot.root, '.gitignore'), 'utf8'), 'Ação.java\n');
    }
});

test('BOM identifies UTF-8, UTF-16 and UTF-32 in both byte orders before a configured codec', () => {
    const text = '\uFEFFação e 😀\r\nsegunda linha\n';
    for (const encoding of ['utf-8', 'utf-16le', 'utf-16be', 'utf-32le', 'utf-32be'] as const) {
        const bytes = iconv.encode(text, encoding);
        const source = sourceBytes(bytes, 'iso-8859-1');
        assert.equal(source?.encoding, encoding);
        assert.equal(source?.utf8.toString('utf8'), text);
    }
});

test('explicit source encodings handle short, non-Western and ambiguous input without lossy replacement', () => {
    for (const [encoding, text] of [
        ['shift_jis', '名前=東京'],
        ['gb18030', '名称=北京'],
        ['windows-1251', 'Привет мир!'],
        ['cp850', 'coração'],
        ['utf16le', 'Ação'],
        ['iso-8859-1', 'Ã©'],
    ] as const) {
        const bytes = iconv.encode(text, encoding);
        assert.equal(sourceBytes(bytes, encoding)?.utf8.toString('utf8'), text);
    }
    assert.equal(sourceBytes(iconv.encode('// こんにちは世界', 'shift_jis')), null);
    assert.equal(sourceBytes(Buffer.from('// café', 'latin1'))?.utf8.toString('utf8'), '// café');
    assert.equal(sourceBytes(Buffer.from([0xef, 0xbb, 0xbf, 0xff])), null);
    assert.equal(sourceBytes(Buffer.from([0xff, 0xfe, 0x41])), null);
    assert.equal(sourceBytes(Buffer.from([0x82]), 'shift_jis'), null);
    assert.equal(sourceBytes(Buffer.from('ação', 'latin1'), 'utf-8'), null);
});
