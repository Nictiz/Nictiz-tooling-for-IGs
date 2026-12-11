#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { isDeepStrictEqual } = require('node:util');
const commander= require('commander');
const { loadCatalog } = require('./po');
const { ProfileSnapshotCache, ValidatorSnapshotGenerator, hasSnapshot } = require('./profile-snapshot-cache');
const { IgConfig } = require('./ig-config');


class ComparisonReportI18n {
  static #defaultTemplates = new Map([
    ['cardinality', '* Cardinality: {source} versus {target}'],
    ['valueSet', '* ValueSet: {source} versus {target}'],
    ['bindingStrength', '* Binding strength: {source} versus {target}'],
    ['new extension', '* New extension: {target}'],
  ]);

  constructor(parameters) {
    this.base = parameters['i18n-default-lang'];
    const additional = parameters['i18n-lang'] ?? [];
    this.languages = [...new Set([this.base, ...(Array.isArray(additional) ? additional : [additional])])];
    for (const language of this.languages) {
      if (typeof language !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(language)) {
        throw new Error('Expected language tags in parameters.i18n-default-lang and parameters.i18n-lang');
      }
    }
    this.templates = new Map([...ComparisonReportI18n.#defaultTemplates].map(([key, fallback]) => {
      const template = this.translate(`difference.${key === 'new extension' ? 'newExtension' : key}`, this.base, fallback);
      const fields = [...template.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]);
      const expected = key === 'new extension' ? ['target'] : ['source', 'target'];
      if (/[\r\n]/.test(template) || fields.length !== expected.length || expected.some(field => fields.filter(item => item === field).length !== 1)) {
        throw new Error(`Invalid difference template: ${key}`);
      }
      const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = template.split(/\{(?:source|target)\}/).map(escape).join('(.*?)');
      return [key, { template, fields, pattern: new RegExp(`^${pattern}$`) }];
    }));
  }

  translate(value, language = this.base, fallback = value) {
    const catalogFor = lang => loadCatalog(path.join(__dirname, 'translations', `profile-differences.${lang}.po`));
    return catalogFor(language).get(value) || (fallback !== value ? fallback : catalogFor('en').get(value) || fallback);
  }

  format(difference) {
    const template = this.templates.get(difference.key);
    if (!template) throw new Error(`Unsupported report difference: ${difference.key}`);
    const text = template.template.replace(/\{(source|target)\}/g, (_, field) => difference[field]);
    const parsed = this.parse(text);
    if (parsed.key !== difference.key || parsed.source !== difference.source || parsed.target !== difference.target) {
      throw new Error(`Ambiguous report difference: ${text}`);
    }
    return text;
  }

  parse(text) {
    const matches = [];
    for (const [key, { fields, pattern }] of this.templates) {
      const match = pattern.exec(text);
      if (match) matches.push({ key, source: '', target: '', ...Object.fromEntries(fields.map((field, index) => [field, match[index + 1]])) });
    }
    if (matches.length !== 1) throw new Error(`Unsupported or ambiguous report difference: ${text}`);
    return matches[0];
  }
}

const PROFILE_EXTENSIONS = new Set([
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile',
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile',
]);
const ADDITIONAL_BINDING_URL = 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding';
const ADDITIONAL_BINDING_FIELDS = new Set([
  'key', 'purpose', 'valueSet', 'documentation', 'shortDoco', 'usage', 'any',
]);

function readJson(filename) {
  return JSON.parse((fs.readFileSync(filename, 'utf8')).replace(/^\uFEFF/, ''));
}

/**
 * A profile comparison CSV report. Elements contain Difference instances with
 * a key and source/target values, serialized using property-specific Markdown bullets.
 *
 * The first two CSV records each contain one Markdown profile link. The third
 * is a grouping row with profile names and Differential, followed by
 * localized element/difference headers and one notes column per configured language.
 * Each subsequent record contains difference bullets in the base language.
 */
