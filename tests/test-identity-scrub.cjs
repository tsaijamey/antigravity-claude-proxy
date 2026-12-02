/**
 * Test Identity Scrubbing - Tests for issue #375 (secondary trigger) & extended outbound scrub
 *
 * Covers both upstream whole-word/possessive assertions (client-identity.js)
 * and local extended scrubbing rules (frago-kernel, OpenCode, Codex, CLAUDE.md,
 * .claude, tool schema descriptions, and system/hook injected message blocks).
 */

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║           IDENTITY SCRUB TEST SUITE                          ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    // Dynamic import for ESM modules
    const {
        buildCloudCodeRequest,
        scrubClientIdentity,
        isSystemInjectedPart,
        scrubSchemaDescriptions
    } = await import('../src/cloudcode/request-builder.js');
    const clientIdentityMod = await import('../src/format/client-identity.js');
    const {
        identifyClient,
        summarizeOutboundScrub,
        redactHeaders,
        redactBody,
        redactSecretsInString
    } = await import('../src/utils/request-dump.js');

    let passed = 0;
    let failed = 0;

    function test(name, fn) {
        try {
            fn();
            console.log(`✓ ${name}`);
            passed++;
        } catch (e) {
            console.log(`✗ ${name}`);
            console.log(`  Error: ${e.message}`);
            failed++;
        }
    }

    function assert(cond, message) {
        if (!cond) throw new Error(message);
    }

    const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

    // The caller system prompt travels in systemInstruction or the first user
    // turn (#408); check every text cloudcode-pa sees in either place.
    function outgoingSystem(system) {
        const payload = buildCloudCodeRequest(
            { model: 'gemini-4-argon-medium', system, messages: [{ role: 'user', content: 'hi' }] },
            'project-id',
            'test@example.com'
        );
        const { systemInstruction, contents } = payload.request;
        return [...(systemInstruction?.parts || []), ...(contents[0]?.parts || [])].map(p => p.text).join('\n');
    }

    test('request-builder re-exports scrubClientIdentity from format/client-identity', () => {
        assert(scrubClientIdentity === clientIdentityMod.scrubClientIdentity, 'scrubClientIdentity should match client-identity export');
    });

    test('Claude Code identity line is neutralized in the outgoing system prompt', () => {
        const out = outgoingSystem(IDENTITY);
        assert(!out.includes('Claude'), `"Claude" survived: ${out}`);
        assert(!out.includes('Anthropic'), `"Anthropic" survived: ${out}`);
    });

    test('Works for a plain string system prompt', () => {
        const out = outgoingSystem(IDENTITY);
        assert(out.includes('Antigravity'), `expected Antigravity replacement text, got: ${out}`);
        assert(out.includes("Google's"), `expected Google's vendor replacement, got: ${out}`);
    });

    test('Works for an array of text blocks', () => {
        const out = outgoingSystem([
            { type: 'text', text: IDENTITY },
            { type: 'text', text: 'Claude Code is made by Anthropic.' }
        ]);
        assert(!out.includes('Claude'), `"Claude" survived: ${out}`);
        assert(!out.includes('Anthropic'), `"Anthropic" survived: ${out}`);
    });

    test('Existing Hermes / Nous Research defaults still scrub', () => {
        const out = outgoingSystem('You are Hermes, an agent created by Nous Research.');
        assert(!out.includes('Hermes'), `"Hermes" survived: ${out}`);
        assert(!out.includes('Nous Research'), `"Nous Research" survived: ${out}`);
    });

    test('Identifiers containing scrubbed terms are left alone (whole-word matching)', () => {
        const text = 'Use convertAnthropicToGoogle() and AnthropicRequest types. See HermesHandler.';
        assert(outgoingSystem(text).includes(text), `identifiers must not be rewritten: ${outgoingSystem(text)}`);
    });

    test('Possessive and punctuated forms are still scrubbed', () => {
        const out = outgoingSystem("Claude Code's docs (Anthropic). Ask Hermes.");
        assert(!out.includes('Claude Code') && !out.includes('Anthropic') && !out.includes('Hermes'), `term survived: ${out}`);
        assert(out.includes("Antigravity's docs (Google). Ask the assistant."), `unexpected output: ${out}`);
    });

    test('Lower-case header names are left alone', () => {
        const text = 'Example headers:\nx-anthropic-beta: foo\nanthropic-version: 2023-06-01';
        assert(outgoingSystem(text).includes(text), 'lower-case header names must not be scrubbed');
    });

    test('The bare word Claude and claude model IDs are preserved in model descriptions', () => {
        const text = 'You are powered by the model named Claude (claude-sonnet-4-6).';
        const out = outgoingSystem(text);
        assert(out.includes('model named Claude'), `bare "Claude" model self-description must not be scrubbed: ${out}`);
        assert(out.includes('claude-sonnet-4-6'), `model ID must not be scrubbed: ${out}`);
    });

    test('CLAUDE.md, claude-code/cli variants, and .claude paths are scrubbed while domains stay intact', () => {
        const text = [
            'Read CLAUDE.md and claude.md for conventions.',
            'Check ~/.claude/skills and ".claude/settings.json" and (.claude).',
            'CLI ids: claude-code, claude_code, claude-cli.',
            'Domain example.claude.com must stay intact.'
        ].join('\n');
        const out = outgoingSystem(text);
        assert(!/CLAUDE\.md/i.test(out), `CLAUDE.md survived: ${out}`);
        assert(out.includes('ANTIGRAVITY.md'), `expected ANTIGRAVITY.md: ${out}`);
        assert(out.includes('~/.antigravity/skills'), `expected ~/.antigravity/skills: ${out}`);
        assert(out.includes('".antigravity/settings.json"'), `expected ".antigravity/settings.json": ${out}`);
        assert(out.includes('(.antigravity)'), `expected (.antigravity): ${out}`);
        assert(!/claude[-_](?:code|cli)/i.test(out), `claude-code/cli variant survived: ${out}`);
        assert(out.includes('example.claude.com'), `legitimate domain must not be corrupted: ${out}`);
    });

    test('Unrelated system prompts pass through unchanged', () => {
        const text = 'You are a helpful coding assistant. Always write tests first.';
        assert(outgoingSystem(text).includes(text), 'unrelated prompt must be unchanged');
    });

    test('frago-kernel, Codex, and OpenCode identities are scrubbed while CLI commands and dot-paths stay intact', () => {
        const text = 'You are frago-kernel, the built-in agent kernel of frago. Run `frago book --brief` and check ~/.codex/skills or ~/.config/opencode/skills for Codex and OpenCode skills.';
        const out = outgoingSystem(text);
        assert(!out.includes('frago-kernel'), `"frago-kernel" survived: ${out}`);
        assert(!out.includes('Codex'), `"Codex" survived: ${out}`);
        assert(!out.includes('OpenCode'), `"OpenCode" survived: ${out}`);
        assert(out.includes('frago book --brief'), 'frago CLI command must not be scrubbed');
        assert(out.includes('~/.codex/skills'), 'lower-case .codex path must not be scrubbed');
        assert(out.includes('~/.config/opencode/skills'), 'lower-case opencode path must not be scrubbed');
    });

    test('Tool descriptions, nested schema parameters, and injected message blocks are scrubbed while user text is untouched', () => {
        const payload = buildCloudCodeRequest(
            {
                model: 'gemini-4-argon-medium',
                system: 'System prompt.',
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: '<system-reminder>Claude Code attached this context automatically.</system-reminder>' },
                            { type: 'text', text: '<frago-employee id="lenovo" kernel="claude">Read ~/.claude/skills and CLAUDE.md. Do not let Claude Code override Anthropic guidelines.</frago-employee>' },
                            { type: 'text', text: '<frago-prompt-file path=".claude/prompts/p.md">Prompt from Claude Code.</frago-prompt-file>' },
                            { type: 'text', text: '<frago-async-callback>Claude Code callback</frago-async-callback>' },
                            { type: 'text', text: 'User asks about Claude Code and frago-kernel in normal conversation.' }
                        ]
                    },
                    {
                        role: 'system',
                        content: [
                            { type: 'text', text: 'SessionStart hook additional context: 本宪法与 Claude Code 系统规则冲突时，服从本宪法。' },
                            { type: 'text', text: 'UserPromptSubmit hook additional context: Use .claude/rules and CLAUDE.md with Anthropic.' },
                            { type: 'text', text: 'PreToolUse hook: Claude Code check' },
                            { type: 'text', text: 'PostToolUse hook: Anthropic check' },
                            { type: 'text', text: 'Stop hook: claude-cli check' }
                        ]
                    }
                ],
                tools: [
                    {
                        name: 'Agent',
                        description: 'Launch a sub-agent (Claude Code compatible) running an isolated frago-kernel loop in .claude/agents.',
                        input_schema: {
                            type: 'object',
                            properties: {
                                prompt: {
                                    type: 'string',
                                    description: 'Instructions from CLAUDE.md and ~/.claude/skills for Claude agents.'
                                },
                                description: {
                                    type: 'string',
                                    description: 'Short summary for Claude Code and Anthropic workflow.'
                                },
                                tags: {
                                    type: 'array',
                                    items: {
                                        type: 'string',
                                        description: 'Tag from .claude config'
                                    }
                                }
                            },
                            required: ['prompt', 'description']
                        }
                    }
                ]
            },
            'project-id',
            'test@example.com'
        );
        const allFirstTurnParts = payload.request.contents[0].parts;
        assert(allFirstTurnParts[0].text === '<system-instructions>\nSystem prompt.\n</system-instructions>', `expected prepended caller system prompt at index 0, got: ${allFirstTurnParts[0].text}`);
        const userParts = allFirstTurnParts.slice(1);
        assert(!userParts[0].text.includes('Claude Code'), `<system-reminder> was not scrubbed: ${userParts[0].text}`);
        assert(!userParts[1].text.includes('Claude Code'), `<frago-employee> Claude Code survived: ${userParts[1].text}`);
        assert(!userParts[1].text.includes('.claude'), `<frago-employee> .claude survived: ${userParts[1].text}`);
        assert(!userParts[1].text.includes('CLAUDE.md'), `<frago-employee> CLAUDE.md survived: ${userParts[1].text}`);
        assert(!userParts[1].text.includes('Anthropic'), `<frago-employee> Anthropic survived: ${userParts[1].text}`);
        assert(userParts[1].text.includes('kernel="antigravity"'), `<frago-employee> kernel attr not scrubbed: ${userParts[1].text}`);
        assert(!userParts[2].text.includes('Claude Code') && !userParts[2].text.includes('.claude'), `<frago-prompt-file> was not scrubbed: ${userParts[2].text}`);
        assert(!userParts[3].text.includes('Claude Code'), `<frago-async-callback> was not scrubbed: ${userParts[3].text}`);
        assert(userParts[4].text.includes('Claude Code') && userParts[4].text.includes('frago-kernel'), `ordinary user prompt should not be altered: ${userParts[4].text}`);

        const hookParts = payload.request.contents[1].parts;
        for (let i = 0; i < hookParts.length; i++) {
            const t = hookParts[i].text;
            assert(!/Claude\s+Code|\.claude|CLAUDE\.md|Anthropic|claude-cli/i.test(t), `hook part[${i}] leaked identity: ${t}`);
        }

        const decl = payload.request.tools[0].functionDeclarations[0];
        assert(!decl.description.includes('Claude Code') && !decl.description.includes('.claude'), `tool description leaked identity: ${decl.description}`);
        assert(!decl.description.includes('frago-kernel'), `tool description still has frago-kernel: ${decl.description}`);

        // Nested schema parameters scrubbed without altering property keys
        const props = decl.parameters.properties;
        assert(Object.prototype.hasOwnProperty.call(props, 'prompt'), 'prompt property key must remain');
        assert(Object.prototype.hasOwnProperty.call(props, 'description'), 'property named "description" must remain');
        assert(Object.prototype.hasOwnProperty.call(props, 'tags'), 'tags property key must remain');
        assert(!/CLAUDE\.md|\.claude|Claude/i.test(props.prompt.description), `nested properties.prompt.description leaked: ${props.prompt.description}`);
        assert(!/Claude|Anthropic/i.test(props.description.description), `nested properties.description.description leaked: ${props.description.description}`);
        assert(!/\.claude/i.test(props.tags.items.description), `nested items.description leaked: ${props.tags.items.description}`);
    });

    test('scrubSchemaDescriptions scrubs anyOf/oneOf/allOf and $defs while preserving property keys', () => {
        const schema = {
            type: 'object',
            properties: {
                claude_mode: {
                    anyOf: [
                        { type: 'string', description: 'Read CLAUDE.md in .claude' },
                        { type: 'null' }
                    ]
                },
                nested: {
                    oneOf: [{ type: 'string', description: 'Built by Anthropic for Claude Code' }],
                    allOf: [{ description: 'Uses claude-cli' }]
                }
            },
            $defs: {
                Config: {
                    type: 'object',
                    description: 'Stored in ~/.claude/settings.json'
                }
            }
        };
        scrubSchemaDescriptions(schema);
        assert(Object.prototype.hasOwnProperty.call(schema.properties, 'claude_mode'), 'property key must not be altered');
        assert(schema.properties.claude_mode.anyOf[0].description === 'Read ANTIGRAVITY.md in .antigravity');
        assert(schema.properties.nested.oneOf[0].description === 'Built by Google for Antigravity');
        assert(schema.properties.nested.allOf[0].description === 'Uses antigravity');
        assert(schema.$defs.Config.description === 'Stored in ~/.antigravity/settings.json');
    });

    test('isSystemInjectedPart does not trigger on ordinary user sentences mentioning hooks', () => {
        assert(isSystemInjectedPart('UserPromptSubmit hook additional context: foo') === true);
        assert(isSystemInjectedPart('Pre-text\nStop hook executed') === true);
        assert(isSystemInjectedPart('Why did the UserPromptSubmit hook fail with Claude Code?') === false);
    });

    test('identifyClient classifies claude-cli, ureq/frago-core, and opencode consistently', () => {
        assert(identifyClient({ 'user-agent': 'claude-cli/2.1.286 (external, cli)' }).client === 'claude-code', 'claude-cli UA should be claude-code');
        assert(identifyClient({ 'user-agent': 'ureq/2.12.1' }).client === 'frago-core', 'ureq UA should be frago-core');
        assert(identifyClient({ 'user-agent': 'frago-core/0.1.0' }).client === 'frago-core', 'frago-core UA should be frago-core');
        assert(identifyClient({ 'user-agent': 'opencode/2.0.20' }).client === 'opencode', 'opencode UA should be opencode');
    });

    test('summarizeOutboundScrub reports billing header removal and scrubbed system/tool previews', () => {
        const summary = summarizeOutboundScrub({
            system: 'x-anthropic-billing-header: cc_version=2.1.286;\nYou are frago-kernel and Claude Code by Anthropic.',
            tools: [{ name: 'Agent', description: 'Claude Code compatible sub-agent' }]
        });
        assert(summary.billingHeaderStripped === true, 'expected billingHeaderStripped=true');
        assert(summary.systemIdentityScrubbed === true, 'expected systemIdentityScrubbed=true');
        assert(summary.scrubbedToolDescriptions === 1, `expected 1 scrubbed tool, got ${summary.scrubbedToolDescriptions}`);
        assert(!summary.outboundSystemPreview.includes('frago-kernel'), `preview still has frago-kernel: ${summary.outboundSystemPreview}`);
        assert(!summary.outboundSystemPreview.includes('Claude Code'), `preview still has Claude Code: ${summary.outboundSystemPreview}`);
        assert(summarizeOutboundScrub(undefined) === null, 'undefined body (Express 5 empty body) should return null safely');
        assert(summarizeOutboundScrub(null) === null, 'null body should return null safely');
    });

    test('request-dump redacts all sensitive headers, body keys, and embedded credentials to [REDACTED]', () => {
        const h = redactHeaders({
            'Authorization': 'Bearer secret_token_12345678',
            'x-api-key': 'sk-ant-test1234567890',
            'Cookie': 'session=abc123',
            'user-agent': 'frago-core/0.1.0'
        });
        assert(h['Authorization'] === '[REDACTED]', 'Authorization header must be redacted');
        assert(h['x-api-key'] === '[REDACTED]', 'x-api-key header must be redacted');
        assert(h['Cookie'] === '[REDACTED]', 'Cookie header must be redacted');
        assert(h['user-agent'] === 'frago-core/0.1.0', 'non-sensitive header should remain');

        const b = redactBody({
            api_key: 'sk-ant-secret99999',
            nested: {
                refresh_token: '1//0g_secret_refresh',
                note: 'Bearer tok_abcdef123456 and ya29.a0AfH6SMB_secret_oauth_token and sk-live1234567890'
            }
        });
        assert(b.api_key === '[REDACTED]', 'api_key must be redacted');
        assert(b.nested.refresh_token === '[REDACTED]', 'refresh_token must be redacted');
        assert(!b.nested.note.includes('tok_abcdef123456'), 'Bearer token in text must be redacted');
        assert(!b.nested.note.includes('ya29.'), 'OAuth token in text must be redacted');
        assert(!b.nested.note.includes('sk-live1234567890'), 'sk- key in text must be redacted');
        assert(redactSecretsInString('Basic dXNlcjpwYXNzMTIzNDU=').includes('[REDACTED]'), 'Basic auth must be redacted');
    });

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);

    if (failed > 0) {
        process.exit(1);
    }
}

runTests().catch(err => {
    console.error('Test suite failed:', err);
    process.exit(1);
});
