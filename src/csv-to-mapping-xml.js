#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { Command, InvalidArgumentError } = require('commander');
const { IgConfig } = require('./ig-config');
const { parsePo, translationFor } = require('./po');

// Read logical CSV records, including quoted newlines and escaped quotes.
class CsvParser {
  static parse(text) {
    const records = [];
    let row = [], cell = '', quoted = false, closed = false;
    text = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') { quoted = false; closed = true; }
        else cell += ch;
      } else if (ch === ',' || ch === '\n' || ch === '\r') {
        row.push(cell); cell = ''; closed = false;
        if (ch !== ',') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          records.push(row); row = [];
        }
      } else if (ch === '"' && cell === '' && !closed) quoted = true;
      else {
        if (closed || ch === '"') throw new Error('Invalid CSV quoting');
        cell += ch;
      }
    }
    if (quoted) throw new Error('Unterminated quoted CSV field');
    if (cell !== '' || row.length || closed) records.push([...row, cell]);
    return records;
  }
}

function escapeXml(value) {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(value)) {
    throw new Error('Input contains characters forbidden in XML');
  }
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

class MappingArtifact {
  constructor(row, label, canonicalBase) {
    const match = row?.[0]?.trim().match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (!match || row.slice(1).some(value => value.trim())) {
      throw new Error(`${label} record must contain one Markdown artifact link`);
    }
    const [, name, url] = match;
    this.name = name;
    this.url = url;
    this.canonicalBase = canonicalBase;
  }

  get href() {
    if (this.canonicalBase && this.url.startsWith(this.canonicalBase)) {
      const id = this.url.split('#')[0].split('/').pop();
      return `StructureDefinition-${id}.html`;
    } else {
      return this.url;
    }
  }

}

class MappingXML {
  constructor(source, target, groupHeaders, headers, rows) {
    if (!headers?.length || headers.some(header => !header.trim())) throw new Error('Missing column headers');
    if (!groupHeaders?.[0]?.trim() || groupHeaders.length > headers.length) {
      throw new Error('Group headers must start in the first column and fit within the column headers');
    }
    rows.forEach((row, index) => {
      if (row.length !== headers.length) throw new Error(`Data record ${index + 1}: expected ${headers.length} columns, got ${row.length}`);
    });
    this.source = source;
    this.target = target;
    this.headers = headers;
    this.groups = [];
    for (let column = 0; column < headers.length; column++) {
      const name = groupHeaders[column]?.trim();
      if (name) {
        this.groups.push({ name, colspan: 1 });
      } else {
        this.groups[this.groups.length - 1].colspan++;
      }
    }
    this.rows = rows;
  }

  static fromCsv(text, canonicalBase = new IgConfig().canonicalBase) {
    const records = CsvParser.parse(text);
    return new MappingXML(
      new MappingArtifact(records[0], 'Source', canonicalBase),
      new MappingArtifact(records[1], 'Target', canonicalBase),
      records[2],
      records[3],
      records.slice(4).filter(row => row.some(value => value.trim()))
    );
  }

  renderCell(value) {
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    const result = [];
    let inList = false;
    for (const line of lines) {
      const bullet = line.match(/^\s*[*-]\s+(.*)$/);
      if (bullet) {
        if (!inList) result.push('<ul>');
        result.push(`<li>${escapeXml(bullet[1])}</li>`);
        inList = true;
      } else {
        if (inList) result.push('</ul>');
        else if (result.length) result.push('<br />');
        inList = false;
        result.push(escapeXml(line));
      }
    }
    if (inList) result.push('</ul>');
    return result.join('');
  }

  forLanguage(language, translations = new Map()) {
    const translate = value => language === 'en' ? (translations.get(value) || value) : value;
    const columns = [];
    for (let column = 0; column < this.headers.length; column++) {
      const current = this.headers[column].match(/^(.*?)\s*\((en|nl)\)$/);
      const next = this.headers[column + 1]?.match(/^(.*?)\s*\((en|nl)\)$/);
      if (current && next && current[2] !== next[2]) {
        const index = current[2] === language ? column : column + 1;
        columns.push({ index, header: (index === column ? current : next)[1].trim(), shared: false });
        column++;
      } else {
        columns.push({ index: column, header: this.headers[column], shared: true });
      }
    }
    const originalGroups = this.groups.flatMap((group, index) => Array(group.colspan).fill(index));
    const groupHeaders = columns.map((column, index) => index === 0 ||
      originalGroups[column.index] !== originalGroups[columns[index - 1].index]
      ? this.groups[originalGroups[column.index]].name : '');
    const mapping = new MappingXML(this.source, this.target, groupHeaders,
      columns.map(column => column.shared ? translate(column.header) : column.header),
      this.rows.map(row => columns.map(column => column.shared ? translate(row[column.index]) : row[column.index])));
    // Keep element-link semantics even when the displayed header is translated.
    mapping.elementColumns = columns.map(column => column.header.trim() === 'Element');
    return mapping;
  }

