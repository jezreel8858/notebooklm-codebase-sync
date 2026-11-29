'use strict';

const fs = require('fs');
const {
  HARD_MAX_BYTES,
  HARD_MAX_WORDS,
  getSafeLimits,
  countWords,
  formatMB,
} = require('./_lib_limits');

const [inputFile, outPrefix, maxBytesArg, repoNameArg, maxWordsArg, branchArg] = process.argv.slice(2);
if (!inputFile || !outPrefix) {
  console.error('Uso: node _split_repomix_md.js <inputFile> <outPrefix> [maxBytes] [repoName] [maxWords] [branch]');
  process.exit(1);
}

const repoName = repoNameArg || outPrefix;
const branchLabel = branchArg ? ` | BRANCH: ${branchArg}` : '';
const safeLimits = getSafeLimits({ maxBytes: maxBytesArg, maxWords: maxWordsArg });
const MAX_BYTES = Math.min(safeLimits.maxBytes, HARD_MAX_BYTES);
const MAX_WORDS = Math.min(safeLimits.maxWords, HARD_MAX_WORDS);

const content = fs.readFileSync(inputFile, 'utf8');
const lines = content.split(/\r?\n/);

// Identifica secoes "## File: <path>" geradas pelo Repomix
const fileStartIndices = [];
for (let i = 0; i < lines.length; i++) {
  if (/^## File:\s+\S/.test(lines[i])) {
    const next1 = (lines[i + 1] || '').trim();
    const next2 = (lines[i + 2] || '').trim();
    if (next1.startsWith('```') || next2.startsWith('```')) {
      fileStartIndices.push(i);
    }
  }
}

const preambleText =
    fileStartIndices.length > 0
        ? lines.slice(0, fileStartIndices[0]).join('\n').trim()
        : content.trim();

const rawSections = [];
for (let idx = 0; idx < fileStartIndices.length; idx++) {
  const start = fileStartIndices[idx];
  const end = idx + 1 < fileStartIndices.length ? fileStartIndices[idx + 1] : lines.length;
  rawSections.push(lines.slice(start, end).join('\n').trimEnd() + '\n');
}

const BANNER_TEMPLATE = `# REPOMIX DUMP | REPO: ${repoName}${branchLabel} | PARTE: 999 DE 999\n\n`;
const BANNER_BYTES = Buffer.byteLength(BANNER_TEMPLATE, 'utf8');
const BANNER_WORDS = countWords(BANNER_TEMPLATE);

/**
 * Divide uma secao individual gigante em sub-secoes validas de Markdown,
 * preservando o cabecalho "## File:" e fechando/reabrindo o fence de codigo.
 */
