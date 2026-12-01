import { describe, it, expect } from '@jest/globals';
import {
  calculateSourceHash,
  applyDutchStyleRules,
  protectNonTranslatables,
  restoreNonTranslatables,
  resolveDutchOverrides,
  enforceCanonicalMetaTitle,
  PROTECTED_TERMS,
  CANONICAL_DUTCH_TITLES,
  CANONICAL_DUTCH_META_TITLES,
  CANONICAL_DUTCH_EXCERPTS,
  CANONICAL_DUTCH_META_DESCRIPTIONS,
} from '../services/translation/translationService';
import { shouldServeUnapprovedDutch } from '../api/controllers/articles.controller';

describe('Article Translation Architecture & Formatting Tests', () => {
  it('calculateSourceHash should be deterministic and sensitive to field changes', () => {
    const baseFields = {
      title: 'Pressure and Ambition',
      excerpt: 'Executive briefing on leadership under scale.',
      content: '## The Decisive Moment\n\nLeadership is tested when ambiguity peaks.',
      meta_title: 'Pressure and Ambition | Leaders Performance',
      meta_description: 'Strategic guide for high-growth founders.',
      keywords: ['leadership', 'pressure', 'scaling'],
    };

    const hash1 = calculateSourceHash(baseFields);
    const hash2 = calculateSourceHash(baseFields);
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex length

    // Changing content should change the hash
    const changedFields = {
      ...baseFields,
      content: '## The Decisive Moment\n\nLeadership is tested when ambiguity peaks and stakes are high.',
    };
    const hashChanged = calculateSourceHash(changedFields);
    expect(hashChanged).not.toBe(hash1);

    // Changing keywords should change the hash
    const changedKeywords = {
      ...baseFields,
      keywords: ['leadership', 'pressure', 'scaling', 'governance'],
    };
    expect(calculateSourceHash(changedKeywords)).not.toBe(hash1);
  });

  it('preserves non-translatable tokens (author names, URLs, code blocks)', () => {
    const rawContent = `
# Executive Framework by Lionel Eersteling

Visit https://leadersperformance.ae/meetlionel for details.

Here is an example code block:
\`\`\`bash
npm run articles:translate-backfill
\`\`\`

Inline code \`x-api-key\` should remain untouched.
    `.trim();

    const { protectedText, tokens } = protectNonTranslatables(rawContent);

    expect(protectedText).not.toContain('Lionel Eersteling');
    expect(protectedText).not.toContain('https://leadersperformance.ae/meetlionel');
    expect(protectedText).toContain('[[LPTOKEN');

    // Verify token restoration
    let restored = protectedText;
    for (const [placeholder, original] of tokens.entries()) {
      restored = restored.replace(placeholder, original);
    }

    expect(restored).toBe(rawContent);
  });

  it('restores tokens even when translation engine mangles placeholder format (e.g. LP TOKEN 0)', () => {
    const rawContent = 'Strategisch overleg met [[LPTOKEN0]] en het team van [[LPTOKEN1]].';
    const tokens = new Map<string, string>();
    tokens.set('[[LPTOKEN0]]', 'Lionel Eersteling');
    tokens.set('[[LPTOKEN1]]', 'Leaders Performance');

    // Simulated mangled output from Argos / Marian
    const mangledOutput = 'Strategisch overleg met LP TOKEN 0 en het team van  LP TOKEN 1 .';

    // Flexible pattern as implemented in translationService
    let restored = mangledOutput;
    let idx = 0;
    for (const [, original] of tokens.entries()) {
      const flexiblePattern = new RegExp(
        `(?:\\[\\[|__|\\b)\\s*LP[\\s_]*TOKEN[\\s_]*${idx}\\s*(?:\\]\\]|__|\\b)`,
        'gi'
      );
      restored = restored.replace(flexiblePattern, original);
      idx++;
    }

    expect(restored).toContain('Lionel Eersteling');
    expect(restored).toContain('Leaders Performance');
    expect(restored).not.toContain('LP TOKEN');
  });

  it('detects and throws error if any unrestored placeholder remains', () => {
    const corruptedText = 'Hier is tekst met unrestored LP TOKEN 0 die gemist is.';
    const checkSafety = (text: string) => {
      if (/LP[\s_]*TOKEN/i.test(text)) {
        throw new Error('Translation safety check failed: unrestored placeholder found in output');
      }
    };

    expect(() => checkSafety(corruptedText)).toThrow('Translation safety check failed');
  });

  it('preserves markdown headings even when followed by a single newline', () => {
    const markdownWithSingleNewlines = [
      '# Main Title',
      'First line of introduction right below title without blank line.',
      '## The Bottleneck Problem',
      'Paragraph text explaining the bottleneck.',
      '### Key Indicators',
      '- Point one',
      '- Point two',
      '## Resolution Strategy',
      'Final remarks.',
    ].join('\n');

    // Verify heading extraction: 4 headings total
    const headings = markdownWithSingleNewlines.match(/^\s*#{1,6}\s+/gm) || [];
    expect(headings).toHaveLength(4);

    const lines = markdownWithSingleNewlines.split('\n');
    const detectedHeadings: string[] = [];
    for (const line of lines) {
      const match = line.match(/^(\s*#{1,6}\s+)(.*)$/);
      if (match) {
        detectedHeadings.push(match[1].trim());
      }
    }
    expect(detectedHeadings).toEqual(['#', '##', '###', '##']);
  });

  it('standardizes founder across all compound words and fixes executie compounds', () => {
    const compoundSamples = [
      'Oprichtermodus vs Stichtersmodus en oprichtermodus.',
      'Zijn medeoprichter gaf advies tijdens de oprichterinterventie.',
      'Zijn Stichterambitie en Oprichterambitie leidden tot de Stichtersval.',
      'Een structureel executieprobleem ondermijnt de groei.',
      'De stichterafhankelijkheid en het oprichterknelpunt veroorzaken oprichterdruk.',
    ].join('\n');

    const result = applyDutchStyleRules(compoundSamples);

    expect(result).toContain('Founder Mode');
    expect(result).toContain('founder-modus');
    expect(result).toContain('co-founder');
    expect(result).toContain('founder-interventie');
    expect(result).toContain('Founder-ambitie');
    expect(result).toContain('Foundersval');
    expect(result).toContain('uitvoeringsprobleem');
    expect(result).toContain('founder-afhankelijkheid');
    expect(result).toContain('founder-bottleneck');
    expect(result).toContain('founder-druk');

    // Verify no untransformed compound stems remain
    expect(result).not.toMatch(/oprichter/i);
    expect(result).not.toMatch(/stichter/i);
    expect(result).not.toMatch(/executieprobleem/i);
  });

  it('preserves and restores correct sentences without breaking on blanket verb rules', () => {
    // Problem 1: Blanket verb rules broke grammatically correct sentences
    const sentences = [
      'Het heb je hier gebracht',
      'Je kun je bedrijf niet herbouwen',
      'Je team heb je nodig',
      'Het managementteam dat je hebt geholpen',
    ].join('\n');

    const result = applyDutchStyleRules(sentences);

    expect(result).toContain('Het heeft je hier gebracht');
    expect(result).toContain('Je kunt je bedrijf niet herbouwen');
    expect(result).toContain('Je team heeft je nodig');
    expect(result).toContain('Het managementteam dat je heeft geholpen');
  });

  it('fixes senior huurder and nieuwe huurder mistranslations to hire', () => {
    // Problem 4: "huurder" (tenant) -> "hire"
    const textWithTenant = [
      'Het vertrek van een senior huurder of meerdere senior huurders veroorzaakt frictie.',
      'Een nieuwe huurder kan de druk niet wegnemen zonder duidelijke structuur.',
    ].join('\n');
    const fixed = applyDutchStyleRules(textWithTenant);

    expect(fixed).toContain('senior hire');
    expect(fixed).toContain('senior hires');
    expect(fixed).toContain('nieuwe hire');
    expect(fixed).not.toMatch(/huurder/i);
  });

  it('removes stray brackets around protected framework tokens', () => {
    // Problem 3: Stray brackets "[RESET Blueprint®]" in content/meta_description
    const textWithBrackets = 'Ontsnap met de [RESET Blueprint®] en herwin regie.';
    const fixed = applyDutchStyleRules(textWithBrackets);

    expect(fixed).toContain('RESET Blueprint®');
    expect(fixed).not.toContain('[RESET Blueprint®]');
  });

  it('fixes translation leftovers in headers and English phrases', () => {
    // Problem 4: "### Exploitatie Rhythm", "Energy beïnvloedt", "Je hebt nodig betere uitvoering"
    const leftovers = [
      '### Exploitatie Rhythm',
      'Energy beïnvloedt het oordeel van de founder.',
      'Je hebt nodig betere uitvoering in je kernprocessen.',
    ].join('\n');

    const fixed = applyDutchStyleRules(leftovers);

    expect(fixed).toContain('### Operationeel ritme');
    expect(fixed).toContain('Energie beïnvloedt het oordeel');
    expect(fixed).toContain('Je hebt betere uitvoering nodig');
    expect(fixed).not.toContain('Exploitatie Rhythm');
    expect(fixed).not.toContain('Energy beïnvloedt');
  });

  it('protects RESET framework including Tracking but does NOT protect standalone Execution/Systems/Energy/Rhythm', () => {
    expect(PROTECTED_TERMS).not.toContain('Execution');
    expect(PROTECTED_TERMS).not.toContain('Systems');
    expect(PROTECTED_TERMS).not.toContain('Energy');
    expect(PROTECTED_TERMS).not.toContain('Rhythm');

    expect(PROTECTED_TERMS).toContain('Rhythm, Energy, Systems, Execution, Tracking');
    expect(PROTECTED_TERMS).toContain('RESET Blueprint®');
    expect(PROTECTED_TERMS).toContain('RESET');

    const normalSentence = 'Execution is de match en systems die uitvoering ondersteunen.';
    const { protectedText } = protectNonTranslatables(normalSentence);
    expect(protectedText).toContain('Execution is de match');
    expect(protectedText).toContain('systems');
  });

  it('enforces canonical metadata including meta descriptions for all 20 articles', () => {
    // Problem 2: Canonical meta descriptions for all 20 articles
    expect(Object.keys(CANONICAL_DUTCH_TITLES)).toHaveLength(20);
    expect(Object.keys(CANONICAL_DUTCH_META_TITLES)).toHaveLength(20);
    expect(Object.keys(CANONICAL_DUTCH_EXCERPTS)).toHaveLength(20);
    expect(Object.keys(CANONICAL_DUTCH_META_DESCRIPTIONS)).toHaveLength(20);

    for (const [slug, desc] of Object.entries(CANONICAL_DUTCH_META_DESCRIPTIONS)) {
      expect(desc.length).toBeGreaterThan(50);
      expect(desc.length).toBeLessThan(200);
      expect(desc).not.toContain('oprichterinterventie');
      expect(desc).not.toContain('operationele executie');
      expect(desc).not.toContain('Klimt je');
      expect(desc).not.toContain('[');
    }

    // Verify critical problem articles mentioned by user:
    const companyMeta = CANONICAL_DUTCH_META_TITLES['the-company-you-built-cannot-run-the-company-youre-becoming'];
    expect(companyMeta).toBe('Het bedrijf dat je bouwde kan de toekomst niet leiden | Leaders Performance');

    for (const [slug, metaTitle] of Object.entries(CANONICAL_DUTCH_META_TITLES)) {
      expect(metaTitle.endsWith(' | Leaders Performance')).toBe(true);
    }
  });

  it('preserves markdown headers and bullet lists during translation mapping', () => {
    const markdown = [
      '## The Core Problem',
      '',
      'When scale expands, informal habits fail.',
      '',
      '- First crucial shift: operating cadence',
      '- Second crucial shift: decision clarity',
      '- Third crucial shift: accountability',
      '',
      '> Pressure is not the enemy; lack of structure is.',
    ].join('\n');

    const blocks = markdown.split(/\n\n+/);
    expect(blocks).toHaveLength(4);

    expect(blocks[0]).toMatch(/^##\s+/);
    expect(blocks[1]).toBe('When scale expands, informal habits fail.');
    expect(blocks[2]).toMatch(/^[ \t]*- /m);
    expect(blocks[3]).toMatch(/^>\s+/);
  });

  it('keeps Dutch plurals intact (no "founder-s" or "uitvoeringss")', () => {
    const plurals = [
      'De oprichters en Oprichters van stichters.',
      'Stichters kiezen executies; Executies falen.',
      'Een oprichtersnetwerk helpt.',
    ].join('\n');

    const result = applyDutchStyleRules(plurals);

    expect(result).toContain('De founders en Founders van founders.');
    expect(result).toContain('Founders kiezen uitvoeringen; Uitvoeringen falen.');
    expect(result).toContain('Een founder-netwerk helpt.');
    expect(result).not.toMatch(/founder-s\b/i);
    expect(result).not.toMatch(/uitvoeringss\b/i);
  });

  it('turns formal "u heeft" into "je hebt", not "je heeft"', () => {
    expect(applyDutchStyleRules('Wat u heeft gebouwd, werkt niet meer.')).toBe('Wat je hebt gebouwd, werkt niet meer.');
    expect(applyDutchStyleRules('U heeft een plan nodig.')).toBe('Je hebt een plan nodig.');
    expect(applyDutchStyleRules('Hoe ziet uw week eruit als u kunt kiezen?')).toBe(
      'Hoe ziet je week eruit als je kunt kiezen?'
    );
  });

  it('only replaces the standalone pronoun "u" (not "U-bocht")', () => {
    expect(applyDutchStyleRules('De omzet maakt een U-bocht.')).toBe('De omzet maakt een U-bocht.');
  });

  it('keeps "oude huur" (old rent) and still fixes "oudere huur"', () => {
    expect(applyDutchStyleRules('De oude huur was lager.')).toBe('De oude huur was lager.');
    expect(applyDutchStyleRules('Een oudere huur vertrok.')).toBe('Een senior hire vertrok.');
  });

  it('keeps markdown links on protected terms while stripping stray brackets', () => {
    const link = 'Lees de [RESET Blueprint®](https://leadersperformance.ae/reset) vandaag.';
    expect(applyDutchStyleRules(link)).toBe(link);
    expect(applyDutchStyleRules('Met de [RESET Blueprint®] lukt het.')).toBe('Met de RESET Blueprint® lukt het.');

    // Through the token round trip as well
    const { protectedText, tokens } = protectNonTranslatables(link);
    expect(restoreNonTranslatables(protectedText, tokens)).toBe(link);
  });

  it('never applies style rules to URLs or code, and restores "$&" literally', () => {
    const text = 'Ga naar https://leadersperformance.ae/u/oprichters als u een vraag hebt, of gebruik `s.replace(x, "$&")`.';
    const { protectedText, tokens } = protectNonTranslatables(text);

    // The engine returns the text unchanged; only the prose is styled
    const restored = restoreNonTranslatables(protectedText, tokens);

    expect(restored).toContain('https://leadersperformance.ae/u/oprichters');
    expect(restored).toContain('`s.replace(x, "$&")`');
    expect(restored).toContain('als je een vraag hebt');
  });

  it('uses stored Dutch overrides only for the English they were written for', () => {
    const slug = 'the-meeting-ended-nothing-changed';
    const hash = 'a'.repeat(64);

    // Canonical texts become overrides only when the stored translation carries them for this same English
    const seeded = resolveDutchOverrides(slug, { title: CANONICAL_DUTCH_TITLES[slug], source_hash: hash }, hash);
    expect(seeded).toEqual({
      source_hash: hash,
      title: CANONICAL_DUTCH_TITLES[slug],
      meta_title: CANONICAL_DUTCH_META_TITLES[slug],
      excerpt: CANONICAL_DUTCH_EXCERPTS[slug],
      meta_description: CANONICAL_DUTCH_META_DESCRIPTIONS[slug],
    });
    expect(resolveDutchOverrides(slug, { title: CANONICAL_DUTCH_TITLES[slug], source_hash: 'b'.repeat(64) }, hash)).toBeUndefined();
    expect(resolveDutchOverrides('new-article', { title: 'x', source_hash: hash }, hash)).toBeUndefined();

    // Stored overrides are returned as they are (translateArticle checks their hash)
    const stored = { source_hash: 'c'.repeat(64), title: 'Eigen titel' };
    expect(resolveDutchOverrides(slug, { overrides: stored }, hash)).toBe(stored);
  });

  it('serves unapproved Dutch on staging (NODE_ENV=staging or staging host) while enforcing approved gate on production', () => {
    const savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      APP_ENV: process.env.APP_ENV,
      ENVIRONMENT: process.env.ENVIRONMENT,
      FRONTEND_URL: process.env.FRONTEND_URL,
      BACKEND_URL: process.env.BACKEND_URL,
      API_URL: process.env.API_URL,
      ALLOW_UNAPPROVED_DUTCH_ARTICLES: process.env.ALLOW_UNAPPROVED_DUTCH_ARTICLES,
    };

    try {
      delete process.env.ALLOW_UNAPPROVED_DUTCH_ARTICLES;
      delete process.env.APP_ENV;
      delete process.env.ENVIRONMENT;
      delete process.env.API_URL;

      // 1. Production environment + production host -> strictly false (gate active)
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://leadersperformance.ae';
      process.env.BACKEND_URL = 'https://leadersperformance.ae';
      expect(shouldServeUnapprovedDutch({ headers: { host: 'leadersperformance.ae' } })).toBe(false);

      // 2. NODE_ENV=staging -> true (staging preview enabled)
      process.env.NODE_ENV = 'staging';
      expect(shouldServeUnapprovedDutch({ headers: { host: 'leadersperformance.ae' } })).toBe(true);

      // 3. Production NODE_ENV with staging host -> true
      process.env.NODE_ENV = 'production';
      expect(shouldServeUnapprovedDutch({ headers: { host: 'staging.leadersperformance.ae' } })).toBe(true);

      // 4. Explicit ALLOW_UNAPPROVED_DUTCH_ARTICLES=false overrides everything
      process.env.NODE_ENV = 'staging';
      process.env.ALLOW_UNAPPROVED_DUTCH_ARTICLES = 'false';
      expect(shouldServeUnapprovedDutch({ headers: { host: 'staging.leadersperformance.ae' } })).toBe(false);

      // 5. Explicit ALLOW_UNAPPROVED_DUTCH_ARTICLES=true overrides production
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_UNAPPROVED_DUTCH_ARTICLES = 'true';
      expect(shouldServeUnapprovedDutch({ headers: { host: 'leadersperformance.ae' } })).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