class ProfileComparisonReport {
  static Difference = class Difference {
    static #keys = new Set(['cardinality', 'valueSet', 'bindingStrength', 'new extension']);

    constructor(key, source, target) {
      if (!Difference.#keys.has(key)) throw new Error(`Unsupported report difference: ${key}`);
      if (typeof source !== 'string' || typeof target !== 'string') {
        throw new Error('Difference source and target must be strings');
      }
      if (key === 'cardinality' && ![source, target].every(value => /^\d+\.\.(?:\d+|\*)$/.test(value))) {
        throw new Error('Cardinality differences must use min..max values');
      }
      if (key === 'new extension' && (source !== '' || !target)) {
        throw new Error('New extension differences require an empty source and a sliceName target');
      }
      this.key = key;
      this.source = source;
      this.target = target;
    }

    toMarkdown(language) {
      return language.format(this);
    }

    static fromMarkdown(markdown, language) {
      const { key, source, target } = language.parse(markdown);
      return new Difference(key, source, target);
    }
  };

  static ReportElement = class ReportElement {
    constructor(sourcePath, differences = [], notes = {}, targetPath = sourcePath) {
      if (typeof sourcePath !== 'string' || typeof targetPath !== 'string' || !Array.isArray(differences) || !notes || typeof notes !== 'object' || Array.isArray(notes) || Object.values(notes).some(note => typeof note !== 'string')) {
        throw new Error('Report elements require a string path, an array of differences, and string notes by language');
      }
      this.sourcePath = sourcePath;
      this.targetPath = targetPath;
      this.differences = [];
      this.notes = notes;
      for (const difference of differences) {
        if (!(difference instanceof ProfileComparisonReport.Difference)) {
          throw new Error('Report element differences must be Difference instances');
        }
        this.addDifference(difference.key, difference.source, difference.target);
      }
    }

    addDifference(key, source, target) {
      const difference = new ProfileComparisonReport.Difference(key, source, target);
      const existing = this.differences.find(item => item.key === key &&
        (key !== 'new extension' || item.target === target));
      if (existing) {
        if (!isDeepStrictEqual(existing, difference)) {
          throw new Error(`${this.sourcePath}: existing ${key} difference does not match ${source} versus ${target}`);
        }
        return;
      }
      this.differences.push(difference);
    }
  };

  constructor(parameters = new IgConfig().parameters) {
    this.language = new ComparisonReportI18n(parameters);
    this.filePath = null;
    this.profileName = null;
    this.profileCanonical = null;
    this.referencedProfileName = null;
    this.referencedProfileCanonical = null;
    this.elements = [];
  }

  static fromFileIfExists(filePath, parameters) {
    const report = new this(parameters);
    report.filePath = filePath;
    if (fs.existsSync(filePath)) {
      report.load(filePath);
    }
    return report;
  }

  /** Write a UTF-8 CSV file synchronously, replacing any existing file. */
  save(filePath = null) {
    const target = filePath || this.filePath;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, this.toCsv(), 'utf8');
  }

  load(filePath) {
    this.filePath = filePath;
    const csv = fs.readFileSync(filePath, 'utf8');

    const rows = ProfileComparisonReport.#parseCsv(csv.replace(/^\uFEFF/, ''));
    if (rows.length < 4) throw new Error('Report requires two profile links, a grouping row, and a header row');
    [this.profileName, this.profileCanonical] = ProfileComparisonReport.#readLink(rows[0]);
    [this.referencedProfileName, this.referencedProfileCanonical] = ProfileComparisonReport.#readLink(rows[1]);
    if (!isDeepStrictEqual(rows[2], this.groupHeaders())) {
      throw new Error('Expected report grouping header: source profile,Differential,output profile');
    }
    if (!isDeepStrictEqual(rows[3], this.headers())) {
      throw new Error(`Expected report header: ${this.headers().join(',')}`);
    }
    this.elements = rows.slice(4).map((row, index) => {
      if (row.length !== this.headers().length) throw new Error(`Report record ${index + 5} must have ${this.headers().length} columns`);
      const differences = row[1] ? row[1].split(/\r?\n/).map(line => ProfileComparisonReport.Difference.fromMarkdown(line, this.language)) : [];
      return new ProfileComparisonReport.ReportElement(row[0], differences,
        Object.fromEntries(this.language.languages.map((language, index) => [language, row[index + 3]])), row[2]);
    });
  }

  /** Add a property difference once; an existing entry must describe the same values. */
  addDifference(element, property, source, target, targetPath = element) {
    let entry = this.elements.find(item => item.sourcePath === element);
    if (!entry) {
      entry = new ProfileComparisonReport.ReportElement(element, [], Object.fromEntries(this.language.languages.map(language => [language, ''])), targetPath);
      entry.addDifference(property, source, target);
      this.elements.push(entry);
      return;
    }
    entry.addDifference(property, source, target);
    entry.targetPath = targetPath;
  }

  toCsv() {
    const rows = [
      [ProfileComparisonReport.#link(this.profileName, this.profileCanonical)],
      [ProfileComparisonReport.#link(this.referencedProfileName, this.referencedProfileCanonical)],
      this.groupHeaders(),
      this.headers(),
      ...this.elements.map(({ sourcePath, differences, targetPath, notes }) => [
        sourcePath,
        differences.map(difference => difference.toMarkdown(this.language)).join('\n'),
        targetPath,
        ...this.language.languages.map(language => notes[language] || ''),
      ]),
    ];
    return rows.map(row => row.map(ProfileComparisonReport.#quote).join(',')).join('\r\n') + '\r\n';
  }

  headers() {
    return ['column.element', 'column.differences', 'column.element'].map(value => this.language.translate(value))
      .concat(this.language.languages.map(language => `${this.language.translate('column.notes', language)} (${language})`));
  }

  groupHeaders() {
    return [this.profileName, this.language.translate('group.differential'), this.referencedProfileName, ...this.language.languages.map(() => '')];
  }

  static #link(name, canonical) {
    if (typeof name !== 'string' || typeof canonical !== 'string' || /[\r\n]/.test(name + canonical)) {
      throw new Error('Profile names and canonicals must be single-line strings');
    }
    const escape = value => value.replace(/[\\\[\]()]/g, '\\$&');
    return `[${escape(name)}](${escape(canonical)})`;
  }

  static #readLink(row) {
    const match = row.length === 1 && /^\[((?:\\.|[^\]\\])*)\]\(((?:\\.|[^)\\])*)\)$/.exec(row[0]);
    if (!match) throw new Error('Expected a single Markdown profile link');
    return match.slice(1).map(value => value.replace(/\\([\\\[\]()])/g, '$1'));
  }

