#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const commander = require("commander");
const { IgConfig } = require("./ig-config");
const { getLogicalModelReferences } = require("./excel-to-artifacts");

const translationExtensionUrl = "http://hl7.org/fhir/StructureDefinition/translation";
const additionalBindingExtensionUrl = "http://hl7.org/fhir/tools/StructureDefinition/additional-binding";

class ArtDecorDownloader {
  static normalizeCanonical(canonical) {
    return typeof canonical === "string" ? canonical.split("|")[0].trim() : "";
  }

  static resourceFolders = Object.freeze({
    ActorDefinition: "resources",
    ValueSet: "vocabulary",
    StructureDefinition: "logicalmodels"
  });

  #completedRequests = new Set();
  #pendingRequests = new Set();
  #stateLoads = new Map();

  constructor(adProject, outputFolder, cacheFolder, serverSourceUrl = "https://decor.nictiz.nl") {
    if (!adProject) throw new Error("No ART-DECOR project defined for downloading FHIR artifacts");
    if (!outputFolder) throw new Error("No output folder defined for downloading FHIR artifacts");
    this.adProject = adProject;
    this.outputFolder = outputFolder;
    this.serverSourceUrl = serverSourceUrl;
    this.cacheFolder = cacheFolder;
    this.cacheByCanonical = new Map();
    this.cacheByIdentifier = new Map();
    this.adEffectiveDates = new Map();
    this.datasetEffectiveDates = new Map();
    this.transactionDatasets = new Map();
    if (cacheFolder) {
      this.#loadCache();
    }
  }
  
  async getActorDefinitions() {
    await this.#search("ActorDefinition", { publisher: this.adProject });
  }

  async getValueSet(canonical) {
    const url = new URL(ArtDecorDownloader.normalizeCanonical(canonical));
    
    await this.#ensureADState("valueset");
    const resources = this.#useCachedResource(this.cacheByCanonical.get(url.toString()), "ValueSet");
    if (resources !== null) return resources;
    
    return this.#search("ValueSet", { url: url.toString() }, this.cacheByCanonical.get(url.toString()));
  }

  async getLogicalModel(adId) {
    const parts = adId.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      console.warn(`Skipping logical model: invalid ART-DECOR ID "${adId}"`);
      return [];
    }
    await this.#ensureADState("scenario");
    await this.#ensureADState("dataset");
    const cached = this.cacheByIdentifier.get(adId);
    const resources = this.#useCachedResource(cached, "StructureDefinition");
    if (resources !== null) return resources;
    
