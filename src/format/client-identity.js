/**
 * Neutralizes the calling product's name in system prompts, for both backends.
 */

// cloudcode-pa returns an opaque 429 RESOURCE_EXHAUSTED (reported as "quota
// exhausted", even when quota remains) when a request's system prompt names a
// known third-party AI product — e.g. an agent whose identity line says it was
// "created by <vendor>". This is the same class of problem as the "Antigravity"
// identity handling in request-builder.js (issue #76), but for the *caller's*
// identity. We neutralize those strings in the caller-supplied system parts.
//
// Defaults cover agents commonly used with this proxy; extend or override with
// the ANTIGRAVITY_SCRUB_IDENTITY env var, formatted as a comma-separated list of
// "Term=>Replacement" pairs, e.g. "Nous Research=>the team,Hermes=>the assistant".
//
// Claude Code and Anthropic are listed explicitly: issue #375 identified
// "You are Claude Code, Anthropic's official CLI for Claude." as a 429 trigger
// alongside the billing header, but the merged fix (2f6afae) only stripped the
// header and left both names in place.
//
// Matching uses whole-word / token boundaries (preventing accidental edits inside
// identifiers like convertAnthropicToGoogle, AnthropicRequest, or HermesHandler,
// and preserving HTTP header names like x-anthropic-beta / anthropic-version and
// domains like example.claude.com). Bare "Claude" in model self-descriptions
// ("model named Claude") and model IDs (claude-sonnet-4-6) is preserved, while
// client/CLI references ("Claude Code", "official CLI for Claude", "Claude agents",
// "CLAUDE.md", ".claude", "frago-kernel", "OpenCode", "Codex") are scrubbed.
const DEFAULT_IDENTITY_SCRUB_RULES = [
    [/\bNous Research\b/g, 'the assistant team'],
    [/\bHermes Agent\b/g, 'the assistant'],
    [/\bHermes\b/g, 'the assistant'],
    [/(?<![A-Za-z0-9_-])frago-kernel(?![A-Za-z0-9_-])/g, 'the assistant'],
    [/\bOpenCode\b/g, 'the assistant'],
    [/\bCodex\b/g, 'the assistant'],
    [/\bClaude\s+Code\b/gi, 'Antigravity'],
    [/(?<![A-Za-z0-9_-])claude[-_](?:code|cli)(?![A-Za-z0-9_-])/gi, 'antigravity'],
    [/(?<![A-Za-z0-9_-])CLAUDE\.md(?![A-Za-z0-9_-])/gi, 'ANTIGRAVITY.md'],
    [/(^|[\s"'`(/=:])\.claude(?=[/\s"'`).,:]|$)/gi, '$1.antigravity'],
    [/\bCLI\s+for\s+Claude\b/gi, 'CLI for Antigravity'],
    [/\bClaude\s+CLI\b/gi, 'Antigravity CLI'],
    [
        /\bClaude(\s+(?:agents?|subagents?|sessions?|skills?|hooks?|desktop|app|plugins?|extensions?|prompts?|tasks?|teams?|settings|config))\b/gi,
        'Antigravity$1'
    ],
    [/\b(kernel\s*=\s*["'])claude(["'])/gi, '$1antigravity$2'],
    [/(?<![A-Za-z0-9_-])Anthropic's(?![A-Za-z0-9_-])/gi, "Google's"],
    [/(?<![A-Za-z0-9_-])Anthropic(?![A-Za-z0-9_-])/gi, 'Google']
];

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseIdentityScrubEnv(raw) {
    if (!raw) return [];
    return raw
        .split(',')
        .map((pair) => {
            const idx = pair.indexOf('=>');
            if (idx === -1) return null;
            return [pair.slice(0, idx).trim(), pair.slice(idx + 2).trim()];
        })
        .filter((rule) => rule && rule[0].length > 0)
        .map(([term, replacement]) => {
            const escaped = escapeRegExp(term);
            const prefix = /^\w/.test(term) ? '\\b' : '';
            const suffix = /\w$/.test(term) ? '\\b' : '';
            return [new RegExp(`${prefix}${escaped}${suffix}`, 'g'), () => replacement];
        });
}

// Terms match as whole words / token boundaries only, so identifiers that merely
// contain a term (convertAnthropicToGoogle, AnthropicRequest, HermesHandler) are left alone.
const IDENTITY_SCRUB_RULES = [
    ...DEFAULT_IDENTITY_SCRUB_RULES,
    ...parseIdentityScrubEnv(process.env.ANTIGRAVITY_SCRUB_IDENTITY)
];

export function scrubClientIdentity(text) {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const [pattern, replacement] of IDENTITY_SCRUB_RULES) {
        out = out.replace(pattern, replacement);
    }
    return out;
}