  static #quote(value) {
    if (typeof value !== 'string') throw new Error('CSV fields must be strings');
    return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  }

  /** Parse CSV without splitting quoted multiline fields or coercing cell values. */
  static #parseCsv(csv) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    let closed = false;
    for (let i = 0; i < csv.length; i++) {
      const char = csv[i];
      if (quoted) {
        if (char !== '"') field += char;
        else if (csv[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (char === ',') {
        row.push(field); field = ''; closed = false;
      } else if (char === '\r' || char === '\n') {
        if (char === '\r' && csv[i + 1] === '\n') i++;
        row.push(field); rows.push(row);
        row = []; field = ''; closed = false;
      } else if (char === '"' && !field && !closed) {
        quoted = true;
      } else {
        if (closed || char === '"') throw new Error('Invalid quoting in CSV field');
        field += char;
      }
    }
    if (quoted) throw new Error('Unterminated quoted CSV field');
    if (row.length || field || closed) { row.push(field); rows.push(row); }
    return rows;
  }
}

class FhirPackage {
  #additionalPackages;
  #validatorJar;

  /** Ensure supplied package IDs are installed before searching them.
   * Dependency manifests are not traversed during installation checks.
   */
  constructor(ig, cache = path.join(homedir(), '.fhir', 'packages'), validatorJar) {
    const packages = Array.isArray(ig) ? ig : [ig];
    if (!packages.length) throw new Error('At least one FHIR package is required');
    this.ig = packages[0];
    this.#validatorJar = validatorJar;
    this.cache = cache;
    this.profiles = undefined;
    const isInstalled = id => fs.existsSync(path.join(cache, id, 'package', 'package.json'));
    const missing = [...new Set(packages)].filter(id => !isInstalled(id));
    if (missing.length) {
      new ValidatorSnapshotGenerator(validatorJar).installDependencies(missing);
      const stillMissing = missing.filter(id => !isInstalled(id));
      if (stillMissing.length) {
        throw new Error(`Packages not found in ${cache} after installation: ${stillMissing.join(', ')}. The validator must use the same package cache.`);
      }
    }
    this.#additionalPackages = packages.slice(1).map(id => new FhirPackage(id, cache, validatorJar));
  }

  #load() {
    const { cache, ig } = this;
    const packageDirectory = path.join(cache, ig, 'package');
    const profiles = new Map();
    // Scan the actual resources, so a missing or stale .index.json is harmless.
    for (const entry of fs.readdirSync(packageDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const resource = readJson(path.join(packageDirectory, entry.name));
      if (!resource.resourceType || !resource.url) continue;
      const matches = profiles.get(resource.url) || [];
      matches.push(resource);
      profiles.set(resource.url, matches);
    }
    return profiles;
  }

  #find(canonical) {
    const [url, version, ...extra] = canonical.split('|');
    if (!url || extra.length || (version !== undefined && !version)) {
      throw new Error(`Invalid artifact canonical: ${canonical}`);
    }
    const indexFile = path.join(this.cache, this.ig, 'package', '.index.json');
    let candidates;
    if (!this.profiles && fs.existsSync(indexFile)) {
      const index = readJson(indexFile);
      candidates = (index.files || []).filter(file => file.resourceType && file.url === url)
        .map(file => readJson(path.join(this.cache, this.ig, 'package', file.filename)));
    } else {
      this.profiles ??= this.#load();
      candidates = this.profiles.get(url) || [];
    }
    const matches = candidates.filter(profile =>
      version === undefined || profile.version === version);
    return matches;
  }

  /** Search supplied packages in order, then their cached dependencies breadth-first. */
  resolve(canonical) {
    const pending = [this, ...this.#additionalPackages];
    const visited = new Set();
    const missing = [];
    for (let i = 0; i < pending.length; i++) {
      const current = pending[i];
      if (visited.has(current.ig)) continue;
      visited.add(current.ig);
      const directory = path.join(current.cache, current.ig, 'package');
      if (current.profiles || fs.existsSync(directory)) {
        const matches = current.#find(canonical);
        if (matches.length > 1) throw new Error(`Ambiguous artifact ${canonical} in ${current.ig}; found ${matches.length}`);
        if (matches.length === 1) return matches[0];
      }
      const manifest = path.join(current.cache, current.ig, 'package', 'package.json');
      if (!fs.existsSync(manifest)) {
        missing.push(current.ig);
        continue;
      }
      const dependencies = readJson(manifest).dependencies || {};
      for (const [id, version] of Object.entries(dependencies)) {
        pending.push(new FhirPackage(`${id}#${version}`, this.cache, this.#validatorJar));
      }
    }
    const packages = [this, ...this.#additionalPackages].map(pkg => pkg.ig).join(', ');
    throw new Error(`Artifact ${canonical} not found in ${packages} or its cached dependencies` +
      (missing.length ? `; missing packages: ${missing.join(', ')}` : ''));
  }
}

class DiffBuilder {
  #definitions = new Map();

  constructor(sourceProfile, fhirPackage, comparisonReport) {
    this.sourceProfile = sourceProfile;
    this.package = fhirPackage;
    this.comparisonReport = comparisonReport;
  }

  rebase() {
    if (this.sourceProfile.resourceType !== 'StructureDefinition') {
      return { skipped: 'not a StructureDefinition' };
    }
    const extensions = (this.sourceProfile.extension || []).filter(extension => PROFILE_EXTENSIONS.has(extension.url));
    if (!extensions.length) {
      return { skipped: 'no imposeProfile or compliesWithProfile extension' };
    }
    if (extensions.some(extension => typeof extension.valueCanonical !== 'string' || !extension.valueCanonical)) {
      throw new Error('Profile extension requires a nonempty valueCanonical');
    }
    const canonicals = [...new Set(extensions.map(extension => extension.valueCanonical))];
    if (canonicals.length !== 1) throw new Error(`Multiple distinct referenced profiles: ${canonicals.join(', ')}`);
    const referenced = this.package.resolve(canonicals[0]);

    if (this.comparisonReport) {
      this.comparisonReport.profileName = this.sourceProfile.name;
      this.comparisonReport.profileCanonical = this.sourceProfile.url;
      this.comparisonReport.referencedProfileName = referenced.name;
      this.comparisonReport.referencedProfileCanonical = referenced.url;
    }

    const result = this.#createDifferential(referenced);
    result.output.baseDefinition = canonicals[0];
    return result;
  }

  #snapshotIndex(profile) {
    if (!Array.isArray(profile.snapshot?.element) || !profile.snapshot.element.length) {
      throw new Error(`${profile.url || profile.id}: missing snapshot.element`);
    }
    const index = new Map();
    for (const element of profile.snapshot.element) {
      if (!element.id || !element.path) {
        throw new Error(`${profile.url || profile.id}: snapshot element requires id and path`);
      }
      if (index.has(element.id)) throw new Error(`Duplicate element id: ${element.id}`);
      index.set(element.id, element);
    }
    return index;
  }

  #sliceBaseId(id) {
    const colon = id.lastIndexOf(':');
    if (colon === -1) return undefined;
    const end = id.indexOf('.', colon);
    const sliceEnd = end === -1 ? id.length : end;
    const slash = id.lastIndexOf('/', sliceEnd - 1);
    const cut = slash > colon ? slash : colon;
    return id.slice(0, cut) + id.slice(sliceEnd);
  }

  #sliceBaseline(id, sourceElements, referenceElements) {
    let baseId = this.#sliceBaseId(id);
    while (baseId) {
      if (referenceElements.has(baseId)) {
        return sourceElements.get(baseId) || referenceElements.get(baseId);
      }
      baseId = this.#sliceBaseId(baseId);
    }
    return undefined;
  }

  /**
   * Add slicing definitions needed by a new slice or an element within it.
   * Walks sliced ID segments and their reslice bases to find the input elements
   * that declare slicing. Each base is compared with the same reference ID,
   * falling back to an unsliced reference ancestor when necessary.
   *
   * Discriminators match when their ordered type/path pairs match. If the input
   * declares discriminators that differ from the reference or are absent there,
   * copy its complete slicing definition into the base element's differential
   * entry. Existing changes are preserved, and sliceName is retained for bases
   * that are themselves slices. Bases without discriminators are left alone.
   *
   * @param {object} element New slice element or one of its descendants.
   * @param {Map<string, object>} sourceElements Input snapshot elements by ID.
   * @param {Map<string, object>} referenceElements Reference snapshot elements by ID.
   * @param {Map<string, object>} changes Differential entries by ID; modified in place.
   * @returns {void}
   */
  #addSlicing(element, sourceElements, referenceElements, changes) {
    const parts = element.id.split('.');
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i].includes(':')) continue;
      let sliceId = parts.slice(0, i + 1).join('.');
      while (sliceId) {
        const baseId = this.#sliceBaseId(sliceId);
        if (!baseId) break;
        const base = sourceElements.get(baseId);
        const reference = referenceElements.get(baseId) ||
          this.#sliceBaseline(baseId, referenceElements, referenceElements);
        const discriminators = base?.slicing?.discriminator;
        const matches = discriminators?.length === reference?.slicing?.discriminator?.length &&
          discriminators?.every((item, index) => {
            const other = reference.slicing.discriminator[index];
            return item.type === other.type && item.path === other.path;
          });
        if (discriminators && !matches) {
          const change = changes.get(baseId) || { id: baseId, path: base.path };
          if (base.sliceName !== undefined) change.sliceName = base.sliceName;
          change.slicing = structuredClone(base.slicing);
          changes.set(baseId, change);
        }
        sliceId = baseId;
      }
    }
  }

  #valueSetsMatch(value, baselineValue) {
    const [url, version] = value?.split('|') || [];
    const [baselineUrl, baselineVersion] = baselineValue?.split('|') || [];
    return url === baselineUrl && (!version || !baselineVersion || version === baselineVersion);
  }

  #additionalBindings(binding, baseline) {
    const extensions = (binding?.extension || []).filter(item => item.url === ADDITIONAL_BINDING_URL);
    const reference = (baseline?.extension || []).filter(item => item.url === ADDITIONAL_BINDING_URL);
    const field = (extension, name) => extension.extension?.find(item => item.url === name);
    return extensions.filter(extension => !reference.some(other =>
      field(extension, 'purpose')?.valueCode === field(other, 'purpose')?.valueCode &&
      this.#valueSetsMatch(field(extension, 'valueSet')?.valueCanonical, field(other, 'valueSet')?.valueCanonical)
    )).map(extension => ({
      url: ADDITIONAL_BINDING_URL,
      extension: structuredClone((extension.extension || []).filter(item => ADDITIONAL_BINDING_FIELDS.has(item.url))),
    }));
  }

  #typeProperties(types) {
    return types?.map(type => {
      const result = { code: type.code };
      for (const key of ['profile', 'targetProfile']) {
        if (type[key]?.length) result[key] = [...type[key]];
      }
      return result;
    });
  }

  #typesMatch(types, baselineTypes) {
    const normalize = list => (this.#typeProperties(list) || []).map(type => {
      for (const key of ['profile', 'targetProfile']) type[key]?.sort();
      return JSON.stringify(type);
    }).sort();
    return isDeepStrictEqual(normalize(types), normalize(baselineTypes));
  }

  /**
   * Match snapshot extension and modifierExtension slices to elements in the
   * referenced profile.
   * This examines element definitions, not their metadata extension arrays.
   *
   * Matches require the same parent, sliceName, and a shared canonical URL,
   * regardless of snapshot order. URLs come from type.profile or a .url child's
   * fixedUri, fixedUrl, patternUri, or patternUrl; canonical versions are ignored.
   * Parents are processed first so nested extensions use the matched reference
   * parent. Children of an unmatched extension are also treated as unmatched.
   *
   * The returned map includes every source extension slice ID. Its value is the
   * matching reference element, or undefined when the extension is new. Callers
   * use these roots to resolve child elements and decide between comparing
   * differences and resolving a separate extension definition as the baseline.
   *
   * @param {Map<string, object>} sourceElements Input snapshot elements by ID.
   * @param {Map<string, object>} referenceElements Reference snapshot elements by ID.
   * @returns {Map<string, object|undefined>} Source slice IDs and their reference matches.
   * @throws {Error} If more than one reference slice matches a source slice.
   */
  #matchingElementsForExtensionElements(sourceElements, referenceElements) {
    const isExtension = element => element.sliceName !== undefined && /\.(modifierExtension|extension)$/.test(element.path);
    const canonical = (element, elements) => {
      const profiles = element.type?.filter(type => type.code === 'Extension').flatMap(type => type.profile || []) || [];
      const url = elements.get(`${element.id}.url`);
      return [...profiles, url?.fixedUri, url?.fixedUrl, url?.patternUri, url?.patternUrl]
        .filter(Boolean).map(value => value.split('|')[0]);
    };
    const roots = [...sourceElements.values()].filter(isExtension).sort((a, b) => a.id.length - b.id.length);
    const referenceRoots = [...referenceElements.values()].filter(isExtension);
    const contexts = new Map();
    for (const root of roots) {
      const ancestor = [...contexts.keys()].reverse().find(id => root.id.startsWith(`${id}.`));
      const parentReference = ancestor ? contexts.get(ancestor) : undefined;
      const baseId = this.#sliceBaseId(root.id);
      const referenceBaseId = ancestor && parentReference
        ? parentReference.id + baseId.slice(ancestor.length) : baseId;
      const urls = canonical(root, sourceElements);
      const matches = ancestor && !parentReference ? [] : referenceRoots.filter(candidate =>
        this.#sliceBaseId(candidate.id) === referenceBaseId && candidate.sliceName === root.sliceName &&
        canonical(candidate, referenceElements).some(url => urls.includes(url)));
      if (matches.length > 1) throw new Error(`Ambiguous extension match for ${root.id}`);
      contexts.set(root.id, matches[0]);
    }
    return contexts;
  }

  /** Lazily resolve a context's definition, sharing enclosing snapshots for local components. */
  #extensionDefinition(context) {
    if (context.definition) return context.definition;
    const profile = context.element.type?.find(type => type.code === 'Extension')?.profile?.[0];
    if (!profile && context.parent) {
      const parent = this.#extensionDefinition(context.parent);
      context.definition = { elements: parent.elements,
        rootId: parent.rootId + context.root.slice(context.parent.root.length) };
    } else {
      const canonical = profile || 'http://hl7.org/fhir/StructureDefinition/Extension';
      if (!this.#definitions.has(canonical)) {
        this.#definitions.set(canonical, this.#snapshotIndex(this.package.resolve(canonical)));
      }
      const elements = this.#definitions.get(canonical);
      context.definition = { elements, rootId: elements.keys().next().value };
    }
    return context.definition;
  }

  /** Prefer the reference snapshot; consult the cached definition only for missing elements. */
  #extensionComparison(context, id, referenceElements) {
    const reference = context.referenceRoot &&
      referenceElements.get(context.referenceRoot.id + id.slice(context.root.length));
    if (reference) return { baseline: reference, reference };
    const { elements, rootId } = this.#extensionDefinition(context);
    const baseId = rootId + id.slice(context.root.length);
    return { baseline: elements.get(baseId) || this.#sliceBaseline(baseId, elements, elements) };
  }

  #elementDifferential(element, referenceElement, { skipType = false, declareSlice = false, reportDifferences = true } = {}) {
    const { id } = element;
    const diffElement = { id, path: element.path };
    for (const key of ['min', 'max']) {
      if (element[key] === undefined || referenceElement[key] === undefined) {
        throw new Error(`${id}: ${key} is missing from an input or referenced snapshot`);
      }
      if (element[key] !== referenceElement[key]) diffElement[key] = element[key];
    }
    if (reportDifferences && ('min' in diffElement || 'max' in diffElement)) {
      this.comparisonReport?.addDifference(id, 'cardinality',
        `${element.min}..${element.max}`, `${referenceElement.min}..${referenceElement.max}`, referenceElement.id || referenceElement.path);
    }

    const binding = {};
    for (const key of ['valueSet', 'strength']) {
      const value = element.binding?.[key];
      const referenceValue = referenceElement.binding?.[key];
      let matches = value === referenceValue;
      if (key === 'valueSet') {
        matches = this.#valueSetsMatch(value, referenceValue);
      }
      if (value !== undefined && !matches) {
        binding[key] = value;
        if (reportDifferences) {
          this.comparisonReport?.addDifference(id, key === 'valueSet' ? 'valueSet' : 'bindingStrength',
            value, referenceValue ?? '', referenceElement.id || referenceElement.path);
        }
      }
    }

    const additionalBindings = this.#additionalBindings(element.binding, referenceElement.binding);
    if (additionalBindings.length) binding.extension = additionalBindings;
    if (Object.keys(binding).length) {
      binding.strength = element.binding?.strength ?? referenceElement.binding?.strength;
      if (binding.strength === undefined) throw new Error(`${id}: binding.strength is required`);
      diffElement.binding = binding;
    }
    if (element.comment !== undefined && element.comment !== referenceElement.comment) {
      diffElement.comment = element.comment;
    }

    const sliceConstraints = Object.keys(element).filter(key =>
      (id.includes(':') && /^(fixed|pattern)[A-Z]/.test(key)) || /^value(?:[A-Z]|\[x\])/.test(key));
    for (const key of sliceConstraints) {
      if (!isDeepStrictEqual(element[key], referenceElement[key])) {
        diffElement[key] = structuredClone(element[key]);
      }
    }
    if (id.includes(':') && element.type !== undefined &&
        !skipType && !this.#typesMatch(element.type, referenceElement.type)) {
      diffElement.type = this.#typeProperties(element.type);
    }
    if ('min' in diffElement || 'max' in diffElement || 'binding' in diffElement || 'comment' in diffElement ||
        'slicing' in diffElement || 'type' in diffElement || sliceConstraints.some(key => key in diffElement) ||
        declareSlice) {
      if (element.sliceName !== undefined) diffElement.sliceName = element.sliceName;
      return diffElement;
    }
    return undefined;
  }

  /** Compare a complete extension before the main snapshot walk. */
  #extensionDifferential(extensionRoot, sourceElements, referenceElements, unmatched, slicingChanges) {
    const contains = id => id === extensionRoot || id.startsWith(`${extensionRoot}.`);
    const extensionElements = new Map([...sourceElements].filter(([id]) => contains(id)));
    const matches = this.#matchingElementsForExtensionElements(extensionElements, referenceElements);
    const contexts = [];
    for (const [root, referenceRoot] of matches) {
      const parent = contexts.findLast(context => root.startsWith(`${context.root}.`));
      contexts.push({ root, referenceRoot, parent, element: extensionElements.get(root) });
    }
    const newExtensions = [];
    for (const context of contexts) {
      if (context.referenceRoot || newExtensions.some(root => context.root.startsWith(`${root}.`))) continue;
      // Local components belong to the enclosing definition even when the reference does not expand them.
      if (context.parent && !context.element.type?.some(type => type.code === 'Extension' && type.profile?.length)) continue;
      newExtensions.push(context.root);
      const reportPath = context.root;
      this.comparisonReport?.addDifference(reportPath,
        'new extension', '', context.element.sliceName, '');
    }
    const changes = new Map();
    for (const [id, element] of extensionElements) {
      const owner = contexts.findLast(item => id === item.root || id.startsWith(`${item.root}.`));
      const { baseline, reference } = this.#extensionComparison(owner, id, referenceElements);
      if (!baseline) {
        unmatched.push(id);
        continue;
      }
      const change = this.#elementDifferential(element, baseline, {
        skipType: id === owner.root && !reference,
        reportDifferences: !newExtensions.some(root => id === root || id.startsWith(`${root}.`)),
      });
      if (change) changes.set(id, change);
    }
    // Populate roots only after real changes have been found, working from children to parents.
    for (const owner of [...contexts].reverse()) {
      const root = owner.root;
      if (!contains(root) || ![...changes.keys()].some(id => id === root || id.startsWith(`${root}.`))) continue;
      const element = owner.element;
      const change = changes.get(root) || { id: root, path: element.path };
      change.sliceName = element.sliceName;
      change.type = this.#typeProperties(element.type) || [{ code: 'Extension' }];
      const url = sourceElements.get(`${root}.url`);
      const canonical = url?.fixedUri || url?.fixedUrl || url?.patternUri || url?.patternUrl;
      const type = change.type.find(item => item.code === 'Extension');
      if (type && !type.profile?.length && canonical && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(canonical)) {
        type.profile = [canonical];
      }
      changes.set(root, change);
      if (!owner.referenceRoot) this.#addSlicing(element, sourceElements, referenceElements, changes);
    }
    for (const [id, change] of changes) {
      if (!contains(id)) slicingChanges.set(id, { ...slicingChanges.get(id), ...change });
    }
    return [...sourceElements.keys()].filter(id => contains(id) && changes.has(id)).map(id => changes.get(id));
  }

  /**
   * Build a differential for this.input against the referenced profile snapshot.
   * Copies metadata preceding snapshot, removes imposeProfile/compliesWithProfile
   * extensions, and replaces the original snapshot and differential.
   *
   * Ordinary elements match by ID. New slices and their children fall back to
   * their unsliced input element when a corresponding reference base exists.
   * Extension slices instead match by canonical URL, slice name, and parent;
   * missing extension elements use the extension definition snapshot resolved
   * from the selected package or its cached dependencies. Local components of
   * complex extensions use slices within the enclosing extension definition.
   * Only standalone inline extensions fall back to the core Extension definition.
   * Each extension is retained as a group only if a supported property differs.
   * Nonempty groups include their root path, sliceName, and type; unchanged root
   * declarations alone do not cause a group to be emitted.
   *
   * Compares min, max, comment, binding valueSet/strength, additional bindings,
   * and value-prefixed properties. Within slices, also compares fixed- and
   * pattern-prefixed properties and type
   * code/profile/targetProfile. Includes differing slicing definitions needed
   * for new slices and retains new slice declarations even without other changes.
   * Metadata extensions on elements, such as obligations, are excluded.
   *
   * Results follow input snapshot order. Elements without a reference match or
   * supported slice base are reported as unmatched rather than emitted.
   *
   * @param {object} referenced StructureDefinition containing the reference snapshot.
   * @returns {{output: object, unmatched: string[], referencedProfileName: string|undefined}}
   *   The resulting StructureDefinition, skipped element IDs, and reference name.
   * @throws {Error} For invalid snapshots, ambiguous extension matches, or missing cardinalities.
   */
  #createDifferential(referenced) {
    const input = this.sourceProfile;
    const sourceElements = this.#snapshotIndex(input);
    const referenceElements = this.#snapshotIndex(referenced);

    const unmatched = [];
    const changes = new Map();
    
    // Build differentials for extensions
    const extensionDifferentials = new Map();
    const extensionRoots = [];
    const extensionElements = [...sourceElements.values()]
      .filter(element => element.sliceName !== undefined && /\.(modifierExtension|extension)$/.test(element.path))
      .sort((a, b) => a.id.length - b.id.length);
    for (const element of extensionElements) {
      if (extensionRoots.some(root => element.id.startsWith(`${root}.`))) continue;
      extensionRoots.push(element.id);
    }
    for (const root of extensionRoots) {
      extensionDifferentials.set(root, this.#extensionDifferential(
        root, sourceElements, referenceElements, unmatched, changes));
    }

    // Create new profile based on source metadata, skipping the compliesWith or imposeProfile
    // extensions, and with an empty differential to start with.
    const output = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === 'snapshot') break;
      if (key !== 'differential') output[key] = value;
    }
    if (output.extension) {
      output.extension = output.extension.filter(extension => !PROFILE_EXTENSIONS.has(extension.url));
      if (!output.extension.length) delete output.extension;
    }
    output.differential = { element: [] };

    // Slicing declarations must be known before their base element is emitted.
    for (const [id, element] of sourceElements) {
      if (!referenceElements.has(id) && id.includes(':') &&
          !extensionRoots.some(root => id === root || id.startsWith(`${root}.`))) {
        this.#addSlicing(element, sourceElements, referenceElements, changes);
      }
    }
    // Insert each prebuilt extension once; its remaining snapshot elements are skipped.
    for (const [id, element] of sourceElements) {
      const extension = extensionRoots.find(root => id === root || id.startsWith(`${root}.`));
      if (extension) {
        if (id === extension) output.differential.element.push(...extensionDifferentials.get(id));
        continue;
      }
      const baseline = referenceElements.get(id) || this.#sliceBaseline(id, sourceElements, referenceElements);
      if (!baseline) {
        unmatched.push(id);
        continue;
      }
      const isNew = !referenceElements.has(id);
      const change = this.#elementDifferential(element, baseline, {
        declareSlice: isNew && element.sliceName !== undefined,
      });
      if (change) changes.set(id, { ...changes.get(id), ...change });
      if (changes.has(id)) output.differential.element.push(changes.get(id));
    }
    return { output, unmatched, referencedProfileName: referenced.name || referenced.id || referenced.url };
  }
}