    const date = parts[1].replace(/[-:T]/g, "");
    const id = `${parts[0]}--${date}`;
    const url = new URL(`${this.serverSourceUrl}/fhir/4.0/${this.adProject}/StructureDefinition/${encodeURIComponent(id)}`);
    url.searchParams.set("language", "en-US");
    url.searchParams.set("_format", "json");
    return this.#request("StructureDefinition", url, false, cached);
  }

  #loadCache() {
    const folder = path.resolve(this.cacheFolder);
    const indexFile = path.join(folder, "cache.json");
    if (!fs.existsSync(indexFile)) return;
    try {
      const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      for (const [canonical, entry] of Object.entries(index)) {
        const cacheEntry = {
          ...entry,
          filePath: path.resolve(folder, entry.filePath)
        };
        this.cacheByCanonical.set(canonical, cacheEntry);
        this.cacheByIdentifier.set(cacheEntry.identifier, cacheEntry);
      }
    } catch (error) {
      this.cacheByCanonical.clear();
      this.cacheByIdentifier.clear();
      console.warn(`Couldn't read cache index ${indexFile}, "${error.message}"`);
    }
  }

  async #ensureADState(operation) {
    if (!this.cacheFolder) return;
    if (!this.#stateLoads.has(operation)) {
      const loading = (async () => {
        const url = new URL(`${this.serverSourceUrl}/exist/apps/api/${operation}`);
        url.searchParams.set("prefix", this.adProject);
        const body = await this.#fetchJson(url.toString(), "application/json");

        const indexEntries = value => {
          if (!value || typeof value !== "object") return;
          const { id, effectiveDate, lastModifiedDate } = value;
          const dates = operation === "dataset" ? this.datasetEffectiveDates : this.adEffectiveDates;
          if (id && effectiveDate && lastModifiedDate) {
            const key = `${id}/${effectiveDate}`;
            const previous = dates.get(key);
            if (!previous || lastModifiedDate > previous) {
              dates.set(key, lastModifiedDate);
            }
          }
          if (operation === "scenario" && id && effectiveDate && value.representingTemplate) {
            const templates = [value.representingTemplate].flat();
            this.transactionDatasets.set(`${id}/${effectiveDate}`, templates.map(template => {
              const { sourceDataset, sourceDatasetEffectiveDate } = template;
              return sourceDataset && sourceDatasetEffectiveDate
                ? `${sourceDataset}/${sourceDatasetEffectiveDate}` : null;
            }));
          }
          for (const nested of Object.values(value)) indexEntries(nested);
        };
        indexEntries(body);
      })().catch(error => {
        if (this.#allowsCacheFallback(error)) {
          console.warn(`Couldn't load ART-DECOR ${operation} metadata, "${error.message}"; attempting artifact download without freshness verification`);
          return;
        }
        this.#stateLoads.delete(operation);
        throw error;
      });
      this.#stateLoads.set(operation, loading);
    }
    await this.#stateLoads.get(operation);
  }
  
  #useCachedResource(cached, resourceType, fallback = false) {
    const historyDate = cached && this.adEffectiveDates.get(cached.identifier);
    const datasets = cached && resourceType === "StructureDefinition"
      ? this.#getDatasetState(cached.identifier) : undefined;
    const datasetsMatch = resourceType !== "StructureDefinition" ||
      (datasets && JSON.stringify(cached.sourceDatasets) === JSON.stringify(datasets));
    if (cached && (fallback || (historyDate && cached.date === historyDate && datasetsMatch))) {
      const requestKey = `cache:${cached.filePath}`;
      if (this.#completedRequests.has(requestKey)) return [];
      try {
        const resource = JSON.parse(fs.readFileSync(cached.filePath, "utf8"));
        if (resource.resourceType !== resourceType) {
          throw new Error(`Expected ${resourceType} in cache`);
        }
        const outputFile = this.#prepareOutputFile(resource);
        if (path.resolve(cached.filePath) !== path.resolve(outputFile)) {
          fs.copyFileSync(cached.filePath, outputFile);
        }
        this.#completedRequests.add(requestKey);
        if (fallback) console.warn(`Using cached ${resourceType}; it may be outdated`);
        console.log(`Copied cached ${resourceType} to ${outputFile}`);
        return [resource];
      } catch (error) {
        console.warn(`Couldn't use cached ${resourceType}, "${error.message}"`);
      }
    }
    return null;
  }

  #getDatasetState(identifier) {
    const identifiers = this.transactionDatasets.get(identifier);
    // Missing metadata cannot establish that the cached model is current.
    if (!identifiers?.length || identifiers.some(id => !id || !this.datasetEffectiveDates.has(id))) return null;
    return [...new Set(identifiers)].sort().map(id => ({
      identifier: id,
      date: this.datasetEffectiveDates.get(id)
    }));
  }

  /**
   * Searches the configured ART-DECOR project's FHIR endpoint and writes matching
   * resources from a single Bundle response as JSON. Included resources and
   * OperationOutcome entries are ignored; pagination links are not followed.
   *
   * Destinations come from resourceFolders, relative to this.outputFolder.
   * Resource languages are normalized before writing. Filenames default to
   * <resourceType>-<name or id>.json, with suffixes for duplicate names.
   *
   * Identical searches (regardless of parameter order) are skipped
   * while pending and after success. Errors during fetching, response processing,
   * or writing are logged. A refused connection, 30-second timeout, or HTTP
   * status >=502 can fall back
   * to the supplied cached artifact; other failures return an empty array.
   * Failed searches can be retried.
   *
   * @param {string} resourceType FHIR resource type present in resourceFolders.
   * @param {Object.<string, string>} [parameters={}] FHIR search parameters;
   *   _format is always set to json.
   * @param {Object} [cached] Cache index entry for the requested artifact, including
   *   its filePath; used as a fallback even if its freshness cannot be verified.
   * @returns {Promise<Array<Object>>} Written resources, or an empty array for
   *   no matches, a skipped search, or a handled error.
   */
  async #search(resourceType, parameters = {}, cached) {
    const searchUrl = new URL(`${this.serverSourceUrl}/fhir/4.0/${this.adProject}/${resourceType}`);
    searchUrl.search = new URLSearchParams(parameters).toString();
    searchUrl.searchParams.set("_format", "json");
    searchUrl.searchParams.sort();
    return this.#request(resourceType, searchUrl, true, cached);
  }

  /**
   * Downloads a FHIR resource either by direct GET or using a search operation,
   * normalizes resource languages, and writes matching resources to their output
   * folders. Successful downloads update the cache when configured. Search 
   * includes and outcomes are ignored; pagination links are not followed.
   *
   * Requests for the same URL are skipped while pending and after success.
   * Errors are logged. Only a refused connection, 30-second timeout, or HTTP
   * status >=502 permits
   * copying the supplied cached artifact without verifying its freshness.
   * Failed downloads remain eligible for retry.
   *
   * @param {string} resourceType Expected FHIR resource type in resourceFolders.
   * @param {URL} url Artifact or search endpoint, including query parameters.
   * @param {boolean} isSearch Whether to expect a Bundle rather than a resource.
   * @param {Object} [cached] Cache index entry for the requested artifact,
   *   including its filePath; used only for eligible download failures.
   * @returns {Promise<Array<Object>>} Downloaded or cached resources written to
   *   output, or an empty array for no matches, a skipped request, or a failure
   *   without a usable cache fallback.
   */
  async #request(resourceType, url, isSearch, cached) {
    const requestKey = url.toString();
    if (this.#completedRequests.has(requestKey) || this.#pendingRequests.has(requestKey)) return [];
    this.#pendingRequests.add(requestKey);

    try {
      const body = await this.#fetchJson(requestKey, "application/fhir+json, application/json; fhirVersion=4.0");
      const expectedType = isSearch ? "Bundle" : resourceType;
      if (body.resourceType !== expectedType) {
        throw new Error(`Expected ${expectedType}, got ${body.resourceType ?? "unknown resource"}`);
      }
      
      const usedFileNames = new Set();
      const resources = [];
      for (const entry of isSearch ? body.entry ?? [] : [{ resource: body }]) {
        const resource = entry.resource;
        if (entry.search?.mode === "outcome" || entry.search?.mode === "include" || resource?.resourceType !== resourceType) continue;
        const outputFile = this.#prepareOutputFile(resource, usedFileNames);
        
        this.#normalizeResourceLanguages(resource);
        
        fs.writeFileSync(outputFile, JSON.stringify(resource, null, 2), "utf8");
        if (this.cacheFolder) this.#cacheResource(resource, outputFile);
        
        resources.push(resource);
        console.log(`Saved ${resourceType} to ${outputFile}`);
      }
      this.#completedRequests.add(requestKey);
      return resources;
    } catch (error) {
      console.warn(`Couldn't download ${resourceType} from ART-DECOR with url ${url.toString()}, "${error.message}"`);
      if (this.#allowsCacheFallback(error)) {
        const resources = this.#useCachedResource(cached, resourceType, true);
        if (resources !== null) return resources;
      }
      return [];
    } finally {
      this.#pendingRequests.delete(requestKey);
    }
  }

  #allowsCacheFallback(error) {
    return error.name === "TimeoutError" || error.status >= 502 ||
      error.code === "ECONNREFUSED" ||
      (error.cause && this.#allowsCacheFallback(error.cause)) ||
      (error instanceof AggregateError && error.errors.some(cause => this.#allowsCacheFallback(cause)));
  }

  async #fetchJson(url, accept) {
    const response = await fetch(url, {
      headers: { Accept: accept }, signal: AbortSignal.timeout(90_000)
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status} ${response.statusText}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  #cacheResource(resource, outputFile) {
    const officialIdentifier = resource.identifier?.find(identifier =>
      identifier.use === "official" && identifier.system === "urn:ietf:rfc:3986")?.value;
    const effectiveDate = resource.extension?.find(extension =>
      extension.url === "http://hl7.org/fhir/StructureDefinition/resource-effectivePeriod")?.valuePeriod?.start;
    const version = effectiveDate?.replace(/Z$/, "") || resource.version;
    const identifier = officialIdentifier && version
      ? `${officialIdentifier.replace(/^urn:oid:/, "")}/${version}` : null;
    const date = identifier && this.adEffectiveDates.get(identifier);
    if (!resource.url || !identifier || !date) {
      console.warn(`Skipping cache for ${resource.resourceType}: missing canonical, identifier, version, or history date`);
      return;
    }
    const folder = path.resolve(this.cacheFolder);
    const fileName = path.basename(outputFile);
    const filePath = path.join(folder, ArtDecorDownloader.resourceFolders[resource.resourceType], fileName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (path.resolve(outputFile) !== filePath) fs.copyFileSync(outputFile, filePath);

    const cacheEntry = { filePath, resourceType: resource.resourceType, identifier, effectiveDate, date };
    if (resource.resourceType === "StructureDefinition") {
      cacheEntry.sourceDatasets = this.#getDatasetState(identifier);
    }
    const previous = this.cacheByCanonical.get(resource.url);
    if (previous) this.cacheByIdentifier.delete(previous.identifier);
    this.cacheByCanonical.set(resource.url, cacheEntry);
    this.cacheByIdentifier.set(identifier, cacheEntry);

    const index = Object.fromEntries(Array.from(this.cacheByCanonical, ([canonical, entry]) =>
      [canonical, { ...entry, filePath: path.relative(folder, entry.filePath) }]));
    fs.writeFileSync(path.join(folder, "cache.json"), JSON.stringify(index, null, 2), "utf8");
  }

  #prepareOutputFile(resource, usedFileNames = new Set()) {
    const outputFolder = path.join(this.outputFolder, ArtDecorDownloader.resourceFolders[resource.resourceType]);
    const outputFile = path.join(outputFolder, this.#constructFileName(resource, usedFileNames));
    fs.mkdirSync(outputFolder, { recursive: true });
    return outputFile;
  }

  #constructFileName(resource, usedFileNames) {
    const name = resource.name || resource.id;
    if (!name) throw new Error(`${resource.resourceType} has no name or ID`);
    const baseName = `${resource.resourceType}-${this.#safeFileName(name)}`;
    let fileName = `${baseName}.json`;
    if (usedFileNames.has(fileName)) {
      const suffix = this.#safeFileName(resource.id || "duplicate");
      fileName = `${baseName}-${suffix}.json`;
      let index = 2;
      while (usedFileNames.has(fileName)) fileName = `${baseName}-${suffix}-${index++}.json`;
    }
    usedFileNames.add(fileName);
    return fileName;
  }

  #safeFileName(fileName) {
    return fileName.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
  }

  #normalizeLanguageCode(languageCode) {
    return typeof languageCode === "string" ? languageCode.slice(0, 2) : languageCode;
  }

  #normalizeResourceLanguages(resource) {
    if (!resource || typeof resource !== "object") return resource;

    if (typeof resource.language === "string") {
      resource.language = this.#normalizeLanguageCode(resource.language);
    }

    this.#normalizeTranslationExtensionLanguages(resource);
    return resource;
  }

  #normalizeTranslationExtensionLanguages(value) {
    if (Array.isArray(value)) {
      value.forEach(item => this.#normalizeTranslationExtensionLanguages(item));
      return;
    }

    if (!value || typeof value !== "object") return;

    if (value.url === translationExtensionUrl) {
      for (const extension of value.extension ?? []) {
        if (extension?.url === "lang" && typeof extension.valueCode === "string") {
          extension.valueCode = this.#normalizeLanguageCode(extension.valueCode);
        }
      }
    }

    for (const nestedValue of Object.values(value)) {
      this.#normalizeTranslationExtensionLanguages(nestedValue);
    }
  }
}

