// DOI files are parsed locally in the extension page. No spreadsheet content is uploaded.
// Angle brackets and semicolons are valid inside older Wiley DOIs, e.g.
// 10.1002/1097-0290(20000120)72:2<231::aid-bit11>3.0.co;2-s.
const DOI_PATTERN = /10\.\d{4,9}\/[^\s"'，。；、|,]+/gi;

function cleanDoi(value) {
  let doi = value.toLowerCase();
  while (/[.,;:!?\]}]$/.test(doi)) doi = doi.slice(0, -1);
  while (doi.endsWith(')') &&
         (doi.match(/\)/g) || []).length > (doi.match(/\(/g) || []).length) {
    doi = doi.slice(0, -1);
  }
  return doi;
}

function collectDois(text, seen, dois) {
  for (const match of String(text || '').matchAll(DOI_PATTERN)) {
    const doi = cleanDoi(match[0]);
    if (doi && !seen.has(doi)) {
      seen.add(doi);
      dois.push(doi);
    }
  }
}

function parseXml(xmlText, filename) {
  const document = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (document.getElementsByTagName('parsererror').length) {
    throw new Error(`Excel 内的 XML 无法解析：${filename}`);
  }
  return document;
}

function descendants(element, name) {
  return Array.from(element.getElementsByTagNameNS('*', name));
}

async function parseXlsx(file) {
  if (file.size > 80 * 1024 * 1024) throw new Error('Excel 文件超过 80 MB，请先拆分。');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const sharedStrings = [];
  const stringsFile = zip.file('xl/sharedStrings.xml');
  if (stringsFile) {
    const xml = parseXml(await stringsFile.async('string'), 'sharedStrings.xml');
    for (const item of descendants(xml, 'si')) {
      sharedStrings.push(descendants(item, 't').map(node => node.textContent).join(''));
    }
  }

  const sheetNames = Object.keys(zip.files).filter(name =>
    /^xl\/worksheets\/[^/]+\.xml$/i.test(name)).sort();
  if (!sheetNames.length) throw new Error('Excel 文件中没有可读取的工作表。');
  const seen = new Set();
  const dois = [];
  for (const sheetName of sheetNames) {
    const xml = parseXml(await zip.file(sheetName).async('string'), sheetName);
    for (const cell of descendants(xml, 'c')) {
      const type = cell.getAttribute('t');
      let value = '';
      if (type === 'inlineStr') {
        value = descendants(cell, 't').map(node => node.textContent).join('');
      } else {
        value = descendants(cell, 'v')[0]?.textContent || '';
        if (type === 's') value = sharedStrings[Number(value)] || '';
      }
      collectDois(value, seen, dois);
    }
  }
  return dois;
}

async function parseDoiFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx')) return parseXlsx(file);
  if (/\.(csv|tsv|txt)$/.test(name)) {
    const seen = new Set();
    const dois = [];
    collectDois(await file.text(), seen, dois);
    return dois;
  }
  throw new Error('仅支持 .xlsx、.csv、.tsv、.txt；旧版 .xls 请另存为 .xlsx。');
}

function articleForDoi(doi) {
  let kind = 'other';
  let url = `https://doi.org/${doi}`;
  if (/^10\.1099\/(?:ijs\.|ijsem\.|00207713-)/.test(doi)) {
    kind = 'ijsem';
    url = `https://www.microbiologyresearch.org/content/journal/ijsem/${doi}`;
  } else if (/^10\.1007\/97[89]/.test(doi)) {
    kind = 'book';
  } else if (doi.startsWith('10.1007/')) {
    kind = 'springer';
    url = `https://link.springer.com/article/${doi}`;
  } else if (doi.startsWith('10.1016/')) {
    kind = 'elsevier';
  } else if (doi.startsWith('10.1093/')) {
    kind = 'oup';
  } else if (doi.startsWith('10.1038/')) {
    kind = 'nature';
  } else if (doi.startsWith('10.1111/') || doi.startsWith('10.1002/')) {
    kind = 'wiley';
  } else if (doi.startsWith('10.4056/')) {
    kind = 'pmc';
  }
  return {doi, kind, url, title: '', species: '', strain: '', cached_text: ''};
}
