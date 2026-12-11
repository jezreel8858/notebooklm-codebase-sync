import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';

type Workflow = 'NONE' | 'SUPPORT' | 'TECHNICAL_LEAD';

interface AgentEntry {
    role: 'orchestrator' | 'router' | 'specialist';
    profile: string;
    preference?: 'AUTO' | 'TECHNICAL_LEAD';
    contract?: string;
    workflows?: Workflow[];
}

interface Route {
    workflow: Workflow;
    stages: string[];
}

interface Catalog {
    version: number;
    agents: Record<string, AgentEntry>;
    routes: Record<string, Route>;
}

interface Profile {
    name: string;
    description: string;
    model: string;
    tools: string[];
}

interface RoutingCase {
    id: string;
    entry: string;
    request: string;
    expected_route: string;
    expected_stages: string[];
}

function read(relativePath: string): string {
    return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

function readProfile(relativePath: string): Profile {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(read(relativePath));
    const header = match?.[1];
    assert(header, `Missing frontmatter: ${relativePath}`);
    return parse(header) as Profile;
}

const catalog = parse(read('.github/agents/catalog.yaml')) as Catalog;
const agentsDir = path.join(projectRoot, '.github', 'agents');
const scenarios = parse(read('eval/agent-routing/cases.yaml')) as { cases: RoutingCase[] };

test('catalog covers every workspace agent exactly once with real profile and contract paths', () => {
    assert.equal(catalog.version, 1);
    const profiles = fs.readdirSync(agentsDir).filter((name) => name.endsWith('.agent.md'));
    const registered = Object.keys(catalog.agents).map((id) => id + '.agent.md');
    assert.deepEqual(profiles.sort(), registered.sort());
    for (const [id, entry] of Object.entries(catalog.agents)) {
        assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        assert.equal(entry.profile, `.github/agents/${id}.agent.md`);
        const profile = readProfile(entry.profile);
        assert.equal(profile.name, id);
        assert(profile.description.trim());
        assert(profile.model.trim());
        assert(Array.isArray(profile.tools) && profile.tools.length > 0);
        assert.equal(new Set(profile.tools).size, profile.tools.length);
        assert(profile.tools.every((tool) => tool.trim() && !tool.includes('*')));
        assert(['orchestrator', 'router', 'specialist'].includes(entry.role));
        if (entry.role !== 'orchestrator') {
            assert(entry.contract);
            assert(read(entry.contract).trim());
        }
    }
});

test('only roots delegate and only source discovery requests Jira tools', () => {
    for (const [id, entry] of Object.entries(catalog.agents)) {
        const tools = readProfile(entry.profile).tools;
        if (entry.role === 'orchestrator') {
            assert.deepEqual([...tools].sort(), ['read_file', 'run_subagent']);
        } else {
            assert(!tools.includes('run_subagent'));
        }
        if (entry.role === 'router') {
            assert.deepEqual(tools, ['read_file']);
        }
        const jira = tools.filter((tool) => tool.startsWith('mcp-atlassian/'));
        if (id === 'source-discovery') {
            assert.deepEqual(jira.sort(), [
                'mcp-atlassian/jira_download_attachments',
                'mcp-atlassian/jira_get_issue',
                'mcp-atlassian/jira_get_issue_images',
                'mcp-atlassian/jira_search',
                'mcp-atlassian/jira_search_fields',
            ]);
            assert.equal(tools.length, jira.length + 1);
            assert(tools.includes('read_file'));
        } else {
            assert.equal(jira.length, 0);
        }
    }
    assert.equal(catalog.agents['agent-root']?.preference, 'AUTO');
    assert.equal(catalog.agents['lt-root']?.preference, 'TECHNICAL_LEAD');
    assert.equal(catalog.agents['agent-router']?.role, 'router');
});

test('routes dispatch only compatible specialists once and keep independent LT validation last', () => {
    for (const [id, route] of Object.entries(catalog.routes)) {
        assert(Array.isArray(route.stages), id);
        assert.equal(new Set(route.stages).size, route.stages.length, id);
        assert(['NONE', 'SUPPORT', 'TECHNICAL_LEAD'].includes(route.workflow), id);
        if (route.workflow === 'NONE') {
            assert.deepEqual(route.stages, [], id);
            continue;
        }
        assert(route.stages.length > 0, id);
        for (const slug of route.stages) {
            const agent = catalog.agents[slug];
            assert(agent, `Unknown destination: ${slug}`);
            assert.equal(agent.role, 'specialist');
            assert(agent.workflows?.includes(route.workflow), id);
        }
        if (route.stages.includes('source-discovery')) {
            assert.equal(route.stages[0], 'source-discovery', id);
        }
        if (route.workflow === 'TECHNICAL_LEAD') {
            assert.deepEqual(route.stages.slice(-2), ['notebooklm-consultant', 'lt-code-validator'], id);
        } else {
            assert(!route.stages.includes('lt-code-validator'), id);
        }
    }
});

test('synthetic routing cases cover all canonical routes and preserve their expected dispatch sequences', () => {
    const ids = new Set<string>();
    const covered = new Set<string>();
    for (const scenario of scenarios.cases) {
        assert(!ids.has(scenario.id), scenario.id);
        ids.add(scenario.id);
        assert(scenario.request.trim(), scenario.id);
        assert.equal(catalog.agents[scenario.entry]?.role, 'orchestrator');
        const route = catalog.routes[scenario.expected_route];
        assert(route, `Unknown expected route: ${scenario.expected_route}`);
        assert.deepEqual(route.stages, scenario.expected_stages, scenario.id);
        covered.add(scenario.expected_route);
    }
    assert.deepEqual([...covered].sort(), Object.keys(catalog.routes).sort());
});

function prefetchPaths(profilePath: string): { essential: string[]; conditional: string[] } {
    const content = read(profilePath).replace(/\r\n/g, '\n');
    const sections = content.split('\n## Pre-fetch\n');
    assert.equal(sections.length, 2, `Expected one Pre-fetch in ${profilePath}`);
    const section = sections[1]?.split(/\n## /)[0];
    assert(section, profilePath);
    const essential = section.split('\n### Essencial\n')[1];
    assert(essential, `Missing essential instructions in ${profilePath}`);
    const groups = essential.split('\n### Condicional\n');

    function links(markdown: string): string[] {
        return [...markdown.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((match) => {
            const target = match[1];
            assert(target, profilePath);
            assert(!target.includes('*') && !target.includes('#') && !target.includes('\\'), target);
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(profilePath), target));
            assert(
                resolved === 'AGENTS.md' ||
                    resolved === '.github/agents/catalog.yaml' ||
                    /^\.github\/skills\/[a-z0-9-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md)$/.test(resolved),
                `Invalid Pre-fetch destination: ${resolved}`,
            );
            assert(read(resolved).trim(), resolved);
            return resolved;
        });
    }

    return { essential: links(groups[0] ?? ''), conditional: links(groups[1] ?? '') };
}

test('every agent declares essential and phase-specific instructions with existing canonical paths', () => {
    for (const [id, entry] of Object.entries(catalog.agents)) {
        const { essential, conditional } = prefetchPaths(entry.profile);
        assert(essential.includes('AGENTS.md'), id);
        assert(
            essential.some((target) => target.endsWith('/SKILL.md')),
            id,
        );
        const all = [...essential, ...conditional];
        assert.equal(new Set(all).size, all.length, `Repeated Pre-fetch: ${id}`);
        if (entry.role === 'orchestrator') {
            assert(essential.includes('.github/agents/catalog.yaml'), id);
            assert(essential.includes('.github/skills/agent-orchestration/references/execution.md'), id);
            assert(conditional.includes('.github/skills/agent-orchestration/references/continuity.md'), id);
            assert(!all.includes('.github/skills/agent-orchestration/references/routing.md'), id);
        } else if (entry.role === 'router') {
            assert.deepEqual(essential.sort(), [
                '.github/agents/catalog.yaml',
                '.github/skills/agent-orchestration/SKILL.md',
                '.github/skills/agent-orchestration/references/routing.md',
                'AGENTS.md',
            ]);
            assert.deepEqual(conditional, []);
        } else {
            assert(entry.contract && all.includes(entry.contract), id);
            assert(!all.includes('.github/agents/catalog.yaml'), id);
            assert(!all.some((target) => target.startsWith('.github/skills/agent-orchestration/')), id);
        }
    }
    assert.equal(read('CLAUDE.md').trim(), '@AGENTS.md');
});
