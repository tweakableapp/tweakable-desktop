// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: Settings > AI's wording and per-provider facts
// (shell/src/ai-text.ts), in the panel's two languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VIBE_PIN } from '../src/vibe.ts';
import {
  agentChannelLabel,
  agentCompany,
  agentLabel,
  agentOfChoice,
  agentUpdatePolicy,
  antigravityDownloadSize,
  vibeDownloadSize,
  antigravityMacWarning,
  billingLabel,
  billingPhrase,
  claudeAliasLabel,
  effortLabel,
  frOf,
  frThat,
  isLocalNoKey,
  modelPlaceholder,
  presetEndpoint,
  providerLabel,
  TERMINAL_AGENT_FACTS,
  TERMINAL_AGENTS,
  terminalUnavailable,
} from '../shell/src/ai-text.ts';

const en = { t: (enLabel: string) => enLabel };
const fr = { t: (_enLabel: string, frLabel: string) => frLabel };

/**
 * Every provider the Provider menu offers (core model-factory.ts).
 */
const PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'mistral',
  'ollama',
  'ollama-cloud',
  'lmstudio',
  'openrouter',
  'zai',
  'qwen',
  'moonshot',
  'opencode',
  'openai-compatible',
];

test('providerLabel: every provider has its own name; an unknown one is shown as is', () => {
  const names = PROVIDERS.map((p) => providerLabel(en, p));
  assert.equal(new Set(names).size, PROVIDERS.length);
  PROVIDERS.forEach((p, i) => assert.notEqual(names[i], p, `${p} shows its id`));
  assert.equal(providerLabel(en, 'anthropic'), 'Claude (Anthropic)');
  assert.equal(
    providerLabel(fr, 'openai-compatible'),
    'Point de terminaison personnalisé (compatible OpenAI)',
  );
  assert.equal(providerLabel(en, 'someday'), 'someday');
  assert.equal(providerLabel(en, undefined), '');
});

test('presetEndpoint: the preset providers have a fixed one; Anthropic and the custom endpoint none', () => {
  for (const p of PROVIDERS) {
    const url = presetEndpoint(p);
    if (p === 'anthropic' || p === 'openai-compatible') assert.equal(url, '', p);
    else assert.match(url, /^https?:\/\/[^\s]+$/, p);
  }
  assert.equal(presetEndpoint('ollama'), 'http://localhost:11434/v1');
  assert.equal(presetEndpoint(undefined), '');
});

test('isLocalNoKey: only Ollama (local) and LM Studio need no key', () => {
  assert.deepEqual(
    PROVIDERS.filter((p) => isLocalNoKey(p)),
    ['ollama', 'lmstudio'],
  );
  assert.equal(isLocalNoKey('ollama-cloud'), false);
});

test('modelPlaceholder: a model id for every provider, Claude by default', () => {
  for (const p of PROVIDERS) assert.ok(modelPlaceholder(p), p);
  assert.equal(modelPlaceholder('openai-compatible'), 'model-id');
  assert.equal(modelPlaceholder(undefined), 'claude-opus-5-5');
});

test('billingLabel / billingPhrase: the name, and the words inside "The assistant now uses ..."', () => {
  assert.equal(billingLabel(en, 'claude-code'), 'The Claude Code terminal');
  assert.equal(billingLabel(en, 'codex'), 'The Codex terminal');
  assert.equal(billingLabel(fr, 'key'), 'Votre propre clé API');
  assert.equal(billingPhrase(en, 'codex'), 'the Codex terminal');
  assert.equal(billingLabel(en, 'grok-build'), 'The Grok Build terminal');
  assert.equal(billingPhrase(fr, 'grok-build'), 'le terminal Grok Build');
  assert.equal(billingLabel(en, 'antigravity'), 'The Antigravity terminal');
  assert.equal(billingLabel(fr, 'antigravity'), 'Le terminal Antigravity');
  assert.equal(billingPhrase(en, 'antigravity'), 'the Antigravity terminal');
  assert.equal(billingPhrase(fr, 'antigravity'), 'le terminal Antigravity');
  assert.equal(billingPhrase(en, 'key'), 'your own API key');
  assert.equal(billingPhrase(fr, 'claude-code'), 'le terminal Claude Code');
});