/** Expand profile patterns into sorted absolute file paths. */
function expandProfileInput(input) {
  const absolute = path.resolve(input);
  if (fs.existsSync(absolute)) {
    if (!fs.statSync(absolute).isFile()) throw new Error(`Expected an input profile file: ${input}`);
    return [absolute];
  }
  // Node glob patterns use forward slashes, including on Windows.
  const pattern = path.sep === '\\' ? absolute.replaceAll('\\', '/') : absolute;
  const matches = fs.globSync(pattern)
    .filter(filename => fs.statSync(filename).isFile())
    .map(filename => path.resolve(filename));
  if (!matches.length) throw new Error(`No input profile files match: ${input}`);
  return [...new Set(matches)].sort();
}

function run(inputs, options) {
  inputs = [...new Set(inputs)];
  const rebasedProfiles = options.rebasedProfiles ? path.resolve(options.rebasedProfiles) : undefined;
  const csvReports = options.csvReports ? path.resolve(options.csvReports) : undefined;
  const config = new IgConfig();
  const packages = config.formattedDependencies;
  const fhirPackage = new FhirPackage(packages, options.packageCache, options.validatorJar);
  let written = 0;
  const destinations = new Set();
  let profiles;
  if (options.snapshotCache) {
    const snapshotCache = new ProfileSnapshotCache(options.snapshotCache, {
      validatorJar: options.validatorJar, packages: [...packages, ...options.ig],
    });
    profiles = snapshotCache.load(inputs);
    console.log(`Snapshot cache: ${snapshotCache.pendingRefresh.length} profile(s) require refresh.`);
  } else {
    profiles = new Map(inputs.map(filename => {
      try {
        const profile = readJson(filename);
        if (!hasSnapshot(profile)) throw new Error('Missing snapshot');
        return [filename, { profile }];
      } catch (error) {
        return [filename, { error: new Error(`Input must be a JSON StructureDefinition with a snapshot when --profile-cache is absent: ${error.message}`) }];
      }
    }));
  }
  for (const [filename, cached] of profiles) {
    try {
      if (cached.error) throw cached.error;
      const input = cached.profile;
      const report = csvReports ? new ProfileComparisonReport(config.parameters) : null;
      const diffBuilder = new DiffBuilder(input, fhirPackage, report);
      const result = diffBuilder.rebase();

      if (result.skipped) {
        console.log(`- Skipped ${path.basename(filename)}: ${result.skipped}`);
        continue;
      }
      const { output, unmatched, referencedProfileName } = result;
      if (rebasedProfiles) {
        const target = path.join(rebasedProfiles, path.basename(filename));
        if (target === filename) throw new Error('Output would overwrite the input profile');
        if (destinations.has(target)) throw new Error(`Duplicate output filename: ${target}`);
        destinations.add(target);
        fs.mkdirSync(rebasedProfiles, { recursive: true });
        fs.writeFileSync(target, JSON.stringify(output, null, 2) + '\n');
        written++;
      }
      if (csvReports) {
        const name = `map-${report.profileName}-${report.referencedProfileName}.csv`;
        if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) throw new Error(`Invalid report filename: ${name}`);
        const target = path.join(csvReports, name);
        if (destinations.has(target)) throw new Error(`Duplicate output filename: ${target}`);
        destinations.add(target);
        const existing = fs.existsSync(target);
        if (existing) report.load(target);
        report.filePath = target;
        if (existing) new DiffBuilder(input, fhirPackage, report).rebase();
        report.save();
      }

      const skipped = unmatched.length
        ? `; skipped ${unmatched.length} elements not present in ${referencedProfileName}:\n${unmatched.map(id => `  - ${id}`).join('\n')}`
        : '';
      console.log(`- Rebased ${path.basename(filename)} (${output.differential.element.length} changed elements)${skipped}`);
    } catch (error) {
      console.error(`- Skipped ${path.basename(filename)}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`Wrote ${written} profile(s).`);
}

if (require.main === module) {
  commander.program
    .name('profile-differences')
    .description('Find differences for profiles and the profiles they claim an imposeProfile or compliesWithProfile relationship to.')
    .argument('<profiles...>', 'Input profile files or wildcard patterns (*, ?, **). JSON snapshots are required unless --profile-cache is given.', (input, files = []) => {
      try {
        return [...new Set([...files, ...expandProfileInput(input)])];
      } catch (error) {
        throw new commander.InvalidArgumentError(`Cannot access input profile file ${input}: ${error.message}`);
      }
    })
    .option('--rebased-profiles <directory>', 'When given, create rebased profiles (af if their base definition was the related profile) in the specified directory.')
    .option('--csv-reports <directory>', 'Create CSV reports of the differences in the given directory. These files can be opened as a spreadsheet to add/edit notes about the identified differences. For this reason, they should be added to git. They can be used in the IG by using the csv-to-mapping-xml tool.\nNote: when CSV files are present in the folder, they will be checked to see if they still in sync with the profiles. If not the script will fail.')
    .option('--validator-jar <path>', 'Validator JAR (default: ../validator_cli.jar relative to the working directory)')
    .option('--snapshot-cache <directory>', 'Enable input profile snapshot caching in this directory')
    .option('--package-cache <directory>', 'FHIR package cache', path.join(homedir(), '.fhir', 'packages'))
    .option('--ig <directory>', 'Additional dependency folder for snapshot generation (repeatable). By default, the folders where the input files reside are included, and dependencies are read from sushi-config.yaml.', (value, previous) => {
      const directory = path.resolve(value);
      try {
        if (!fs.statSync(directory).isDirectory()) throw new Error('Expected a directory');
      } catch (error) {
        throw new commander.InvalidArgumentError(`Cannot use IG folder ${value}: ${error.message}`);
      }
      return [...previous, directory];
    }, [])
    .hook('preAction', command => {
      const options = command.opts();
      if (!options.rebasedProfiles && !options.csvReports) {
        command.error('At least one of --rebased-profiles or --csv-reports is required.');
      }
    })
    .action(run);
  commander.program.parse();
}

module.exports = { DiffBuilder, FhirPackage, ProfileComparisonReport, ComparisonReportI18n, expandProfileInput };
