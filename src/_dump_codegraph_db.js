'use strict';

const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const {
  HARD_MAX_BYTES,
  HARD_MAX_WORDS,
  getSafeLimits,
  countWords,
  formatMB,
} = require('./_lib_limits');

const [dbPath, outPrefix, maxBytesArg, repoNameArg, maxWordsArg, branchArg] = process.argv.slice(2);
if (!dbPath || !outPrefix) {
  console.error('Uso: node _dump_codegraph_db.js <dbPath> <outPrefix> [maxBytes] [repoName] [maxWords] [branch]');
  process.exit(1);
}

const repoName = repoNameArg || outPrefix;
const branchLabel = branchArg ? ` | BRANCH: ${branchArg}` : '';
const safeLimits = getSafeLimits({ maxBytes: maxBytesArg, maxWords: maxWordsArg });
const MAX_BYTES = Math.min(safeLimits.maxBytes, HARD_MAX_BYTES);
const MAX_WORDS = Math.min(safeLimits.maxWords, HARD_MAX_WORDS);

function safeJsonStringify(value) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === 'bigint') {
      return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(v)
          : v.toString();
    }
    return v;
  });
}

let part = 1;
let curBytes = 0;
let curWords = 0;
let fd = null;
let currentPartFile = '';
const generatedParts = [];

function closeCurrentFd() {
  if (typeof fd === 'number') {
    try { fs.closeSync(fd); } catch (_) {}
    fd = null;
    if (currentPartFile) {
      generatedParts.push({ file: currentPartFile, bytes: curBytes, words: curWords });
    }
    currentPartFile = '';
  }
}

function writeRaw(text) {
  const buf = Buffer.from(text, 'utf8');
  fs.writeSync(fd, buf);
  curBytes += buf.length;
  curWords += countWords(text);
}

function rotateFile(continuationHeader) {
  closeCurrentFd();
  const partNum = part++;
  currentPartFile = `${outPrefix}-${partNum}.txt`;
  fd = fs.openSync(currentPartFile, 'w');
  curBytes = 0;
  curWords = 0;

  writeRaw(`# CODEGRAPH DUMP | REPO: ${repoName}${branchLabel} | PARTE: ${partNum}\n\n`);
  if (continuationHeader) {
    writeRaw(continuationHeader);
  }
}

function writeOversizedRecord(text, continuationHeader) {
  console.warn('[DBDUMP] [AVISO] Registro individual excede limite da parte; dividindo sem perda.');
  let pos = 0;
  let chunkIdx = 1;

  while (pos < text.length) {
    if (chunkIdx > 1 || curBytes > 512) {
      rotateFile(continuationHeader);
    }
    const availBytes = Math.max(4096, MAX_BYTES - curBytes - 256);
    const availWords = Math.max(1000, MAX_WORDS - curWords - 64);

    let step = Math.min(text.length - pos, availBytes);
    let slice = text.slice(pos, pos + step);
    while (
        step > 1 &&
        (Buffer.byteLength(slice, 'utf8') > availBytes || countWords(slice) > availWords)
        ) {
      step = Math.floor(step * 0.75);
      slice = text.slice(pos, pos + step);
    }

    writeRaw(`# REGISTRO_LONGO_PARTE_${chunkIdx}: ${slice.replace(/\n$/, '')}\n`);
    pos += step;
    chunkIdx++;
  }
}

function writeBlock(text, continuationHeader) {
  const bufBytes = Buffer.byteLength(text, 'utf8');
  const words = countWords(text);

  if (typeof fd !== 'number') {
    rotateFile('');
  } else if (curBytes > 0 && (curBytes + bufBytes > MAX_BYTES || curWords + words > MAX_WORDS)) {
    rotateFile(continuationHeader);
  }

  if (curBytes + bufBytes > MAX_BYTES || curWords + words > MAX_WORDS) {
    writeOversizedRecord(text, continuationHeader);
    return;
  }

  writeRaw(text);
}

const db = new DatabaseSync(dbPath, { readOnly: true });

try {
  const tables = db
      .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name"
      )
      .all();

  const tableStats = [];
  const summaryLines = [
    `=== RESUMO DO GRAFO (${repoName}${branchArg ? ` @ ${branchArg}` : ''}) ===`,
    '# Formato: linhas em JSON array compacto na ordem de # COLS (valores null finais omitidos)',
  ];

  for (const { name } of tables) {
    const safeName = name.replace(/"/g, '""');
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM "${safeName}"`).get().total || 0);
    tableStats.push({ name, safeName, total });
    summaryLines.push(`- ${name}: ${total} registros`);
  }
  summaryLines.push('', '');
  writeBlock(summaryLines.join('\n'), '');

  for (const { name, safeName, total } of tableStats) {
    if (total === 0) continue;

    const cols = db.prepare(`PRAGMA table_info("${safeName}")`).all().map((c) => c.name);
    if (cols.length === 0) continue;

    const colsHeader = `# COLS: ${JSON.stringify(cols)}\n`;
    const startHeader = `=== TABELA: ${name} (${total} registros) ===\n${colsHeader}`;
    const contHeader = `=== TABELA: ${name} === (continuacao)\n${colsHeader}`;

    const headerBytes = Buffer.byteLength(startHeader, 'utf8');
    const headerWords = countWords(startHeader);
    if (
        typeof fd === 'number' &&
        curBytes > 0 &&
        (curBytes + headerBytes + 512 > MAX_BYTES || curWords + headerWords + 50 > MAX_WORDS)
    ) {
      rotateFile('');
    }

    writeBlock(startHeader, '');

    const stmt = db.prepare(`SELECT * FROM "${safeName}"`);
    for (const row of stmt.iterate()) {
      const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
      while (vals.length > 0 && vals[vals.length - 1] === null) vals.pop();
      writeBlock(`${safeJsonStringify(vals)}\n`, contHeader);
    }

    if (typeof fd === 'number' && curBytes + 1 <= MAX_BYTES && curWords <= MAX_WORDS) {
      writeRaw('\n');
    }
  }

  closeCurrentFd();

  if (generatedParts.length === 1) {
    const singleFile = `${outPrefix}.txt`;
    fs.renameSync(generatedParts[0].file, singleFile);
    generatedParts[0].file = singleFile;
    console.log(
        `[DBDUMP] Arquivo unico: ${singleFile} (${formatMB(generatedParts[0].bytes)} MB, ${generatedParts[0].words} palavras)`
    );
  } else {
    generatedParts.forEach((p, idx) => {
      console.log(
          `[DBDUMP] Parte ${idx + 1}/${generatedParts.length}: ${p.file} (${formatMB(p.bytes)} MB, ${p.words} palavras)`
      );
    });
  }

  const totalBytes = generatedParts.reduce((acc, p) => acc + p.bytes, 0);
  const totalWords = generatedParts.reduce((acc, p) => acc + p.words, 0);
  console.log(
      `[DBDUMP] Concluido (${repoName}): ${generatedParts.length} parte(s), ${formatMB(totalBytes)} MB, ${totalWords} palavras.`
  );
} catch (err) {
  console.error(`[DBDUMP] [ERRO] Falha ao exportar ${dbPath}: ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  closeCurrentFd();
  try { db.close(); } catch (_) {}
}