class ValueSetDownloader {
  static skippedCanonicalPrefixes = [
    "http://hl7.org",
    "http://terminology.hl7.org",
    "http://decor.nictiz.nl",
    "http://terminology.ehdsi.eu",
    "https://specifications.openehr.org"
  ];

  constructor(artDecorDownloader) {
    this.artDecorDownloader = artDecorDownloader;
  }

  async downloadAll(canonicals) {
    for (const canonical of canonicals) {
      await this.download(canonical);
    }
  }

  async download(canonical) {
    const normalizedCanonical = ArtDecorDownloader.normalizeCanonical(canonical);
    if (
      !normalizedCanonical ||
      ValueSetDownloader.skippedCanonicalPrefixes.some(prefix => normalizedCanonical.startsWith(prefix))
    ) return;

    try {
      const valueSets = await this.artDecorDownloader.getValueSet(normalizedCanonical);
      for (const valueSet of valueSets) {
        await this.downloadAll(this.#getIncludedValueSetCanonicals(valueSet));
      }
    } catch (error) {
      console.warn(`Couldn't download ValueSet ${canonical}, "${error.message}"`);
    }
  }

  #getIncludedValueSetCanonicals(valueSet) {
    const canonicals = new Set();

    for (const include of valueSet.compose?.include ?? []) {
      for (const value of [include.valueSet].flat(Infinity)) {
        const canonical = ArtDecorDownloader.normalizeCanonical(value);
        if (canonical) canonicals.add(canonical);
      }
    }

    return Array.from(canonicals);
  }

}