test('effortLabel, claudeAliasLabel, agentLabel', () => {
  assert.deepEqual(
    (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const).map((l) => effortLabel(en, l)),
    ['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra'],
  );
  assert.equal(effortLabel(fr, 'xhigh'), 'Très élevé');
  assert.equal(claudeAliasLabel(en, 'opus'), 'Opus - the newest Opus');
  assert.equal(claudeAliasLabel(fr, 'fable'), 'Fable - le plus récent Fable');
  assert.equal(claudeAliasLabel(en, 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(agentLabel('codex'), 'Codex');
  assert.equal(agentLabel('grok-build'), 'Grok Build');
  assert.equal(agentLabel('claude-code'), 'Claude Code');
  assert.equal(agentLabel('antigravity'), 'Antigravity');
});

test('antigravityMacWarning: what its cage lets through on macOS, in both languages', () => {
  const said = antigravityMacWarning(en);
  assert.match(said, /^On macOS, Antigravity needs a permission the other assistants do not get/);
  assert.match(said, /accept connections from other devices on your network/);
  assert.match(said, /your Google sign-in for Antigravity/);
  assert.match(said, /public Wi-Fi, or turn on “Block all incoming connections”/);
  assert.match(said, /\(System Settings > Network > Firewall > Options\)\.$/);
  const dit = antigravityMacWarning(fr);
  assert.match(dit, /^Sur macOS, Antigravity a besoin d'une permission/);
  assert.match(dit, /d'autres appareils de votre réseau/);
  assert.match(dit, /Wi-Fi public, ou activez « Bloquer toutes les connexions entrantes »/);
  assert.match(dit, /\(Réglages Système > Réseau > Coupe-feu > Options\)\.$/);
});

test("vibeDownloadSize: both programs, from the pin's sizes", () => {
  assert.equal(vibeDownloadSize(en, 'linux', 'x64'), 'about 300 MB, about 560 MB once unpacked');
  assert.equal(
    vibeDownloadSize(fr, 'linux', 'arm64'),
    'environ 280 Mo, environ 560 Mo une fois décompressé',
  );
  assert.equal(vibeDownloadSize(en, 'darwin', 'x64'), 'about 240 MB');
  assert.equal(vibeDownloadSize(en, 'darwin', 'arm64'), 'about 230 MB');
  assert.equal(vibeDownloadSize(en, 'win32', 'x64'), 'about 230 MB');
  assert.equal(vibeDownloadSize(fr, 'win32', 'arm64'), 'environ 200 Mo');

  // Every build's text is its two pinned downloads, to the nearest 10 MB.
  for (const [build, d] of Object.entries(VIBE_PIN)) {
    const [os, cpu] = build.split('-');
    const platform = os === 'windows' ? 'win32' : os;
    const arch = cpu === 'x86_64' ? 'x64' : 'arm64';
    const mb = Math.round((d.acp.size + d.appServer.size) / 1e7) * 10;
    assert.match(vibeDownloadSize(en, platform, arch), new RegExp(`^about ${mb} MB`), build);
  }
});

test('antigravityDownloadSize: a bare .exe on Windows, an archive elsewhere', () => {
  assert.equal(antigravityDownloadSize(en, 'win32', 'x64'), 'about 270 MB');
  assert.equal(antigravityDownloadSize(en, 'win32', 'arm64'), 'about 250 MB');
  assert.equal(antigravityDownloadSize(fr, 'win32', 'x64'), 'environ 270 Mo');
  assert.equal(antigravityDownloadSize(fr, 'win32', 'arm64'), 'environ 250 Mo');
  for (const [platform, arch] of [
    ['linux', 'x64'],
    ['linux', 'arm64'],
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
  ]) {
    assert.equal(
      antigravityDownloadSize(en, platform, arch),
      'about 100 MB, about 300 MB once unpacked',
    );
    assert.equal(
      antigravityDownloadSize(fr, platform, arch),
      'environ 100 Mo, environ 300 Mo une fois décompressé',
    );
  }
});

test('agentCompany: who a terminal agent sends to', () => {
  assert.deepEqual(
    (['claude-code', 'codex', 'grok-build', 'antigravity'] as const).map(agentCompany),
    ['Anthropic', 'OpenAI', 'xAI', 'Google'],
  );
});

test('frOf / frThat: the French elision before a product name that starts with a vowel', () => {
  assert.equal(frOf('Codex'), 'de Codex');
  assert.equal(frOf('Grok Build'), 'de Grok Build');
  assert.equal(frOf('Antigravity'), "d'Antigravity");
  assert.equal(frThat('Claude Code'), 'que Claude Code');
  assert.equal(frThat('Antigravity'), "qu'Antigravity");
});

test('the terminal agents: one entry each, and the AI choice that runs each one', () => {
  assert.deepEqual(TERMINAL_AGENTS, ['claude-code', 'codex', 'grok-build', 'antigravity', 'vibe']);
  for (const agent of TERMINAL_AGENTS) {
    const { provider } = TERMINAL_AGENT_FACTS[agent];
    assert.ok(PROVIDERS.includes(provider), `${agent}: ${provider} is a provider`);
    assert.equal(agentOfChoice(provider, agent), agent);
  }
  // An API key, nothing chosen, or a terminal billing left over from
  // another provider: no agent.
  assert.equal(agentOfChoice('google', 'key'), null);
  assert.equal(agentOfChoice(undefined, undefined), null);
  assert.equal(agentOfChoice('anthropic', 'codex'), null);
  assert.equal(agentOfChoice('openai', 'antigravity'), null);
  assert.equal(agentOfChoice('mistral', 'key'), null);
  assert.equal(agentOfChoice('google', 'vibe'), null);
});

test("an agent's version texts and its not-available notice, for every agent, in both languages", () => {
  for (const agent of TERMINAL_AGENTS) {
    const name = agentLabel(agent);
    for (const context of [en, fr]) {
      assert.match(agentChannelLabel(context, agent), /:$/);
      assert.match(
        agentUpdatePolicy(context, agent),
        new RegExp(`^Tweakable garde ${name} |^Tweakable keeps ${name} `),
      );
      assert.ok(terminalUnavailable(context, agent).includes(name));
    }
  }
  assert.equal(
    terminalUnavailable(en, 'codex'),
    'The Codex terminal is not available on this system yet. Pick another option above to use the assistant.',
  );
  assert.equal(
    terminalUnavailable(fr, 'antigravity'),
    "Le terminal Antigravity n'est pas encore disponible sur ce système. Choisissez une autre option ci-dessus pour utiliser l'assistant.",
  );
  assert.equal(agentChannelLabel(en, 'grok-build'), "xAI's stable version for a week:");
});