  #renderCellContent(value, column, artifact) {
    if ((this.elementColumns?.[column] ?? (this.headers[column].trim() === 'Element')) && value.trim()) {
      const href = artifact.href.split('#')[0] + '#' + encodeURI(value.trim());
      return `<a href="${escapeXml(href)}">${escapeXml(value)}</a>`;
    } else {
      return this.renderCell(value);
    }
  }

  #headerClass(group, subheader = false) {
    if (group.name === this.source.name) return subheader ? 'src-sub' : 'src-head';
    if (group.name === this.target.name) return subheader ? 'tgt-sub' : 'tgt-head';
    return subheader ? 'relsub' : 'relhead';
  }

  #renderGroupHeaders() {
    return this.groups.map(group => {
      const artifact = [this.source, this.target].find(item => item.name === group.name);
      let content = escapeXml(group.name);
      if (artifact) {
        content = `<a href="${escapeXml(artifact.href)}">${content}</a>`;
      }
      return `<th colspan="${group.colspan}" class="${this.#headerClass(group)}">${content}</th>`;
    }).join('');
  }

  toXml() {
    const { source, target, headers, rows } = this;
    const columnClasses = this.groups.flatMap(group => Array(group.colspan).fill(this.#headerClass(group, true)));
    const columnArtifacts = this.groups.flatMap(group =>
      Array(group.colspan).fill(group.name === target.name ? target : source));
    const title = escapeXml(`${source.name} → ${target.name}`);
    const body = rows.map(row => {
      return '          <tr>' + row.map((value, column) => `<td>${this.#renderCellContent(value, column, columnArtifacts[column])}</td>`).join('') + '</tr>';
    }).join('\n');
    return `<?xml version="1.0" encoding="utf-8"?>
<div xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <meta http-equiv="Content-Type" content="application/xhtml+xml; charset=UTF-8" />
    <title>${title}</title>
  </head>
  <body>
    <h3>${title}</h3>
    <div class="table-wrap">
      <strong>Mapping Context</strong>
      <ul>
        <li><strong>Source artifact:</strong> <a href="${escapeXml(source.href)}">${escapeXml(source.name)}</a></li>
        <li><strong>Target artifact:</strong> <a href="${escapeXml(target.href)}">${escapeXml(target.name)}</a></li>
      </ul>
    </div>
    <div class="table-wrap">
      <table summary="${title}">
        <caption>${title}</caption>
        <thead>
          <tr>${this.#renderGroupHeaders()}</tr>
          <tr>${headers.map((header, column) => `<th class="${columnClasses[column]}">${escapeXml(header)}</th>`).join('')}</tr>
        </thead>
        <tbody>
${body}
        </tbody>
      </table>
    </div>
  </body>
</div>
`;
  }
}

class MappingGenerator {
  constructor(files, outputFolder) {
    this.files = files;
    this.outputFolder = outputFolder;
  }

  generate() {
    const { files, outputFolder } = this;
    const { canonicalBase } = new IgConfig();
    const translations = new Map(parsePo(fs.readFileSync(path.join(__dirname, 'translations', 'csv-to-mapping-xml.en.po'), 'utf8'))
      .filter(entry => entry.msgid && !entry.msgctxt && !entry.comments.some(comment => /^#,.*\bfuzzy\b/.test(comment)))
      .map(entry => [entry.msgid, translationFor(entry)]));
    // Validate all files and output names before writing anything.
    const outputs = new Map();
    for (const file of files) {
      try {
        const mappingXml = MappingXML.fromCsv(fs.readFileSync(file, 'utf8'), canonicalBase);
        for (const language of ['en', 'nl']) {
          const filename = `${path.parse(file).name}-${language}.xml`;
          const key = filename.toLowerCase();
          if (outputs.has(key)) throw new Error(`Duplicate output ${filename} (also produced by ${outputs.get(key).file})`);
          outputs.set(key, { filename, xml: mappingXml.forLanguage(language, translations).toXml(), file });
        }
      } catch (error) { throw new Error(`${file}: ${error.message}`); }
    }
    fs.mkdirSync(outputFolder, { recursive: true });
    for (const mapping of outputs.values()) fs.writeFileSync(path.join(outputFolder, mapping.filename), mapping.xml, 'utf8');
    return outputs.size;
  }
}

if (require.main === module) {
  new Command().name('csv-to-mapping-xml').description('Create XHTML mapping tables from CSV files.')
    .argument('<csvFiles...>', 'CSV files or wildcard patterns (*, ?, **) to convert', (input, files = []) => {
      try {
        const absolute = path.resolve(input);
        let matches;
        if (fs.existsSync(absolute)) {
          if (!fs.statSync(absolute).isFile()) throw new Error(`Expected a CSV file: ${input}`);
          matches = [absolute];
        } else {
          const pattern = path.sep === '\\' ? absolute.replaceAll('\\', '/') : absolute;
          matches = fs.globSync(pattern)
            .filter(filename => fs.statSync(filename).isFile())
            .map(filename => path.resolve(filename)).sort();
          if (!matches.length) throw new Error(`No CSV files match: ${input}`);
        }
        return [...new Set([...files, ...matches])];
      } catch (error) {
        throw new InvalidArgumentError(error.message);
      }
    })
    .requiredOption('--outputFolder <directory>', 'Destination for mapping XML files')
    .action((csvFiles, options) => {
      try { console.log(`Created ${new MappingGenerator(csvFiles, options.outputFolder).generate()} mapping file(s).`); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    }).parse();
}

module.exports = { CsvParser, MappingArtifact, MappingTable: MappingXML, MappingGenerator };