class ProfileValueSetCollector {
  constructor(profileFolder) {
    this.profileFolder = profileFolder;
  }

  getBindingValueSetCanonicals() {
    if (!fs.existsSync(this.profileFolder)) return [];

    const canonicals = new Set();
    for (const profileFile of this.#getXmlFiles(this.profileFolder)) {
      try {
        this.#addBindingValueSetCanonicals(
          canonicals,
          fs.readFileSync(profileFile, "utf8")
        );
      } catch (error) {
        console.warn(`Couldn't read bindings from profile ${profileFile}, "${error.message}"`);
      }
    }

    return Array.from(canonicals);
  }

  #getXmlFiles(folder) {
    const files = [];

    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const entryPath = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        files.push(...this.#getXmlFiles(entryPath));
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() == ".xml") {
        files.push(entryPath);
      }
    }

    return files;
  }

  #addBindingValueSetCanonicals(canonicals, xml) {
    const xmlWithoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
    const bindingPattern = /<(?:[\w.-]+:)?binding\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?binding\s*>/gi;

    for (const bindingMatch of xmlWithoutComments.matchAll(bindingPattern)) {
      const bindingXml = bindingMatch[1];

      // Covers regular bindings and valueCanonical/valueUri primitives in
      // additional-binding extensions.
      const valuePattern = /<(?:[\w.-]+:)?(?:valueSet|valueSetCanonical|valueSetUri|valueCanonical|valueUri)\b[^>]*\bvalue\s*=\s*(["'])(.*?)\1/gi;
      for (const valueMatch of bindingXml.matchAll(valuePattern)) {
        this.#addCanonical(canonicals, valueMatch[2]);
      }

      // Older FHIR profiles may express a binding as valueSetReference.
      const referenceBlockPattern = /<(?:[\w.-]+:)?valueSetReference\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?valueSetReference\s*>/gi;
      for (const referenceBlockMatch of bindingXml.matchAll(referenceBlockPattern)) {
        const referencePattern = /<(?:[\w.-]+:)?reference\b[^>]*\bvalue\s*=\s*(["'])(.*?)\1/gi;
        for (const referenceMatch of referenceBlockMatch[1].matchAll(referencePattern)) {
          this.#addCanonical(canonicals, referenceMatch[2]);
        }
      }
    }
  }

  #addCanonical(canonicals, canonical) {
    const decodedCanonical = this.#decodeXmlAttribute(canonical).trim();
    if (decodedCanonical) {
      canonicals.add(decodedCanonical);
    }
  }

  #decodeXmlAttribute(value) {
    return value
      .replace(/&#x([0-9a-f]+);/gi, (_match, codePoint) => String.fromCodePoint(parseInt(codePoint, 16)))
      .replace(/&#([0-9]+);/g, (_match, codePoint) => String.fromCodePoint(parseInt(codePoint, 10)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
}

class LogicalModelDownloader {
  constructor(artDecorDownloader, valueSetDownloader = null) {
    this.artDecorDownloader = artDecorDownloader;
    this.valueSetDownloader = valueSetDownloader;
  }

  async download(adId) {
    try {
      const models = await this.artDecorDownloader.getLogicalModel(adId);
      for (const model of models) {
        if (this.valueSetDownloader) {
          await this.valueSetDownloader.downloadAll(this.#getBindingValueSetCanonicals(model));
        }
      }
    } catch (error) {
      console.warn(`Couldn't download logical model ${adId} from ART-DECOR, "${error.message}"`);
      return;
    }
  }

  #getBindingValueSetCanonicals(structureDefinition) {
    const canonicals = new Set();

    for (const element of [
      ...(structureDefinition.snapshot?.element ?? []),
      ...(structureDefinition.differential?.element ?? [])
    ]) {
      const binding = element.binding;
      if (!binding) continue;

      this.#addCanonicals(canonicals, binding.valueSet);
      this.#addCanonicals(canonicals, binding.valueSetCanonical);
      this.#addCanonicals(canonicals, binding.valueSetUri);
      this.#addCanonicals(canonicals, binding.valueSetReference?.reference);

      for (const extension of binding.extension ?? []) {
        if (extension?.url !== additionalBindingExtensionUrl) continue;

        for (const nestedExtension of extension.extension ?? []) {
          if (nestedExtension?.url !== "valueSet") continue;

          this.#addCanonicals(canonicals, nestedExtension.valueCanonical);
          this.#addCanonicals(canonicals, nestedExtension.valueUri);
          this.#addCanonicals(canonicals, nestedExtension.valueReference?.reference);
        }
      }
    }

    return Array.from(canonicals);
  }

  #addCanonicals(canonicals, value) {
    if (Array.isArray(value)) {
      value.forEach(canonical => this.#addCanonicals(canonicals, canonical));
      return;
    }

    if (typeof value == "string" && value.trim()) {
      canonicals.add(value.trim());
    }
  }
}

async function main() {
  commander.program
    .option("--actors", "Download ActorDefinitions")
    .option("--lm <folder>", "Download logical models referenced by Excel files in this folder, including their associated ValueSets")
    .option("--profile-artifacts <folder>", "Download ValueSets referenced by XML profiles in this folder")
    .addOption(new commander.Option("--dont-descend", "Do not download ValueSets referenced by logical models").conflicts("profile-artifacts"))
    .option("--cache-folder <folder>", "Folder to cached downloaded artifacts. If used, subsequent runs will only download artifacts if they are changed on the server.")
    .argument("<outputFolder>", "The root of the folder to place the downloaded artifacts in. Different sub folders will be used for different kinds of artifacts.")
    .parse();
  const options = commander.program.opts();
  const [outputFolder] = commander.program.args;
  const doActors = options.actors || (!options.lm && !options.profileArtifacts);
  const doLogicalModels = Boolean(options.lm);
  const doProfiles = Boolean(options.profileArtifacts);
  const doValueSets = doProfiles || (doLogicalModels && !options.dontDescend);
  
  const config = new IgConfig();
  if (!config.adProject) throw new Error("No ART-DECOR project configured in sushi-config.yaml");
  
  const artDecorDownloader = new ArtDecorDownloader(config.adProject, outputFolder, options.cacheFolder);
  const valueSetDownloader = doValueSets ? new ValueSetDownloader(artDecorDownloader) : null;
  if (doActors) await artDecorDownloader.getActorDefinitions();
  if (doLogicalModels) {
    const downloader = new LogicalModelDownloader(artDecorDownloader, options.dontDescend ? null : valueSetDownloader);
    for (const { adId } of getLogicalModelReferences(options.lm)) {
      await downloader.download(adId);
    }
  }
  if (doProfiles) {
    const collector = new ProfileValueSetCollector(options.profileArtifacts);
    await valueSetDownloader.downloadAll(collector.getBindingValueSetCanonicals());
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { ArtDecorDownloader, ValueSetDownloader, LogicalModelDownloader };