function splitOversizedSection(sectionText, maxChunkBytes, maxChunkWords) {
  const secLines = sectionText.split('\n');
  const headerLine = secLines[0] || '## File: (desconhecido)';

  let fenceLine = '';
  let bodyStartIdx = 1;
  for (let i = 1; i <= Math.min(3, secLines.length - 1); i++) {
    if (/^`{3,}/.test(secLines[i].trim())) {
      fenceLine = secLines[i].trim();
      bodyStartIdx = i + 1;
      break;
    }
  }
  const fenceClose = fenceLine ? fenceLine.match(/^`+/)[0] : '';

  let bodyEndIdx = secLines.length;
  while (bodyEndIdx > bodyStartIdx && secLines[bodyEndIdx - 1].trim() === '') {
    bodyEndIdx--;
  }
  if (fenceClose && bodyEndIdx > bodyStartIdx && secLines[bodyEndIdx - 1].trim() === fenceClose) {
    bodyEndIdx--;
  }

  const bodyLines = secLines.slice(bodyStartIdx, bodyEndIdx);
  const subChunks = [];
  let acc = [];
  let accBytes = 0;
  let accWords = 0;

  const overheadBytes = Buffer.byteLength(`${headerLine} (trecho 999)\n${fenceLine}\n${fenceClose}\n\n`, 'utf8');
  const overheadWords = countWords(`${headerLine} (trecho 999)\n${fenceLine}\n${fenceClose}\n\n`);
  const limitBytes = Math.max(4096, maxChunkBytes - overheadBytes);
  const limitWords = Math.max(1000, maxChunkWords - overheadWords);

  for (const line of bodyLines) {
    const lineWithNl = line + '\n';
    const lBytes = Buffer.byteLength(lineWithNl, 'utf8');
    const lWords = countWords(lineWithNl);

    if (acc.length > 0 && (accBytes + lBytes > limitBytes || accWords + lWords > limitWords)) {
      subChunks.push(acc.join('\n'));
      acc = [];
      accBytes = 0;
      accWords = 0;
    }
    acc.push(line);
    accBytes += lBytes;
    accWords += lWords;
  }
  if (acc.length > 0) subChunks.push(acc.join('\n'));

  return subChunks.map((chunkBody, idx) => {
    const title = `${headerLine} (trecho ${idx + 1}/${subChunks.length})`;
    return fenceLine
        ? `${title}\n${fenceLine}\n${chunkBody}\n${fenceClose}\n`
        : `${title}\n${chunkBody}\n`;
  });
}

const sections = [];
const maxSectionBytes = MAX_BYTES - BANNER_BYTES - 1024;
const maxSectionWords = MAX_WORDS - BANNER_WORDS - 100;

for (const sec of rawSections) {
  const secBytes = Buffer.byteLength(sec, 'utf8');
  const secWords = countWords(sec);
  if (secBytes > maxSectionBytes || secWords > maxSectionWords) {
    console.warn(
        `[SPLIT] [AVISO] Arquivo individual excede limite (${formatMB(secBytes)} MB, ${secWords} palavras): ${sec.split('\n')[0]} -> dividindo em trechos.`
    );
    sections.push(...splitOversizedSection(sec, maxSectionBytes, maxSectionWords));
  } else {
    sections.push(sec);
  }
}

const parts = [];
let currentChunks = [];
let currentBytes = BANNER_BYTES;
let currentWords = BANNER_WORDS;

function flushPart() {
  if (currentChunks.length > 0) {
    parts.push(currentChunks);
    currentChunks = [];
    currentBytes = BANNER_BYTES;
    currentWords = BANNER_WORDS;
  }
}

if (preambleText) {
  const preBlock = `${preambleText}\n\n`;
  const preBytes = Buffer.byteLength(preBlock, 'utf8');
  const preWords = countWords(preBlock);
  if (currentBytes + preBytes > MAX_BYTES || currentWords + preWords > MAX_WORDS) {
    const preParts = splitOversizedSection(`## Preamble\n${preambleText}`, maxSectionBytes, maxSectionWords);
    for (const p of preParts) {
      currentChunks.push(p);
      flushPart();
    }
  } else {
    currentChunks.push(preBlock);
    currentBytes += preBytes;
    currentWords += preWords;
  }
}

for (const sec of sections) {
  const secBytes = Buffer.byteLength(sec + '\n', 'utf8');
  const secWords = countWords(sec);

  if (
      currentChunks.length > 0 &&
      (currentBytes + secBytes > MAX_BYTES || currentWords + secWords > MAX_WORDS)
  ) {
    flushPart();
  }

  currentChunks.push(sec);
  currentBytes += secBytes;
  currentWords += secWords;
}
flushPart();

const totalParts = Math.max(parts.length, 1);

if (parts.length <= 1) {
  const fname = `${outPrefix}.md`;
  const banner = `# REPOMIX DUMP | REPO: ${repoName}${branchLabel} | PARTE: 1 DE 1\n\n`;
  const body = parts.length === 1 ? parts[0].join('\n') : content;
  const fullText = banner + body;

  fs.writeFileSync(fname, fullText, 'utf8');
  const bytes = Buffer.byteLength(fullText, 'utf8');
  const words = countWords(fullText);
  console.log(`[SPLIT] Criado arquivo unico: ${fname} (${formatMB(bytes)} MB, ${words} palavras)`);
} else {
  for (let i = 0; i < parts.length; i++) {
    const partNum = i + 1;
    const fname = `${outPrefix}.${partNum}.md`;
    const banner = `# REPOMIX DUMP | REPO: ${repoName}${branchLabel} | PARTE: ${partNum} DE ${totalParts}\n\n`;
    const fullText = banner + parts[i].join('\n');

    fs.writeFileSync(fname, fullText, 'utf8');
    const bytes = Buffer.byteLength(fullText, 'utf8');
    const words = countWords(fullText);
    console.log(
        `[SPLIT] Parte ${partNum}/${totalParts}: ${fname} (${formatMB(bytes)} MB, ${words} palavras)`
    );
  }
}

console.log(`[SPLIT] Concluido (${repoName}): ${totalParts} parte(s).`);
