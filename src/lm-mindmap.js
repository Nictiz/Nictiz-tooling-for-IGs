#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { Command, InvalidArgumentError } = require('commander');

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
}

class MindMapper {
  constructor(requirementsFolder, outputFolder, warn = message => console.warn(`Warning: ${message}`)) {
    this.warn = warn;
    this.requirements = this.#loadRequirements(requirementsFolder);
    this.outputFolder = outputFolder;
  }

  async createMindmap(filename) {
    const definition = readJson(filename);
    const resolved = this.#resolveMapping(definition, filename);
    if (!resolved) return;
    const { model, mapping, resource } = resolved;
    const source = this.#renderMindmap(definition, mapping, resource);
    fs.mkdirSync(this.outputFolder, { recursive: true });
    fs.writeFileSync(path.join(this.outputFolder, `lm-mindmap-${model}.puml`), source);
  }

  #loadRequirements(directory) {
    const resources = new Map();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        for (const [url, resource] of this.#loadRequirements(filename)) resources.set(url, resource);
      } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
        try {
          const resource = readJson(filename);
          if (resource.resourceType === 'Requirements' && resource.url) resources.set(resource.url, resource);
        } catch (error) {
          this.warn(`${filename}: ${error.message}`);
        }
      }
    }
    return resources;
  }

  #renderMindmap(definition, mapping, requirements, warn = this.warn) {
    const elements = definition.snapshot?.element;
    if (!elements?.length || !elements[0].path) throw new Error('StructureDefinition has no snapshot elements');
    const statements = new Map((requirements.statement || []).map(statement => [statement.key, statement]));
    const root = { element: elements[0], children: [] };
    const stack = [root];
    for (const element of elements.slice(1)) {
      if (!element.path) continue;
      while (stack.length > 1 && !element.path.startsWith(`${stack.at(-1).element.path}.`)) stack.pop();
      const node = { element, children: [] };
      stack.at(-1).children.push(node);
      stack.push(node);
    }
    function select(node) {
      node.mappings = (node.element.mapping || []).filter(item => item.identity === mapping.identity);
      node.children = node.children.filter(select);
      return node.mappings.length > 0 || node.children.length > 0;
    }
    select(root);
    const lines = [
      '@startmindmap',
      ...['nl', 'eu', 'eu-nl'].flatMap(icon => {
        const image = fs.readFileSync(path.join(__dirname, 'assets', `${icon}.png`));
        return [
          `!function $icon_${icon.replace('-', '_')}()`,
          `!return "<img:data:image/png;base64,${image.toString('base64')}{scale=0.25}>"`,
          '!endfunction'
        ];
      }),
      '<style>',
      'mindmapDiagram {',
      '  node {',
      '    FontSize 12',
      '    BackgroundColor #D9EAF7',
      '    LineColor #7EA6C4',
      '    RoundCorner 10',
      '  }',
      '  .container {',
      '    LineColor #356A96',
      '    LineThickness 2',
      '  }',
      '}',
      '</style>'
    ];
    const escape = value => Array.from(value.replace(/[\r\n]/g, ' '), character =>
      '~*_/[]<>#=|"-;\\'.includes(character)
        ? `<U+${character.codePointAt(0).toString(16).padStart(4, '0')}>` : character).join('');
    function render(node, depth = 1, left = false) {
      const languages = new Set();
      for (const item of node.mappings) {
        const statement = statements.get(item.map);
        if (!statement) warn(`No Requirements statement with key "${item.map}" for ${node.element.path}`);
        const origin = statement?.label?.match(/^(NL|EU)/)?.[1];
        if (origin) languages.add(origin);
      }
      const name = node.element.path.split('.').at(-1);
      const types = [...new Set((node.element.type || [])
        .map(type => type.code)
        .filter(Boolean)
        .filter(code => code.toLowerCase() !== 'base')
        .map(code => URL.canParse(code) ? 'Reference' : code))];
      const icon = languages.size > 1 ? 'eu-nl' : [...languages][0]?.toLowerCase();
      let label = `**${escape(name)}**`;
      if (icon) {
        label += ` $icon_${icon.replace('-', '_')}()`;
      }
      if (types.length) label += '\n' + types.map(type => `""${escape(type)}""`).join(', ');
      const prefix = (left ? '-' : '+').repeat(depth);
      const stereotype = types.length ? '' : ' <<container>>';
      lines.push(`${prefix} ${label.replace(/\n/g, '\\n')}${stereotype}`);
      for (const [index, child] of node.children.entries()) {
        render(child, depth + 1, depth === 1 ? index < Math.floor(node.children.length / 2) : left);
      }
    }
    render(root);
    return [...lines, '@endmindmap', ''].join('\n');
  }

  #resolveMapping(definition, filename) {
    if (definition.resourceType !== 'StructureDefinition' || !definition.name?.startsWith('LogicalModel')) return;
    const model = definition.name.slice('LogicalModel'.length);
    if (!model || /[<>:"/\\|?*\x00-\x1f]/.test(model)) throw new Error('Invalid model name for output filename');
    const mapping = definition.mapping?.find(item => item.identity?.startsWith(`requirements-${model}`));
    if (!mapping) return;
    const resource = this.requirements.get(mapping.uri);
    if (!resource) {
      this.warn(`${filename}: Requirements resource not found for ${mapping.uri}`);
      return;
    }
    return { model, mapping, resource };
  }
}

/** Expand input patterns into sorted absolute file paths. */
function expandStructureInput(input) {
  const absolute = path.resolve(input);
  if (fs.existsSync(absolute)) {
    if (!fs.statSync(absolute).isFile()) throw new Error(`Expected an input StructureDefinition file: ${input}`);
    return [absolute];
  }
  // Node glob patterns use forward slashes, including on Windows.
  const pattern = path.sep === '\\' ? absolute.replaceAll('\\', '/') : absolute;
  const matches = fs.globSync(pattern)
    .filter(filename => fs.statSync(filename).isFile())
    .map(filename => path.resolve(filename));
  if (!matches.length) throw new Error(`No input StructureDefinition files match: ${input}`);
  return [...new Set(matches)].sort();
}

async function main() {
  const program = new Command()
    .name('lm-mindmap')
    .description('Create PlantUML mindmap source for logical model mappings to Requirements statements.')
    .argument('<structures...>', 'FHIR StructureDefinition JSON files or wildcard patterns (*, ?, **)', (input, files = []) => {
      try {
        return [...new Set([...files, ...expandStructureInput(input)])];
      } catch (error) {
        throw new InvalidArgumentError(`Cannot access input StructureDefinition file ${input}: ${error.message}`);
      }
    })
    .requiredOption('--requirements <directory>', 'Folder containing Requirements JSON resources (searched recursively)')
    .requiredOption('--output-folder <directory>', 'Folder for generated PlantUML files')
    .parse();
  const options = program.opts();
  const mapper = new MindMapper(options.requirements, options.outputFolder);
  for (const filename of program.processedArgs[0]) {
    await mapper.createMindmap(filename);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { MindMapper };
